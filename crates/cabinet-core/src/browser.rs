use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult};

const ROOT_CDP_METHODS: &[&str] = &[
    "Browser.getVersion",
    "Target.activateTarget",
    "Target.attachToTarget",
    "Target.closeTarget",
    "Target.createTarget",
    "Target.getTargets",
    "Target.setDiscoverTargets",
];

const PAGE_CDP_DOMAINS: &[&str] = &[
    "Accessibility",
    "CSS",
    "DOM",
    "Debugger",
    "Emulation",
    "IO",
    "Input",
    "Network",
    "Page",
    "Runtime",
    "Target",
];

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ValidateTabUrlRequest {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ValidateTabUrlResponse {
    pub allowed: bool,
    pub loopback_eligible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAutomationRunRequest {
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunInfo {
    pub run_id: String,
    pub capability_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_origin: Option<String>,
    pub owned_targets: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterOwnedTargetRequest {
    pub target_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TargetPolicyCheckResponse {
    pub run_id: String,
    pub target_id: String,
    pub can_close: bool,
}

/// Tab URL allowlist enforced by Cabinet's browser daemon (`docs/BROWSER.md`):
/// only `http:`, `https:`, `chrome-extension:`, and `about:blank` are permitted;
/// `javascript:`, `file:`, `data:`, and embedded credentials are rejected.
pub fn validate_tab_url(raw_url: &str) -> Result<(), &'static str> {
    let trimmed = raw_url.trim();
    if trimmed == "about:blank" {
        return Ok(());
    }
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("chrome-extension://") {
        r
    } else {
        return Err("disallowed-scheme");
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err("missing-host");
    }
    if authority.contains('@') {
        return Err("credentials-not-allowed");
    }
    Ok(())
}

/// Loopback eligibility check (`docs/BROWSER.md`): absent origin (local CLI) or
/// `http(s)://127.0.0.1`, `localhost`, or `[::1]` is eligible; remote LAN clients are not.
pub fn is_loopback_origin(origin: Option<&str>) -> bool {
    let Some(raw) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let Some(rest) = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"))
    else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if let Some(after_bracket) = authority.strip_prefix("[::1]") {
        return after_bracket.is_empty() || after_bracket.starts_with(':');
    }
    let host = authority.split(':').next().unwrap_or("");
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1"
}

/// Verify whether a CDP method is permitted through the AlohaJet capability bridge.
pub fn is_allowed_bridge_cdp_method(method: &str, has_session: bool) -> bool {
    if !has_session {
        return ROOT_CDP_METHODS.contains(&method);
    }
    let Some((domain, _)) = method.split_once('.') else {
        return false;
    };
    PAGE_CDP_DOMAINS.contains(&domain)
}

/// Strip Chrome Web Store CRX2 or CRX3 headers to return the raw ZIP payload slice.
pub fn strip_crx_header(bytes: &[u8]) -> CoreResult<&[u8]> {
    if bytes.len() < 16 || &bytes[..4] != b"Cr24" {
        return Err(CoreError::InvalidPath("not a valid CRX2/CRX3 payload".into()));
    }
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    match version {
        2 => {
            let pub_len = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
            let sig_len = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
            let offset = 16usize
                .checked_add(pub_len)
                .and_then(|v| v.checked_add(sig_len))
                .ok_or_else(|| CoreError::InvalidPath("CRX2 header overflow".into()))?;
            if offset > bytes.len() {
                return Err(CoreError::InvalidPath("truncated CRX2 payload".into()));
            }
            Ok(&bytes[offset..])
        }
        3 => {
            let header_len =
                u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
            let offset = 12usize
                .checked_add(header_len)
                .ok_or_else(|| CoreError::InvalidPath("CRX3 header overflow".into()))?;
            if offset > bytes.len() {
                return Err(CoreError::InvalidPath("truncated CRX3 payload".into()));
            }
            Ok(&bytes[offset..])
        }
        _ => Err(CoreError::InvalidPath(format!(
            "unsupported CRX version: {version}"
        ))),
    }
}

struct RunRecord {
    info: AutomationRunInfo,
    owned_set: HashSet<String>,
}

/// Per-run AlohaJet capability & target ownership registry (`docs/BROWSER.md`):
/// ensures automation runs can only close tabs they created and isolates internal targets.
#[derive(Clone, Default)]
pub struct AutomationRunRegistry {
    runs: Arc<Mutex<HashMap<String, RunRecord>>>,
}

impl AutomationRunRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn list(&self) -> Vec<AutomationRunInfo> {
        let map = self.runs.lock().unwrap();
        let mut out: Vec<AutomationRunInfo> = map.values().map(|r| r.info.clone()).collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    pub fn create(&self, req: CreateAutomationRunRequest) -> CoreResult<AutomationRunInfo> {
        let run_id = req.run_id.trim().to_string();
        if run_id.is_empty() {
            return Err(CoreError::InvalidPath("runId cannot be empty".into()));
        }
        let capability_id = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let info = AutomationRunInfo {
            run_id: run_id.clone(),
            capability_id,
            hidden_origin: req.hidden_origin,
            owned_targets: Vec::new(),
            created_at: Utc::now().to_rfc3339(),
        };
        self.runs.lock().unwrap().insert(
            run_id,
            RunRecord {
                info: info.clone(),
                owned_set: HashSet::new(),
            },
        );
        Ok(info)
    }

    pub fn register_owned_target(
        &self,
        run_id: &str,
        target_id: &str,
    ) -> CoreResult<AutomationRunInfo> {
        let mut map = self.runs.lock().unwrap();
        let rec = map
            .get_mut(run_id)
            .ok_or_else(|| CoreError::NotFound(format!("automation run {run_id}")))?;
        let tid = target_id.trim().to_string();
        if tid.is_empty() {
            return Err(CoreError::InvalidPath("targetId cannot be empty".into()));
        }
        if rec.owned_set.insert(tid.clone()) {
            rec.info.owned_targets.push(tid);
        }
        Ok(rec.info.clone())
    }

    pub fn can_close_target(&self, run_id: &str, target_id: &str) -> CoreResult<bool> {
        let map = self.runs.lock().unwrap();
        let rec = map
            .get(run_id)
            .ok_or_else(|| CoreError::NotFound(format!("automation run {run_id}")))?;
        Ok(rec.owned_set.contains(target_id))
    }

    pub fn release(&self, run_id: &str) -> CoreResult<()> {
        let removed = self.runs.lock().unwrap().remove(run_id);
        if removed.is_none() {
            return Err(CoreError::NotFound(format!("automation run {run_id}")));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChromiumHostStatus {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chromium_path: Option<String>,
    pub profile_dir: String,
    pub host_mode: bool,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LaunchChromiumRequest {
    #[serde(default)]
    pub ui_url: Option<String>,
    #[serde(default)]
    pub initial_url: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
}

/// Build `cabinet-chromium` host-mode launch flags matching `server/browser/chromium-manager.ts`.
/// Strictly uses `--remote-debugging-pipe` and NEVER exposes a TCP debug port.
pub fn build_chromium_host_args(
    profile_dir: &Path,
    ui_url: Option<&str>,
    width: u32,
    height: u32,
    initial_url: Option<&str>,
) -> Vec<String> {
    let w = width.clamp(640, 7680);
    let h = height.clamp(480, 4320);
    let mut args = vec![
        format!("--user-data-dir={}", profile_dir.display()),
        "--remote-debugging-pipe".into(),
        "--enable-unsafe-extension-debugging".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-infobars".into(),
        "--disable-features=Translate,MediaRouter".into(),
        "--disable-sync".into(),
        "--disable-background-networking".into(),
        "--disable-blink-features=AutomationControlled".into(),
        format!("--window-size={w},{h}"),
    ];
    if let Some(ui) = ui_url.map(str::trim).filter(|s| !s.is_empty()) {
        args.push(format!("--cabinet-ui-url={ui}"));
    }
    let tab = initial_url
        .map(str::trim)
        .filter(|s| !s.is_empty() && validate_tab_url(s).is_ok())
        .unwrap_or("about:blank");
    args.push(tab.to_string());
    args
}

struct ChromiumHostInner {
    chromium_path: Option<PathBuf>,
    data_parent_dir: PathBuf,
    profile_dir: PathBuf,
    default_ui_url: Option<String>,
    host_mode: bool,
    exit_on_quit: bool,
    child: Option<Child>,
    /// Parent write end of Chromium's `--remote-debugging-pipe` (child FD 3).
    /// Must remain open for the lifetime of Chromium or Chromium exits immediately.
    _cdp_write: Option<File>,
}

#[derive(Clone)]
pub struct ChromiumHostManager {
    inner: Arc<Mutex<ChromiumHostInner>>,
}

impl ChromiumHostManager {
    pub fn from_env(data_parent_dir: &Path) -> Self {
        let chromium_path = std::env::var("CABINET_CHROMIUM_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let profile_dir = std::env::var("CABINET_USER_DATA")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|d| PathBuf::from(d).join("Browser").join("Profile"))
            .unwrap_or_else(|| data_parent_dir.join(".cabinet-state").join("browser-profile"));
        let default_ui_url = std::env::var("CABINET_APP_ORIGIN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let host_mode = std::env::var("CABINET_BROWSER_HOST_MODE").as_deref() == Ok("1");
        let exit_on_quit = std::env::var("CABINET_EXIT_ON_BROWSER_QUIT").as_deref() == Ok("1");

        Self {
            inner: Arc::new(Mutex::new(ChromiumHostInner {
                chromium_path,
                data_parent_dir: data_parent_dir.to_path_buf(),
                profile_dir,
                default_ui_url,
                host_mode,
                exit_on_quit,
                child: None,
                _cdp_write: None,
            })),
        }
    }

    pub fn status(&self) -> ChromiumHostStatus {
        let mut guard = self.inner.lock().unwrap();
        let pid = if let Some(ref mut child) = guard.child {
            match child.try_wait() {
                Ok(None) => Some(child.id()),
                _ => {
                    guard.child = None;
                    None
                }
            }
        } else {
            None
        };
        ChromiumHostStatus {
            running: pid.is_some(),
            pid,
            chromium_path: guard
                .chromium_path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            profile_dir: guard.profile_dir.to_string_lossy().into_owned(),
            host_mode: guard.host_mode,
        }
    }

    pub fn launch(&self, req: LaunchChromiumRequest) -> CoreResult<ChromiumHostStatus> {
        let mut guard = self.inner.lock().unwrap();
        if let Some(ref mut child) = guard.child {
            if matches!(child.try_wait(), Ok(None)) {
                return Ok(ChromiumHostStatus {
                    running: true,
                    pid: Some(child.id()),
                    chromium_path: guard
                        .chromium_path
                        .as_ref()
                        .map(|p| p.to_string_lossy().into_owned()),
                    profile_dir: guard.profile_dir.to_string_lossy().into_owned(),
                    host_mode: guard.host_mode,
                });
            }
            guard.child = None;
        }

        let Some(bin) = guard.chromium_path.clone() else {
            return Err(CoreError::InvalidPath(
                "CABINET_CHROMIUM_PATH is not configured".into(),
            ));
        };
        if !bin.is_file() {
            return Err(CoreError::NotFound(format!(
                "chromium binary not found at {}",
                bin.display()
            )));
        }

        let _ = std::fs::create_dir_all(&guard.profile_dir);
        let ui_url = req
            .ui_url
            .as_deref()
            .or(guard.default_ui_url.as_deref())
            .filter(|_| guard.host_mode || req.ui_url.is_some());
        let args = build_chromium_host_args(
            &guard.profile_dir,
            ui_url,
            req.width.unwrap_or(1200),
            req.height.unwrap_or(800),
            req.initial_url.as_deref(),
        );

        let log_path = guard
            .data_parent_dir
            .join(".cabinet-state")
            .join("logs")
            .join("chromium.log");
        if let Some(parent) = log_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let stdout_cfg = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        let stderr_cfg = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());

        let (child, cdp_write_file) = spawn_chromium_with_cdp_pipes(&bin, &args, stdout_cfg, stderr_cfg)?;
        let pid = child.id();
        guard.child = Some(child);
        guard._cdp_write = cdp_write_file;

        if guard.exit_on_quit {
            let watcher = Arc::clone(&self.inner);
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(500));
                let mut g = watcher.lock().unwrap();
                let exited = match g.child.as_mut() {
                    Some(c) => matches!(c.try_wait(), Ok(Some(_)) | Err(_)),
                    None => true,
                };
                if exited {
                    g.child = None;
                    g._cdp_write = None;
                    drop(g);
                    std::process::exit(0);
                }
            });
        }

        Ok(ChromiumHostStatus {
            running: true,
            pid: Some(pid),
            chromium_path: Some(bin.to_string_lossy().into_owned()),
            profile_dir: guard.profile_dir.to_string_lossy().into_owned(),
            host_mode: guard.host_mode,
        })
    }
}

/// Spawn `cabinet-chromium` with live OS pipes attached to child FDs 3 (read) and 4 (write),
/// matching Chromium's `--remote-debugging-pipe` contract (identical to Node's
/// `stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"]`).
#[cfg(unix)]
fn spawn_chromium_with_cdp_pipes(
    bin: &Path,
    args: &[String],
    stdout_cfg: Stdio,
    stderr_cfg: Stdio,
) -> CoreResult<(Child, Option<File>)> {
    use std::os::unix::io::FromRawFd;
    use std::os::unix::process::CommandExt;

    let mut to_chrome = [0i32; 2];
    let mut from_chrome = [0i32; 2];
    unsafe {
        if libc::pipe(to_chrome.as_mut_ptr()) != 0 {
            return Err(CoreError::Io(std::io::Error::last_os_error()));
        }
        if libc::pipe(from_chrome.as_mut_ptr()) != 0 {
            libc::close(to_chrome[0]);
            libc::close(to_chrome[1]);
            return Err(CoreError::Io(std::io::Error::last_os_error()));
        }
        // Mark parent ends FD_CLOEXEC so the child closes them automatically on exec.
        libc::fcntl(to_chrome[1], libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(from_chrome[0], libc::F_SETFD, libc::FD_CLOEXEC);
    }

    let child_read_fd = to_chrome[0];
    let child_write_fd = from_chrome[1];

    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(stdout_cfg)
        .stderr(stderr_cfg);

    unsafe {
        cmd.pre_exec(move || {
            let mut r = child_read_fd;
            let mut w = child_write_fd;
            // Relocate out of {3, 4} first so dup2 never clobbers the other end.
            if r == 3 || r == 4 {
                let moved = libc::fcntl(r, libc::F_DUPFD, 5);
                if moved < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(r);
                r = moved;
            }
            if w == 3 || w == 4 {
                let moved = libc::fcntl(w, libc::F_DUPFD, 5);
                if moved < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(w);
                w = moved;
            }
            if libc::dup2(r, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(w, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::fcntl(3, libc::F_SETFD, 0);
            libc::fcntl(4, libc::F_SETFD, 0);
            if r >= 5 {
                libc::close(r);
            }
            if w >= 5 {
                libc::close(w);
            }
            Ok(())
        });
    }

    let spawn_res = cmd.spawn();
    unsafe {
        libc::close(child_read_fd);
        libc::close(child_write_fd);
    }

    match spawn_res {
        Ok(child) => {
            let cdp_write = unsafe { File::from_raw_fd(to_chrome[1]) };
            let mut cdp_read = unsafe { File::from_raw_fd(from_chrome[0]) };
            // Drain FD 4 on a background thread so Chromium never blocks writing CDP events.
            std::thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while let Ok(n) = cdp_read.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                }
            });
            Ok((child, Some(cdp_write)))
        }
        Err(err) => {
            unsafe {
                libc::close(to_chrome[1]);
                libc::close(from_chrome[0]);
            }
            Err(CoreError::Io(err))
        }
    }
}

#[cfg(not(unix))]
fn spawn_chromium_with_cdp_pipes(
    bin: &Path,
    args: &[String],
    stdout_cfg: Stdio,
    stderr_cfg: Stdio,
) -> CoreResult<(Child, Option<File>)> {
    let child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(stdout_cfg)
        .stderr(stderr_cfg)
        .spawn()?;
    Ok((child, None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_tab_url_allowlist_and_loopback_origin() {
        assert!(validate_tab_url("https://example.com/docs").is_ok());
        assert!(validate_tab_url("chrome-extension://abcdef/options.html").is_ok());
        assert!(validate_tab_url("about:blank").is_ok());
        assert!(validate_tab_url("javascript:alert(1)").is_err());
        assert!(validate_tab_url("file:///etc/passwd").is_err());
        assert!(validate_tab_url("data:text/html,<script>").is_err());

        assert!(is_loopback_origin(None));
        assert!(is_loopback_origin(Some("http://127.0.0.1:4000")));
        assert!(is_loopback_origin(Some("http://localhost:3000")));
        assert!(is_loopback_origin(Some("http://[::1]:3000")));
        assert!(!is_loopback_origin(Some("https://192.168.1.50:3000")));
    }

    #[test]
    fn strips_crx3_header_and_enforces_cdp_allowlist_and_run_ownership() {
        let mut crx3 = Vec::new();
        crx3.extend_from_slice(b"Cr24");
        crx3.extend_from_slice(&3u32.to_le_bytes());
        crx3.extend_from_slice(&4u32.to_le_bytes());
        crx3.extend_from_slice(&[1, 2, 3, 4]); // dummy protobuf header
        crx3.extend_from_slice(b"PK\x03\x04zipdata");
        assert_eq!(strip_crx_header(&crx3).unwrap(), b"PK\x03\x04zipdata");

        assert!(is_allowed_bridge_cdp_method("Target.getTargets", false));
        assert!(!is_allowed_bridge_cdp_method("Extensions.loadUnpacked", false));
        assert!(is_allowed_bridge_cdp_method("Page.navigate", true));
        assert!(!is_allowed_bridge_cdp_method("Browser.close", true));

        let reg = AutomationRunRegistry::new();
        reg.create(CreateAutomationRunRequest {
            run_id: "run-1".into(),
            hidden_origin: Some("http://127.0.0.1:4000".into()),
        })
        .unwrap();
        reg.register_owned_target("run-1", "tab-created").unwrap();
        assert!(reg.can_close_target("run-1", "tab-created").unwrap());
        assert!(!reg.can_close_target("run-1", "user-tab").unwrap());
        reg.release("run-1").unwrap();
    }

    #[test]
    fn builds_chromium_host_args_without_tcp_debug_port() {
        let args = build_chromium_host_args(
            Path::new("/tmp/cabinet-profile"),
            Some("http://127.0.0.1:4000"),
            1440,
            900,
            Some("https://example.com"),
        );
        assert!(args.iter().any(|a| a == "--remote-debugging-pipe"));
        assert!(args.iter().any(|a| a == "--cabinet-ui-url=http://127.0.0.1:4000"));
        assert!(args.iter().any(|a| a == "--window-size=1440,900"));
        assert!(args.iter().any(|a| a == "https://example.com"));
        assert!(!args.iter().any(|a| a.starts_with("--remote-debugging-port")));
    }
}
