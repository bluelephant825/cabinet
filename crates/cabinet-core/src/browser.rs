use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::cdp::{CdpPipeParser, encode_cdp_message};
use crate::db::CabinetDb;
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedWindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

pub fn browser_state_path(profile_dir: &Path) -> PathBuf {
    if profile_dir.file_name().and_then(|n| n.to_str()) == Some("Profile") {
        if let Some(parent) = profile_dir.parent() {
            return parent.join("state.json");
        }
    }
    profile_dir
        .parent()
        .unwrap_or(profile_dir)
        .join("browser-state.json")
}

pub fn load_saved_window_bounds(state_path: &Path) -> Option<SavedWindowBounds> {
    let raw = std::fs::read_to_string(state_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let bounds = parsed.get("bounds")?;
    let x = bounds.get("x").and_then(Value::as_f64)?.round() as i32;
    let y = bounds.get("y").and_then(Value::as_f64)?.round() as i32;
    let width = bounds.get("width").and_then(Value::as_f64)?.round();
    let height = bounds.get("height").and_then(Value::as_f64)?.round();
    if width < 320.0 || height < 240.0 || width > 7680.0 || height > 4320.0 {
        return None;
    }
    Some(SavedWindowBounds {
        x,
        y,
        width: width as u32,
        height: height as u32,
    })
}

pub fn save_window_bounds(state_path: &Path, bounds: SavedWindowBounds) -> CoreResult<()> {
    if bounds.width < 320 || bounds.height < 240 || bounds.width > 7680 || bounds.height > 4320 {
        return Ok(());
    }
    let mut existing = std::fs::read_to_string(state_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    existing.insert(
        "bounds".to_string(),
        json!({
            "x": bounds.x,
            "y": bounds.y,
            "width": bounds.width,
            "height": bounds.height,
        }),
    );
    if let Some(parent) = state_path.parent() {
        std::fs::create_dir_all(parent).map_err(CoreError::Io)?;
    }
    let mut serialized = serde_json::to_string_pretty(&Value::Object(existing))
        .map_err(|e| CoreError::Internal(format!("state json failed: {e}")))?;
    serialized.push('\n');
    let tmp = state_path.with_extension(format!("json.tmp-{}", std::process::id()));
    std::fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    std::fs::rename(&tmp, state_path).map_err(CoreError::Io)?;
    Ok(())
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
    build_chromium_host_args_with_position(profile_dir, ui_url, width, height, None, initial_url)
}

pub fn build_chromium_host_args_with_position(
    profile_dir: &Path,
    ui_url: Option<&str>,
    width: u32,
    height: u32,
    position: Option<(i32, i32)>,
    initial_url: Option<&str>,
) -> Vec<String> {
    let w = width.clamp(320, 7680);
    let h = height.clamp(240, 4320);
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
    if let Some((x, y)) = position {
        args.push(format!("--window-position={x},{y}"));
    }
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

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTab {
    pub id: String,
    pub target_id: String,
    pub url: String,
    pub title: String,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabNavigationEntry {
    pub id: i64,
    pub url: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabNavigationHistory {
    pub current_index: usize,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub entries: Vec<TabNavigationEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedTabContent {
    pub url: String,
    pub title: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta_description: Option<String>,
}

#[derive(Debug, Clone)]
struct TrackedTarget {
    target_id: String,
    target_type: String,
    url: String,
    title: String,
}

fn is_internal_target_type_and_url(target_type: &str, url: &str) -> bool {
    if target_type != "page" {
        return true;
    }
    if url.starts_with("chrome-extension://") {
        return false;
    }
    url.starts_with("chrome://") || url.starts_with("devtools://")
}

const SHIFT_CLICK_SAME_TAB_SCRIPT: &str = r#"(() => {
  if (window.__cabinetShiftClickInstalled || window.cabinetHost) return;
  window.__cabinetShiftClickInstalled = true;
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
    let anchor = null;
    for (const node of path) {
      if (node && node.tagName && String(node.tagName).toLowerCase() === "a" && node.href) {
        anchor = node;
        break;
      }
    }
    if (!anchor || anchor.hasAttribute("download")) return;
    const href = anchor.href;
    if (!href || /^javascript:/i.test(href)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    window.location.assign(href);
  }, true);
})();"#;

struct CdpSessionState {
    targets: HashMap<String, TrackedTarget>,
    sessions: HashMap<String, String>, // targetId -> sessionId
    active_target_id: Option<String>,
}

type BrowserEventCallback = Arc<dyn Fn(&str) + Send + Sync>;

enum PendingReply {
    Async(oneshot::Sender<CoreResult<Value>>),
    Sync(std::sync::mpsc::SyncSender<CoreResult<Value>>),
}

impl PendingReply {
    fn send(self, res: CoreResult<Value>) {
        match self {
            PendingReply::Async(tx) => {
                let _ = tx.send(res);
            }
            PendingReply::Sync(tx) => {
                let _ = tx.send(res);
            }
        }
    }
}

/// Thread-safe CDP pipe handle communicating with `cabinet-chromium` over
/// parent ends of `--remote-debugging-pipe` (child FD 3 write / FD 4 read).
struct CdpPipeHandle {
    next_id: Arc<AtomicU64>,
    writer: Arc<Mutex<File>>,
    pending: Arc<Mutex<HashMap<u64, PendingReply>>>,
    state: Arc<Mutex<CdpSessionState>>,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

impl CdpPipeHandle {
    fn new(
        writer: File,
        mut reader: File,
        on_browser_event: Option<BrowserEventCallback>,
        history_db: Option<CabinetDb>,
    ) -> Arc<Self> {
        let pending: Arc<Mutex<HashMap<u64, PendingReply>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let state = Arc::new(Mutex::new(CdpSessionState {
            targets: HashMap::new(),
            sessions: HashMap::new(),
            active_target_id: None,
        }));
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer = Arc::new(Mutex::new(writer));
        let next_id = Arc::new(AtomicU64::new(1));

        let pending_bg = Arc::clone(&pending);
        let state_bg = Arc::clone(&state);
        let closed_bg = Arc::clone(&closed);
        let writer_bg = Arc::clone(&writer);
        let next_id_bg = Arc::clone(&next_id);

        std::thread::spawn(move || {
            let mut parser = CdpPipeParser::default();
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        for msg in parser.push(&buf[..n]) {
                            if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                                if let Some(tx) = pending_bg.lock().unwrap().remove(&id) {
                                    if let Some(err) = msg.get("error") {
                                        let message = err
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("CDP error")
                                            .to_string();
                                        tx.send(Err(CoreError::Internal(message)));
                                    } else {
                                        tx.send(Ok(msg
                                            .get("result")
                                            .cloned()
                                            .unwrap_or(Value::Null)));
                                    }
                                }
                                continue;
                            }

                            let Some(method) = msg.get("method").and_then(Value::as_str) else {
                                continue;
                            };
                            let params = msg.get("params");
                            let session_id = msg.get("sessionId").and_then(Value::as_str);
                            let mut emit_tab = false;

                            match method {
                                "Target.targetCreated" | "Target.targetInfoChanged" => {
                                    if let Some(info) = params.and_then(|p| p.get("targetInfo")) {
                                        let ttype = info
                                            .get("type")
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        let tid = info
                                            .get("targetId")
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        if ttype == "page" && !tid.is_empty() {
                                            let url = info
                                                .get("url")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .to_string();
                                            let title = info
                                                .get("title")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .to_string();
                                            let prev_url = {
                                                let mut st = state_bg.lock().unwrap();
                                                let prev = st.targets.get(tid).cloned();
                                                let prev_url = prev.as_ref().map(|t| t.url.clone());
                                                let merged_title = if !title.is_empty() {
                                                    title.clone()
                                                } else if prev_url.as_deref() == Some(url.as_str()) {
                                                    prev.map(|t| t.title).unwrap_or_default()
                                                } else {
                                                    String::new()
                                                };
                                                st.targets.insert(
                                                    tid.to_string(),
                                                    TrackedTarget {
                                                        target_id: tid.to_string(),
                                                        target_type: ttype.to_string(),
                                                        url: url.clone(),
                                                        title: merged_title,
                                                    },
                                                );
                                                if st.active_target_id.is_none()
                                                    && !is_internal_target_type_and_url(ttype, &url)
                                                {
                                                    st.active_target_id = Some(tid.to_string());
                                                }
                                                prev_url
                                            };
                                            if let Some(ref db) = history_db {
                                                if url.starts_with("http://") || url.starts_with("https://") {
                                                    if prev_url.as_deref() != Some(url.as_str()) {
                                                        let _ = db.record_browser_history(&url, &title, None);
                                                    } else if !title.is_empty() {
                                                        let _ = db.update_browser_history_title(&url, &title);
                                                    }
                                                }
                                            }
                                            if !is_internal_target_type_and_url(ttype, &url) {
                                                emit_tab = true;
                                            }
                                        }
                                    }
                                }
                                "Target.attachedToTarget" => {
                                    if let (Some(sid), Some(info)) = (
                                        params.and_then(|p| p.get("sessionId")).and_then(Value::as_str),
                                        params.and_then(|p| p.get("targetInfo")),
                                    ) {
                                        let ttype = info.get("type").and_then(Value::as_str).unwrap_or("");
                                        let tid = info.get("targetId").and_then(Value::as_str).unwrap_or("");
                                        if ttype == "page" && !tid.is_empty() {
                                            {
                                                let mut st = state_bg.lock().unwrap();
                                                st.sessions.insert(tid.to_string(), sid.to_string());
                                            }
                                            // Enable Page domain so in-page link clicks and SPA
                                            // navigations immediately emit frameNavigated / navigatedWithinDocument.
                                            let target_url = info
                                                .get("url")
                                                .and_then(Value::as_str)
                                                .unwrap_or("");
                                            let req_id = next_id_bg.fetch_add(1, Ordering::Relaxed);
                                            let enable_msg = json!({
                                                "id": req_id,
                                                "method": "Page.enable",
                                                "params": {},
                                                "sessionId": sid,
                                            });
                                            let mut batch = encode_cdp_message(&enable_msg);
                                            if !is_internal_target_type_and_url(ttype, target_url) {
                                                let script_id = next_id_bg.fetch_add(1, Ordering::Relaxed);
                                                let add_script_msg = json!({
                                                    "id": script_id,
                                                    "method": "Page.addScriptToEvaluateOnNewDocument",
                                                    "params": { "source": SHIFT_CLICK_SAME_TAB_SCRIPT },
                                                    "sessionId": sid,
                                                });
                                                batch.extend_from_slice(&encode_cdp_message(&add_script_msg));
                                                let eval_id = next_id_bg.fetch_add(1, Ordering::Relaxed);
                                                let eval_msg = json!({
                                                    "id": eval_id,
                                                    "method": "Runtime.evaluate",
                                                    "params": { "expression": SHIFT_CLICK_SAME_TAB_SCRIPT },
                                                    "sessionId": sid,
                                                });
                                                batch.extend_from_slice(&encode_cdp_message(&eval_msg));
                                            }
                                            if let Ok(mut w) = writer_bg.lock() {
                                                let _ = w.write_all(&batch);
                                                let _ = w.flush();
                                            }
                                        }
                                    }
                                }
                                "Target.targetDestroyed" => {
                                    if let Some(tid) =
                                        params.and_then(|p| p.get("targetId")).and_then(Value::as_str)
                                    {
                                        let mut st = state_bg.lock().unwrap();
                                        if st.targets.remove(tid).is_some() {
                                            emit_tab = true;
                                        }
                                        st.sessions.remove(tid);
                                        if st.active_target_id.as_deref() == Some(tid) {
                                            st.active_target_id = None;
                                        }
                                    }
                                }
                                "Target.detachedFromTarget" => {
                                    if let Some(sid) =
                                        params.and_then(|p| p.get("sessionId")).and_then(Value::as_str)
                                    {
                                        let mut st = state_bg.lock().unwrap();
                                        st.sessions.retain(|_, v| v != sid);
                                    }
                                }
                                "Page.frameNavigated" => {
                                    if let (Some(sid), Some(frame)) =
                                        (session_id, params.and_then(|p| p.get("frame")))
                                    {
                                        let is_top = frame
                                            .get("parentId")
                                            .and_then(Value::as_str)
                                            .is_none();
                                        if is_top {
                                            if let Some(url) =
                                                frame.get("url").and_then(Value::as_str)
                                            {
                                                let mut changed = false;
                                                {
                                                    let mut st = state_bg.lock().unwrap();
                                                    let tid = st
                                                        .sessions
                                                        .iter()
                                                        .find(|(_, v)| v.as_str() == sid)
                                                        .map(|(k, _)| k.clone());
                                                    if let Some(tid) = tid {
                                                        if let Some(target) = st.targets.get_mut(&tid) {
                                                            if target.url != url {
                                                                target.url = url.to_string();
                                                                target.title.clear();
                                                                changed = true;
                                                            }
                                                        }
                                                    }
                                                }
                                                if changed {
                                                    if let Some(ref db) = history_db {
                                                        let _ = db.record_browser_history(url, "", None);
                                                    }
                                                    emit_tab = true;
                                                }
                                            }
                                        }
                                    }
                                }
                                "Page.navigatedWithinDocument" => {
                                    if let (Some(sid), Some(url)) = (
                                        session_id,
                                        params.and_then(|p| p.get("url")).and_then(Value::as_str),
                                    ) {
                                        let mut changed = false;
                                        {
                                            let mut st = state_bg.lock().unwrap();
                                            let tid = st
                                                .sessions
                                                .iter()
                                                .find(|(_, v)| v.as_str() == sid)
                                                .map(|(k, _)| k.clone());
                                            if let Some(tid) = tid {
                                                if let Some(target) = st.targets.get_mut(&tid) {
                                                    if target.url != url {
                                                        target.url = url.to_string();
                                                        changed = true;
                                                    }
                                                }
                                            }
                                        }
                                        if changed {
                                            if let Some(ref db) = history_db {
                                                let _ = db.record_browser_history(url, "", None);
                                            }
                                            emit_tab = true;
                                        }
                                    }
                                }
                                "Page.domContentEventFired" | "Page.loadEventFired" => {
                                    if let Some(sid) = session_id {
                                        let is_web_tab = {
                                            let st = state_bg.lock().unwrap();
                                            st.sessions
                                                .iter()
                                                .find(|(_, v)| v.as_str() == sid)
                                                .and_then(|(tid, _)| st.targets.get(tid))
                                                .map(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                                                .unwrap_or(false)
                                        };
                                        if is_web_tab {
                                            emit_tab = true;
                                        }
                                    }
                                }
                                _ => {}
                            }

                            if emit_tab {
                                if let Some(ref cb) = on_browser_event {
                                    cb("browser:tab");
                                }
                            }
                        }
                    }
                }
            }
            closed_bg.store(true, Ordering::Relaxed);
            let mut map = pending_bg.lock().unwrap();
            for (_, tx) in map.drain() {
                tx.send(Err(CoreError::Internal("CDP pipe closed".into())));
            }
        });

        let handle = Arc::new(Self {
            next_id,
            writer,
            pending,
            state,
            closed,
        });
        // Enable Target discovery + auto-attach so Chromium streams
        // targetCreated/targetInfoChanged AND page frameNavigated / navigatedWithinDocument.
        let _ = handle.send_fire_and_forget(
            "Target.setDiscoverTargets",
            Some(json!({ "discover": true })),
            None,
        );
        let _ = handle.send_fire_and_forget(
            "Target.setAutoAttach",
            Some(json!({
                "autoAttach": true,
                "waitForDebuggerOnStart": false,
                "flatten": true,
            })),
            None,
        );
        handle
    }

    fn send_fire_and_forget(
        &self,
        method: &str,
        params: Option<Value>,
        session_id: Option<&str>,
    ) -> CoreResult<()> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut msg = json!({ "id": id, "method": method });
        if let Some(p) = params {
            msg["params"] = p;
        }
        if let Some(sid) = session_id {
            msg["sessionId"] = Value::String(sid.to_string());
        }
        let encoded = encode_cdp_message(&msg);
        let mut w = self.writer.lock().unwrap();
        w.write_all(&encoded).map_err(CoreError::Io)?;
        let _ = w.flush();
        Ok(())
    }

    async fn send(
        &self,
        method: &str,
        params: Option<Value>,
        session_id: Option<&str>,
    ) -> CoreResult<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut msg = json!({ "id": id, "method": method });
        if let Some(p) = params {
            msg["params"] = p;
        }
        if let Some(sid) = session_id {
            msg["sessionId"] = Value::String(sid.to_string());
        }

        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .unwrap()
            .insert(id, PendingReply::Async(tx));

        let encoded = encode_cdp_message(&msg);
        {
            let mut w = self.writer.lock().unwrap();
            if let Err(err) = w.write_all(&encoded) {
                self.pending.lock().unwrap().remove(&id);
                return Err(CoreError::Io(err));
            }
            let _ = w.flush();
        }

        match tokio::time::timeout(Duration::from_secs(15), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(CoreError::Internal("CDP response channel closed".into())),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(CoreError::Internal(format!("CDP request timed out: {method}")))
            }
        }
    }

    fn send_blocking(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> CoreResult<Value> {
        if self.closed.load(Ordering::Relaxed) {
            return Err(CoreError::Internal("CDP pipe closed".into()));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut msg = json!({ "id": id, "method": method });
        if let Some(p) = params {
            msg["params"] = p;
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.pending
            .lock()
            .unwrap()
            .insert(id, PendingReply::Sync(tx));

        let encoded = encode_cdp_message(&msg);
        {
            let mut w = self.writer.lock().unwrap();
            if let Err(err) = w.write_all(&encoded) {
                self.pending.lock().unwrap().remove(&id);
                return Err(CoreError::Io(err));
            }
            let _ = w.flush();
        }

        match rx.recv_timeout(timeout) {
            Ok(res) => res,
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(CoreError::Internal(format!("CDP request timed out: {method}")))
            }
        }
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }

    async fn session_for(&self, target_id: &str) -> CoreResult<String> {
        if let Some(cached) = self.state.lock().unwrap().sessions.get(target_id).cloned() {
            return Ok(cached);
        }
        let res = self
            .send(
                "Target.attachToTarget",
                Some(json!({ "targetId": target_id, "flatten": true })),
                None,
            )
            .await?;
        let sid = res
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::Internal(format!("Could not attach to target {target_id}")))?
            .to_string();
        self.state
            .lock()
            .unwrap()
            .sessions
            .insert(target_id.to_string(), sid.clone());
        let _ = self.send("Page.enable", Some(json!({})), Some(&sid)).await;
        let is_web_tab = {
            let st = self.state.lock().unwrap();
            st.targets
                .get(target_id)
                .map(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                .unwrap_or(true)
        };
        if is_web_tab {
            let _ = self
                .send(
                    "Page.addScriptToEvaluateOnNewDocument",
                    Some(json!({ "source": SHIFT_CLICK_SAME_TAB_SCRIPT })),
                    Some(&sid),
                )
                .await;
            let _ = self
                .send(
                    "Runtime.evaluate",
                    Some(json!({ "expression": SHIFT_CLICK_SAME_TAB_SCRIPT })),
                    Some(&sid),
                )
                .await;
        }
        Ok(sid)
    }

    async fn refresh_targets(&self) -> CoreResult<()> {
        let res = self.send("Target.getTargets", None, None).await?;
        if let Some(infos) = res.get("targetInfos").and_then(Value::as_array) {
            let mut st = self.state.lock().unwrap();
            let mut live_ids = HashSet::new();
            for info in infos {
                let ttype = info.get("type").and_then(Value::as_str).unwrap_or("");
                let tid = info.get("targetId").and_then(Value::as_str).unwrap_or("");
                if ttype != "page" || tid.is_empty() {
                    continue;
                }
                live_ids.insert(tid.to_string());
                st.targets.insert(
                    tid.to_string(),
                    TrackedTarget {
                        target_id: tid.to_string(),
                        target_type: ttype.to_string(),
                        url: info
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        title: info
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    },
                );
            }
            st.targets.retain(|k, _| live_ids.contains(k));
            st.sessions.retain(|k, _| live_ids.contains(k));
            if let Some(ref active) = st.active_target_id {
                if !live_ids.contains(active) {
                    st.active_target_id = None;
                }
            }
        }
        Ok(())
    }

    async fn ensure_active_target(&self) {
        let candidate_ids: Vec<String> = {
            let st = self.state.lock().unwrap();
            if let Some(ref active) = st.active_target_id {
                if st
                    .targets
                    .get(active)
                    .map(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                    .unwrap_or(false)
                {
                    return;
                }
            }
            st.targets
                .values()
                .filter(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                .map(|t| t.target_id.clone())
                .collect()
        };

        if candidate_ids.is_empty() {
            return;
        }
        let chosen = if candidate_ids.len() == 1 {
            Some(candidate_ids[0].clone())
        } else {
            let mut visible_id: Option<String> = None;
            for tid in &candidate_ids {
                if let Ok(sid) = self.session_for(tid).await {
                    if let Ok(res) = self
                        .send(
                            "Runtime.evaluate",
                            Some(json!({
                                "expression": "document.visibilityState",
                                "returnByValue": true,
                            })),
                            Some(&sid),
                        )
                        .await
                    {
                        if res.pointer("/result/value").and_then(Value::as_str) == Some("visible") {
                            visible_id = Some(tid.clone());
                            break;
                        }
                    }
                }
            }
            visible_id.or_else(|| candidate_ids.into_iter().next())
        };

        if let Some(id) = chosen {
            let _ = self
                .send("Target.activateTarget", Some(json!({ "targetId": id })), None)
                .await;
            if let Ok(sid) = self.session_for(&id).await {
                let _ = self
                    .send("Page.bringToFront", Some(json!({})), Some(&sid))
                    .await;
            }
            self.state.lock().unwrap().active_target_id = Some(id);
        }
    }

    fn snapshot_tabs(&self) -> Vec<BrowserTab> {
        let st = self.state.lock().unwrap();
        let active_id = st.active_target_id.as_deref();
        st.targets
            .values()
            .filter(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
            .map(|t| BrowserTab {
                id: t.target_id.clone(),
                target_id: t.target_id.clone(),
                url: if t.url.is_empty() {
                    "about:blank".to_string()
                } else {
                    t.url.clone()
                },
                title: t.title.clone(),
                active: active_id == Some(t.target_id.as_str()),
            })
            .collect()
    }
}

struct ChromiumHostInner {
    chromium_path: Option<PathBuf>,
    data_parent_dir: PathBuf,
    profile_dir: PathBuf,
    default_ui_url: Option<String>,
    host_mode: bool,
    exit_on_quit: bool,
    child: Option<Child>,
    /// Live CDP pipe client attached to Chromium's `--remote-debugging-pipe` (FDs 3 & 4).
    /// Keeping this open keeps Chromium alive and enables real native web tabs.
    cdp: Option<Arc<CdpPipeHandle>>,
    on_browser_event: Option<BrowserEventCallback>,
    history_db: Option<CabinetDb>,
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
                cdp: None,
                on_browser_event: None,
                history_db: None,
            })),
        }
    }

    pub fn set_event_callback(&self, cb: BrowserEventCallback) {
        self.inner.lock().unwrap().on_browser_event = Some(cb);
    }

    pub fn set_history_db(&self, db: CabinetDb) {
        self.inner.lock().unwrap().history_db = Some(db);
    }

    fn emit_browser_event(&self, event_type: &str) {
        let cb = self.inner.lock().unwrap().on_browser_event.clone();
        if let Some(cb) = cb {
            cb(event_type);
        }
    }

    fn cdp_handle(&self) -> CoreResult<Arc<CdpPipeHandle>> {
        self.inner
            .lock()
            .unwrap()
            .cdp
            .clone()
            .ok_or_else(|| CoreError::Internal("Browser is not running".into()))
    }

    pub async fn list_tabs(&self) -> CoreResult<Vec<BrowserTab>> {
        let cdp = self.cdp_handle()?;
        cdp.refresh_targets().await?;
        cdp.ensure_active_target().await;
        Ok(cdp.snapshot_tabs())
    }

    pub async fn open_tab(&self, url: &str) -> CoreResult<BrowserTab> {
        validate_tab_url(url).map_err(|msg| CoreError::InvalidPath(msg.to_string()))?;
        let cdp = self.cdp_handle()?;
        cdp.refresh_targets().await?;

        // If there is a lone about:blank page target (launch debris), reuse it
        // instead of stacking a second tab, matching server/browser/browser-session.ts.
        let lone_blank = {
            let st = cdp.state.lock().unwrap();
            let pages: Vec<&TrackedTarget> = st
                .targets
                .values()
                .filter(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                .collect();
            if pages.len() == 1
                && (pages[0].url.is_empty() || pages[0].url == "about:blank")
            {
                Some(pages[0].target_id.clone())
            } else {
                None
            }
        };

        if let Some(tid) = lone_blank {
            let sid = cdp.session_for(&tid).await?;
            let nav = cdp
                .send("Page.navigate", Some(json!({ "url": url })), Some(&sid))
                .await?;
            if let Some(err_text) = nav.get("errorText").and_then(Value::as_str) {
                return Err(CoreError::Internal(err_text.to_string()));
            }
            let _ = cdp
                .send("Target.activateTarget", Some(json!({ "targetId": tid })), None)
                .await;
            let _ = cdp
                .send("Page.bringToFront", Some(json!({})), Some(&sid))
                .await;
            {
                let mut st = cdp.state.lock().unwrap();
                st.active_target_id = Some(tid.clone());
                if let Some(t) = st.targets.get_mut(&tid) {
                    t.url = url.to_string();
                }
            }
            return Ok(BrowserTab {
                id: tid.clone(),
                target_id: tid,
                url: url.to_string(),
                title: String::new(),
                active: true,
            });
        }

        let no_windows = {
            let st = cdp.state.lock().unwrap();
            st.targets.is_empty()
        };
        let created = match cdp
            .send(
                "Target.createTarget",
                Some(json!({ "url": url, "newWindow": no_windows, "background": false })),
                None,
            )
            .await
        {
            Ok(v) => v,
            Err(CoreError::Internal(msg)) if msg.to_lowercase().contains("no browser is open") => {
                cdp.send(
                    "Target.createTarget",
                    Some(json!({ "url": url, "newWindow": true, "background": false })),
                    None,
                )
                .await?
            }
            Err(e) => return Err(e),
        };
        let tid = created
            .get("targetId")
            .and_then(Value::as_str)
            .ok_or_else(|| CoreError::Internal("Target.createTarget returned no targetId".into()))?
            .to_string();
        let _ = cdp
            .send("Target.activateTarget", Some(json!({ "targetId": tid })), None)
            .await;
        if let Ok(sid) = cdp.session_for(&tid).await {
            let _ = cdp
                .send("Page.bringToFront", Some(json!({})), Some(&sid))
                .await;
        }
        {
            let mut st = cdp.state.lock().unwrap();
            st.active_target_id = Some(tid.clone());
            st.targets.insert(
                tid.clone(),
                TrackedTarget {
                    target_id: tid.clone(),
                    target_type: "page".into(),
                    url: url.to_string(),
                    title: String::new(),
                },
            );
        }
        Ok(BrowserTab {
            id: tid.clone(),
            target_id: tid,
            url: url.to_string(),
            title: String::new(),
            active: true,
        })
    }

    pub async fn activate_tab(&self, id: &str) -> CoreResult<BrowserTab> {
        let cdp = self.cdp_handle()?;
        cdp.send("Target.activateTarget", Some(json!({ "targetId": id })), None)
            .await?;
        if let Ok(sid) = cdp.session_for(id).await {
            let _ = cdp
                .send("Page.bringToFront", Some(json!({})), Some(&sid))
                .await;
        }
        let tab = {
            let mut st = cdp.state.lock().unwrap();
            st.active_target_id = Some(id.to_string());
            let target = st.targets.get(id);
            BrowserTab {
                id: id.to_string(),
                target_id: id.to_string(),
                url: target
                    .map(|t| t.url.clone())
                    .filter(|u| !u.is_empty())
                    .unwrap_or_else(|| "about:blank".into()),
                title: target.map(|t| t.title.clone()).unwrap_or_default(),
                active: true,
            }
        };
        Ok(tab)
    }

    pub async fn close_tab(&self, id: &str) -> CoreResult<()> {
        let cdp = self.cdp_handle()?;
        let _ = cdp.refresh_targets().await;

        // Never call Target.closeTarget on the last remaining browser page
        // target: in Chromium host mode (CABINET_EXIT_ON_BROWSER_QUIT=1),
        // closing the final tab closes the host window and quits Cabinet.
        // Instead, reset the sole remaining tab cleanly to about:blank.
        let (is_last_page, current_url) = {
            let st = cdp.state.lock().unwrap();
            let pages: Vec<&TrackedTarget> = st
                .targets
                .values()
                .filter(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                .collect();
            let other_pages = pages.iter().filter(|t| t.target_id != id).count();
            let cur_url = st
                .targets
                .get(id)
                .map(|t| t.url.clone())
                .unwrap_or_default();
            (other_pages == 0, cur_url)
        };

        if is_last_page {
            if !current_url.is_empty() && current_url != "about:blank" {
                if let Ok(sid) = cdp.session_for(id).await {
                    let _ = cdp
                        .send(
                            "Page.navigate",
                            Some(json!({ "url": "about:blank" })),
                            Some(&sid),
                        )
                        .await;
                }
            }
            {
                let mut st = cdp.state.lock().unwrap();
                if let Some(t) = st.targets.get_mut(id) {
                    t.url = "about:blank".into();
                    t.title.clear();
                }
                st.active_target_id = Some(id.to_string());
            }
            self.emit_browser_event("browser:tab");
            return Ok(());
        }

        cdp.send("Target.closeTarget", Some(json!({ "targetId": id })), None)
            .await?;
        {
            let mut st = cdp.state.lock().unwrap();
            st.targets.remove(id);
            st.sessions.remove(id);
            if st.active_target_id.as_deref() == Some(id) {
                st.active_target_id = None;
            }
        }
        cdp.ensure_active_target().await;
        self.emit_browser_event("browser:tab");
        Ok(())
    }

    pub async fn navigate_tab(&self, id: &str, url: &str) -> CoreResult<BrowserTab> {
        validate_tab_url(url).map_err(|msg| CoreError::InvalidPath(msg.to_string()))?;
        let cdp = self.cdp_handle()?;
        let sid = cdp.session_for(id).await?;
        let res = cdp
            .send("Page.navigate", Some(json!({ "url": url })), Some(&sid))
            .await?;
        if let Some(err_text) = res.get("errorText").and_then(Value::as_str) {
            return Err(CoreError::Internal(err_text.to_string()));
        }
        let _ = cdp
            .send("Target.activateTarget", Some(json!({ "targetId": id })), None)
            .await;
        let _ = cdp
            .send("Page.bringToFront", Some(json!({})), Some(&sid))
            .await;
        {
            let mut st = cdp.state.lock().unwrap();
            st.active_target_id = Some(id.to_string());
            if let Some(t) = st.targets.get_mut(id) {
                t.url = url.to_string();
                t.title.clear();
            }
        }
        Ok(BrowserTab {
            id: id.to_string(),
            target_id: id.to_string(),
            url: url.to_string(),
            title: String::new(),
            active: true,
        })
    }

    pub async fn get_tab_history(&self, id: &str) -> CoreResult<TabNavigationHistory> {
        let cdp = self.cdp_handle()?;
        let sid = cdp.session_for(id).await?;
        let hist = cdp
            .send("Page.getNavigationHistory", Some(json!({})), Some(&sid))
            .await?;
        Ok(parse_cdp_navigation_history(&hist))
    }

    pub async fn navigate_to_history_entry(
        &self,
        id: &str,
        entry_id: i64,
    ) -> CoreResult<TabNavigationHistory> {
        let cdp = self.cdp_handle()?;
        let sid = cdp.session_for(id).await?;
        let before = self.get_tab_history(id).await?;
        let target_entry = before.entries.iter().find(|e| e.id == entry_id).cloned();
        cdp.send(
            "Page.navigateToHistoryEntry",
            Some(json!({ "entryId": entry_id })),
            Some(&sid),
        )
        .await?;
        if let Some(ref entry) = target_entry {
            let mut st = cdp.state.lock().unwrap();
            st.active_target_id = Some(id.to_string());
            if let Some(t) = st.targets.get_mut(id) {
                t.url = entry.url.clone();
                t.title = entry.title.clone();
            }
            return Ok(build_expected_navigation_history(&before, entry.id));
        }
        self.get_tab_history(id).await
    }

    pub async fn navigate_history(
        &self,
        id: &str,
        delta: isize,
    ) -> CoreResult<(bool, TabNavigationHistory)> {
        let cdp = self.cdp_handle()?;
        let sid = cdp.session_for(id).await?;
        let hist = cdp
            .send("Page.getNavigationHistory", Some(json!({})), Some(&sid))
            .await?;
        let parsed = parse_cdp_navigation_history(&hist);
        let next = parsed.current_index as isize + delta;
        if next < 0 || (next as usize) >= parsed.entries.len() {
            return Ok((true, parsed)); // skipped
        }
        let target_entry = parsed.entries[next as usize].clone();
        cdp.send(
            "Page.navigateToHistoryEntry",
            Some(json!({ "entryId": target_entry.id })),
            Some(&sid),
        )
        .await?;
        {
            let mut st = cdp.state.lock().unwrap();
            st.active_target_id = Some(id.to_string());
            if let Some(t) = st.targets.get_mut(id) {
                t.url = target_entry.url.clone();
                t.title = target_entry.title.clone();
            }
        }
        let expected = build_expected_navigation_history(&parsed, target_entry.id);
        Ok((false, expected))
    }

    pub async fn extract_tab(&self, id: &str) -> CoreResult<ExtractedTabContent> {
        let cdp = self.cdp_handle()?;
        let sid = cdp.session_for(id).await?;
        let expression = r#"(() => {
            const cap = 65536;
            const main = document.querySelector('main, article, [role="main"]');
            const rawText = (main && main.innerText && main.innerText.trim().length > 200)
                ? main.innerText
                : ((document.body && document.body.innerText) || '');
            const cleaned = rawText.replace(/\n{3,}/g, '\n\n').trim();
            const sel = (window.getSelection && window.getSelection()?.toString() || '').trim();
            const meta = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
            return {
                url: location.href || '',
                title: document.title || '',
                text: cleaned.length > cap ? cleaned.slice(0, cap) : cleaned,
                selection: sel ? sel.slice(0, 8192) : null,
                metaDescription: meta ? meta.trim().slice(0, 1024) : null,
            };
        })()"#;
        let res = cdp
            .send(
                "Runtime.evaluate",
                Some(json!({
                    "expression": expression,
                    "returnByValue": true,
                    "awaitPromise": true,
                })),
                Some(&sid),
            )
            .await?;
        let val = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
        Ok(ExtractedTabContent {
            url: val.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
            title: val.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
            text: val.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
            selection: val
                .get("selection")
                .and_then(Value::as_str)
                .map(str::to_string),
            meta_description: val
                .get("metaDescription")
                .and_then(Value::as_str)
                .map(str::to_string),
        })
    }

    pub async fn reload_tab(&self, id: &str) -> CoreResult<()> {
        let cdp = self.cdp_handle()?;
        let sid = cdp.session_for(id).await?;
        cdp.send("Page.reload", Some(json!({})), Some(&sid)).await?;
        Ok(())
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
        let state_path = browser_state_path(&guard.profile_dir);
        let saved_bounds = load_saved_window_bounds(&state_path);
        let launch_width = req
            .width
            .or_else(|| saved_bounds.map(|b| b.width))
            .unwrap_or(1200);
        let launch_height = req
            .height
            .or_else(|| saved_bounds.map(|b| b.height))
            .unwrap_or(800);
        let launch_position = saved_bounds.map(|b| (b.x, b.y));
        let ui_url = req
            .ui_url
            .as_deref()
            .or(guard.default_ui_url.as_deref())
            .filter(|_| guard.host_mode || req.ui_url.is_some());
        let args = build_chromium_host_args_with_position(
            &guard.profile_dir,
            ui_url,
            launch_width,
            launch_height,
            launch_position,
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

        let on_event = guard.on_browser_event.clone();
        let history_db = guard.history_db.clone();
        let (child, cdp_handle) =
            spawn_chromium_with_cdp_pipes(&bin, &args, stdout_cfg, stderr_cfg, on_event, history_db)?;
        let pid = child.id();
        guard.child = Some(child);
        if let Some(ref cdp) = cdp_handle {
            spawn_window_bounds_tracker(Arc::clone(cdp), state_path, saved_bounds);
        }
        guard.cdp = cdp_handle;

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
                    g.cdp = None;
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

/// Background tracker that restores exact saved window bounds once Chromium's
/// host window appears (preventing Chromium's profile Preferences from drifting),
/// then polls `Browser.getWindowBounds` every 500ms and atomically persists any
/// normal-state move/resize to `state.json` so the next launch opens at the exact
/// same position and dimensions.
fn spawn_window_bounds_tracker(
    cdp: Arc<CdpPipeHandle>,
    state_path: PathBuf,
    initial_saved: Option<SavedWindowBounds>,
) {
    std::thread::spawn(move || {
        let timeout = Duration::from_secs(3);
        let mut window_id: Option<i64> = None;

        // Wait up to ~10s for Chromium to finish creating its window.
        for _ in 0..50 {
            if cdp.is_closed() {
                return;
            }
            if let Some(wid) = resolve_host_window_id(&cdp, timeout) {
                window_id = Some(wid);
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }

        let mut last_saved = initial_saved;

        // Enforce exact saved bounds right after window creation (in case Chromium's
        // internal Preferences shifted or ignored --window-position/--window-size).
        if let (Some(wid), Some(saved)) = (window_id, initial_saved) {
            if let Some(current) = query_normal_window_bounds(&cdp, wid, timeout) {
                if current != saved {
                    let _ = cdp.send_blocking(
                        "Browser.setWindowBounds",
                        Some(json!({
                            "windowId": wid,
                            "bounds": {
                                "left": saved.x,
                                "top": saved.y,
                                "width": saved.width,
                                "height": saved.height,
                                "windowState": "normal",
                            },
                        })),
                        timeout,
                    );
                    std::thread::sleep(Duration::from_millis(300));
                }
            }
        }

        // Poll every 500ms while Chromium is alive and persist on move/resize.
        loop {
            if cdp.is_closed() {
                break;
            }
            let wid = match window_id {
                Some(w) => w,
                None => match resolve_host_window_id(&cdp, timeout) {
                    Some(w) => {
                        window_id = Some(w);
                        w
                    }
                    None => {
                        std::thread::sleep(Duration::from_millis(500));
                        continue;
                    }
                },
            };

            match cdp.send_blocking(
                "Browser.getWindowBounds",
                Some(json!({ "windowId": wid })),
                timeout,
            ) {
                Ok(res) => {
                    if let Some(bounds) = parse_normal_window_bounds(&res) {
                        if last_saved != Some(bounds) {
                            if save_window_bounds(&state_path, bounds).is_ok() {
                                last_saved = Some(bounds);
                            }
                        }
                    }
                }
                Err(_) => {
                    // Window may have been recreated or closed; re-resolve next tick.
                    window_id = None;
                }
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    });
}

fn resolve_host_window_id(cdp: &CdpPipeHandle, timeout: Duration) -> Option<i64> {
    let targets = cdp.send_blocking("Target.getTargets", None, timeout).ok()?;
    let infos = targets.get("targetInfos")?.as_array()?;
    let target_id = infos
        .iter()
        .find(|info| info.get("type").and_then(Value::as_str) == Some("page"))
        .or_else(|| {
            infos
                .iter()
                .find(|info| info.get("type").and_then(Value::as_str) == Some("browser_ui"))
        })
        .and_then(|info| info.get("targetId").and_then(Value::as_str))?;
    let win = cdp
        .send_blocking(
            "Browser.getWindowForTarget",
            Some(json!({ "targetId": target_id })),
            timeout,
        )
        .ok()?;
    win.get("windowId").and_then(Value::as_i64)
}

fn query_normal_window_bounds(
    cdp: &CdpPipeHandle,
    window_id: i64,
    timeout: Duration,
) -> Option<SavedWindowBounds> {
    let res = cdp
        .send_blocking(
            "Browser.getWindowBounds",
            Some(json!({ "windowId": window_id })),
            timeout,
        )
        .ok()?;
    parse_normal_window_bounds(&res)
}

fn parse_normal_window_bounds(res: &Value) -> Option<SavedWindowBounds> {
    let b = res.get("bounds")?;
    if let Some(ws) = b.get("windowState").and_then(Value::as_str) {
        if ws != "normal" {
            return None;
        }
    }
    let left = b.get("left").and_then(Value::as_f64)?.round() as i32;
    let top = b.get("top").and_then(Value::as_f64)?.round() as i32;
    let width = b.get("width").and_then(Value::as_f64)?.round();
    let height = b.get("height").and_then(Value::as_f64)?.round();
    if width < 320.0 || height < 240.0 || width > 7680.0 || height > 4320.0 {
        return None;
    }
    Some(SavedWindowBounds {
        x: left,
        y: top,
        width: width as u32,
        height: height as u32,
    })
}

fn is_navigable_history_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "about:blank" || lower == "about:srcdoc" {
        return false;
    }
    if lower.starts_with("chrome://")
        || lower.starts_with("devtools://")
        || lower.starts_with("edge://")
    {
        return false;
    }
    true
}

fn build_expected_navigation_history(
    before: &TabNavigationHistory,
    target_entry_id: i64,
) -> TabNavigationHistory {
    // Drop any non-navigable placeholder (such as a previous about:blank current entry)
    // once the user moves onto a real page.
    let entries: Vec<TabNavigationEntry> = before
        .entries
        .iter()
        .filter(|e| e.id == target_entry_id || is_navigable_history_url(&e.url))
        .cloned()
        .collect();
    let current_index = entries
        .iter()
        .position(|e| e.id == target_entry_id)
        .unwrap_or(0);
    let can_go_back = current_index > 0;
    let can_go_forward = !entries.is_empty() && current_index + 1 < entries.len();
    TabNavigationHistory {
        current_index,
        can_go_back,
        can_go_forward,
        entries,
    }
}

fn parse_cdp_navigation_history(hist: &Value) -> TabNavigationHistory {
    let raw_entries: Vec<TabNavigationEntry> = hist
        .get("entries")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let id = e.get("id").and_then(Value::as_i64)?;
                    let url = e.get("url").and_then(Value::as_str).unwrap_or("").to_string();
                    let title = e.get("title").and_then(Value::as_str).unwrap_or("").to_string();
                    Some(TabNavigationEntry { id, url, title })
                })
                .collect()
        })
        .unwrap_or_default();

    if raw_entries.is_empty() {
        return TabNavigationHistory {
            current_index: 0,
            can_go_back: false,
            can_go_forward: false,
            entries: Vec::new(),
        };
    }

    let raw_index = hist
        .get("currentIndex")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .clamp(0, (raw_entries.len() - 1) as i64) as usize;

    let has_any_navigable = raw_entries.iter().any(|e| is_navigable_history_url(&e.url));
    if !has_any_navigable {
        return TabNavigationHistory {
            current_index: 0,
            can_go_back: false,
            can_go_forward: false,
            entries: Vec::new(),
        };
    }

    // Filter out synthetic blank/internal entries (such as the initial about:blank
    // entry created on launch or "+ New Tab") so Back never navigates to about:blank.
    // If the tab is currently parked on a non-navigable entry while real entries exist
    // ahead/behind it, retain only the current position as a temporary anchor.
    let mut entries = Vec::with_capacity(raw_entries.len());
    let mut current_index = 0usize;
    for (idx, entry) in raw_entries.into_iter().enumerate() {
        let is_current = idx == raw_index;
        if is_navigable_history_url(&entry.url) || is_current {
            if is_current {
                current_index = entries.len();
            }
            entries.push(entry);
        }
    }

    let can_go_back = current_index > 0;
    let can_go_forward = !entries.is_empty() && current_index + 1 < entries.len();
    TabNavigationHistory {
        current_index,
        can_go_back,
        can_go_forward,
        entries,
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
    on_browser_event: Option<BrowserEventCallback>,
    history_db: Option<CabinetDb>,
) -> CoreResult<(Child, Option<Arc<CdpPipeHandle>>)> {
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
            let cdp_read = unsafe { File::from_raw_fd(from_chrome[0]) };
            let handle = CdpPipeHandle::new(cdp_write, cdp_read, on_browser_event, history_db);
            Ok((child, Some(handle)))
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
    _on_browser_event: Option<BrowserEventCallback>,
    _history_db: Option<CabinetDb>,
) -> CoreResult<(Child, Option<Arc<CdpPipeHandle>>)> {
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

        let positioned = build_chromium_host_args_with_position(
            Path::new("/tmp/cabinet-profile"),
            Some("http://127.0.0.1:4000"),
            1320,
            840,
            Some((-120, 64)),
            None,
        );
        assert!(positioned.iter().any(|a| a == "--window-size=1320,840"));
        assert!(positioned.iter().any(|a| a == "--window-position=-120,64"));
    }

    #[test]
    fn persists_and_loads_window_bounds_preserving_existing_state() {
        let dir = std::env::temp_dir().join(format!("cabinet-bounds-test-{}", Uuid::new_v4()));
        let state_path = browser_state_path(&dir.join("Profile"));
        assert_eq!(state_path, dir.join("state.json"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&state_path, r#"{"tabs":["https://example.com"]}"#).unwrap();

        let saved = SavedWindowBounds {
            x: 185,
            y: 92,
            width: 1380,
            height: 860,
        };
        save_window_bounds(&state_path, saved).unwrap();
        assert_eq!(load_saved_window_bounds(&state_path), Some(saved));

        let raw: Value =
            serde_json::from_str(&std::fs::read_to_string(&state_path).unwrap()).unwrap();
        assert_eq!(raw["tabs"][0], "https://example.com");
        assert_eq!(raw["bounds"]["x"], 185);
        assert_eq!(raw["bounds"]["y"], 92);
        assert_eq!(raw["bounds"]["width"], 1380);
        assert_eq!(raw["bounds"]["height"], 860);

        // Fullscreen / minimized responses are ignored.
        assert!(parse_normal_window_bounds(&json!({
            "bounds": { "left": 0, "top": 0, "width": 1728, "height": 1117, "windowState": "fullscreen" }
        }))
        .is_none());
        assert_eq!(
            parse_normal_window_bounds(&json!({
                "bounds": { "left": 185, "top": 92, "width": 1380, "height": 860, "windowState": "normal" }
            })),
            Some(saved)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn filters_about_blank_from_cdp_navigation_history() {
        // Fresh tab with only about:blank -> empty history, cannot go back/forward.
        let blank_only = parse_cdp_navigation_history(&json!({
            "currentIndex": 0,
            "entries": [{ "id": 1, "url": "about:blank", "title": "" }]
        }));
        assert!(blank_only.entries.is_empty());
        assert!(!blank_only.can_go_back);
        assert!(!blank_only.can_go_forward);

        // First real page after launch/new-tab about:blank -> can_go_back must be false!
        let first_page = parse_cdp_navigation_history(&json!({
            "currentIndex": 1,
            "entries": [
                { "id": 1, "url": "about:blank", "title": "" },
                { "id": 2, "url": "https://example.com/", "title": "Example" }
            ]
        }));
        assert_eq!(first_page.entries.len(), 1);
        assert_eq!(first_page.current_index, 0);
        assert!(!first_page.can_go_back);
        assert!(!first_page.can_go_forward);
        assert_eq!(first_page.entries[0].url, "https://example.com/");

        // Two real pages after about:blank -> can go back to first real page, never to about:blank.
        let second_page = parse_cdp_navigation_history(&json!({
            "currentIndex": 2,
            "entries": [
                { "id": 1, "url": "about:blank", "title": "" },
                { "id": 2, "url": "https://a.example/", "title": "A" },
                { "id": 3, "url": "https://b.example/", "title": "B" }
            ]
        }));
        assert_eq!(second_page.entries.len(), 2);
        assert_eq!(second_page.current_index, 1);
        assert!(second_page.can_go_back);
        assert!(!second_page.can_go_forward);

        let after_back = build_expected_navigation_history(&second_page, 2);
        assert_eq!(after_back.current_index, 0);
        assert!(!after_back.can_go_back);
        assert!(after_back.can_go_forward);
        assert_eq!(after_back.entries[0].url, "https://a.example/");
    }
}
