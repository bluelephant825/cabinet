use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::cdp::{CdpEventMessage, CdpPipeParser, encode_cdp_message};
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

fn percent_decode_query_component(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn validate_chrome_distiller_url(rest: &str) -> Result<(), &'static str> {
    let (authority, remainder) = match rest.find(['/', '?', '#']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => return Err("missing-distiller-url"),
    };
    if authority.is_empty()
        || !authority
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-' || b == b'_')
    {
        return Err("invalid-distiller-host");
    }
    let query = remainder
        .split_once('?')
        .map(|(_, q)| q.split('#').next().unwrap_or(""))
        .unwrap_or("");
    let encoded_inner = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("url="))
        .filter(|s| !s.is_empty())
        .ok_or("missing-distiller-url")?;
    let inner = percent_decode_query_component(encoded_inner).ok_or("invalid-distiller-url")?;
    let inner_trimmed = inner.trim();
    let inner_rest = inner_trimmed
        .strip_prefix("https://")
        .or_else(|| inner_trimmed.strip_prefix("http://"))
        .ok_or("disallowed-distiller-target")?;
    let inner_authority = inner_rest.split(['/', '?', '#']).next().unwrap_or("");
    if inner_authority.is_empty() {
        return Err("missing-host");
    }
    if inner_authority.contains('@') {
        return Err("credentials-not-allowed");
    }
    Ok(())
}

/// Tab URL allowlist enforced by Cabinet's browser daemon (`docs/BROWSER.md`):
/// only `http:`, `https:`, `chrome-extension:`, validated `chrome-distiller:`
/// (Chromium's built-in Reader View), and `about:blank` are permitted;
/// `javascript:`, `file:`, `data:`, and embedded credentials are rejected.
pub fn validate_tab_url(raw_url: &str) -> Result<(), &'static str> {
    let trimmed = raw_url.trim();
    if trimmed == "about:blank" {
        return Ok(());
    }
    if let Some(rest) = trimmed.strip_prefix("chrome-distiller://") {
        return validate_chrome_distiller_url(rest);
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
        "--enable-dom-distiller".into(),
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
        .filter(|s| {
            !s.is_empty()
                && !s.starts_with("chrome-distiller://")
                && validate_tab_url(s).is_ok()
        })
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_owned: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_control: Option<crate::automation::AgentTabControlInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabsResponse {
    pub tabs: Vec<BrowserTab>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabResponse {
    pub tab: BrowserTab,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OpenTabRequest {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NavigateTabRequest {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserOkResponse {
    pub ok: bool,
}

fn strip_ephemeral_tab_fields(item: Value) -> Value {
    match item {
        Value::Object(mut map) => {
            map.remove("tabId");
            map.remove("targetId");
            Value::Object(map)
        }
        other => other,
    }
}

fn is_non_durable_workspace_item(item: &Value) -> bool {
    let Some(map) = item.as_object() else {
        return true;
    };
    if map.get("private").and_then(Value::as_bool) == Some(true)
        || map.get("incognito").and_then(Value::as_bool) == Some(true)
        || map.get("agentOwned").and_then(Value::as_bool) == Some(true)
    {
        return true;
    }
    let url = map.get("url").and_then(Value::as_str).unwrap_or("").trim();
    let lower = url.to_ascii_lowercase();
    !(lower.starts_with("http://") || lower.starts_with("https://"))
}

/// Parse raw `browser-workspace.json` bytes, distinguishing valid JSON objects
/// from corrupted/malformed JSON so callers never overwrite broken state silently.
pub fn parse_durable_browser_workspace_bytes(bytes: &[u8]) -> Result<Value, String> {
    let parsed: Value = serde_json::from_slice(bytes)
        .map_err(|e| format!("Workspace JSON parse error: {e}"))?;
    if !parsed.is_object() {
        return Err("Workspace JSON root must be an object".into());
    }
    Ok(parsed)
}

/// Normalize a durable per-room `browser-workspace.json` document while stripping
/// ephemeral CDP `tabId` / `targetId` fields, excluding private/agent-owned tabs,
/// preserving legitimate duplicate URLs and item order, and preserving additive
/// unknown fields at every object level.
pub fn sanitize_durable_browser_workspace(raw: Option<&Value>) -> Value {
    let obj = raw.and_then(Value::as_object);
    let favorites: Vec<Value> = obj
        .and_then(|o| o.get("favorites"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|item| item.is_object())
                .cloned()
                .map(strip_ephemeral_tab_fields)
                .collect()
        })
        .unwrap_or_default();
    let folders: Vec<Value> = obj
        .and_then(|o| o.get("folders"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|folder| folder.is_object())
                .cloned()
                .map(|folder| match folder {
                    Value::Object(mut f) => {
                        let items = f
                            .get("items")
                            .and_then(Value::as_array)
                            .map(|items| {
                                items
                                    .iter()
                                    .filter(|item| !is_non_durable_workspace_item(item))
                                    .cloned()
                                    .map(strip_ephemeral_tab_fields)
                                    .collect()
                            })
                            .unwrap_or_else(Vec::new);
                        f.insert("items".to_string(), Value::Array(items));
                        Value::Object(f)
                    }
                    other => other,
                })
                .collect()
        })
        .unwrap_or_default();
    let open_tabs: Vec<Value> = obj
        .and_then(|o| o.get("openTabs"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|item| !is_non_durable_workspace_item(item))
                .cloned()
                .map(strip_ephemeral_tab_fields)
                .collect()
        })
        .unwrap_or_default();
    let last_active_url = obj
        .and_then(|o| o.get("lastActiveUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|u| {
            let lower = u.to_ascii_lowercase();
            lower.starts_with("http://") || lower.starts_with("https://")
        })
        .map(str::to_string);
    let generation = obj
        .and_then(|o| o.get("generation"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let mut out = serde_json::Map::new();
    if let Some(o) = obj {
        for (k, v) in o {
            if !matches!(
                k.as_str(),
                "version"
                    | "favorites"
                    | "folders"
                    | "openTabs"
                    | "lastActiveUrl"
                    | "generation"
                    | "room"
                    | "expectedGeneration"
                    | "corrupted"
                    | "recoveryAvailable"
                    | "error"
            ) {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    out.insert("version".to_string(), json!(1));
    out.insert("generation".to_string(), json!(generation));
    out.insert("favorites".to_string(), Value::Array(favorites));
    out.insert("folders".to_string(), Value::Array(folders));
    out.insert("openTabs".to_string(), Value::Array(open_tabs));
    out.insert(
        "lastActiveUrl".to_string(),
        last_active_url.map(Value::String).unwrap_or(Value::Null),
    );
    Value::Object(out)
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
    created_order: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TabVisibilityProbe {
    Known { visible: bool, focused: bool },
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TabProbeResult {
    target_id: String,
    created_order: u64,
    probe: TabVisibilityProbe,
}

/// Choose the active Chromium page target from live visibility/focus probes.
///
/// Priority:
/// 1. Visible + focused tab (keeps `current_active` if it is in this set;
///    otherwise picks the newest focused visible tab).
/// 2. Visible tab (keeps `current_active` if still visible, e.g. when focus is
///    in the Cabinet shell toolbar/sidebar; otherwise switches to the newest
///    visible tab).
/// 3. If `current_active` is explicitly hidden (or absent) and no tab reported
///    visible, prefer a newer `Unavailable` tab (e.g. a brand-new foreground
///    link tab mid-navigation or rendering a PDF) so it becomes active right
///    away without jumping to older crashed/suspended background tabs when the
///    window is minimized.
/// 4. Fallback: keep `current_active` if still live, else newest live tab.
fn select_active_target_from_probes(
    current_active: Option<&str>,
    probes: &[TabProbeResult],
) -> Option<String> {
    if probes.is_empty() {
        return None;
    }

    let focused_visible: Vec<&TabProbeResult> = probes
        .iter()
        .filter(|p| {
            matches!(
                p.probe,
                TabVisibilityProbe::Known {
                    visible: true,
                    focused: true
                }
            )
        })
        .collect();
    if !focused_visible.is_empty() {
        if let Some(cur) = current_active {
            if focused_visible.iter().any(|p| p.target_id == cur) {
                return Some(cur.to_string());
            }
        }
        return focused_visible
            .into_iter()
            .max_by_key(|p| p.created_order)
            .map(|p| p.target_id.clone());
    }

    let visible: Vec<&TabProbeResult> = probes
        .iter()
        .filter(|p| matches!(p.probe, TabVisibilityProbe::Known { visible: true, .. }))
        .collect();
    if !visible.is_empty() {
        if let Some(cur) = current_active {
            if visible.iter().any(|p| p.target_id == cur) {
                return Some(cur.to_string());
            }
        }
        return visible
            .into_iter()
            .max_by_key(|p| p.created_order)
            .map(|p| p.target_id.clone());
    }

    let current_probe = current_active.and_then(|cur| probes.iter().find(|p| p.target_id == cur));
    let current_known_hidden = matches!(
        current_probe.map(|p| p.probe),
        None | Some(TabVisibilityProbe::Known { visible: false, .. })
    );
    if current_known_hidden {
        let min_order = current_probe.map(|p| p.created_order);
        let newer_unavailable = probes
            .iter()
            .filter(|p| {
                matches!(p.probe, TabVisibilityProbe::Unavailable)
                    && current_active != Some(p.target_id.as_str())
                    && min_order.map(|o| p.created_order > o).unwrap_or(true)
            })
            .max_by_key(|p| p.created_order);
        if let Some(chosen) = newer_unavailable {
            return Some(chosen.target_id.clone());
        }
    }

    if let Some(cur) = current_active {
        if probes.iter().any(|p| p.target_id == cur) {
            return Some(cur.to_string());
        }
    }

    probes
        .iter()
        .max_by_key(|p| p.created_order)
        .map(|p| p.target_id.clone())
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

pub(crate) struct ExtensionOnboardingGuard {
    pub until: Instant,
    pub pre_existing_page_ids: HashSet<String>,
    pub loaded_runtime_ids: HashSet<String>,
    pub publisher_hosts: HashSet<String>,
    pub protected_origin: Option<String>,
}

fn is_suppressed_onboarding_target(
    st: &CdpSessionState,
    tid: &str,
    url: &str,
    title: &str,
) -> bool {
    let Some(ref guard) = st.onboarding_guard else {
        return false;
    };
    if Instant::now() >= guard.until {
        return false;
    }
    if guard.pre_existing_page_ids.contains(tid) {
        return false;
    }
    crate::extensions::matches_extension_onboarding_target(
        url,
        title,
        &guard.loaded_runtime_ids,
        &guard.publisher_hosts,
        guard.protected_origin.as_deref(),
    )
}

struct CdpSessionState {
    targets: HashMap<String, TrackedTarget>,
    sessions: HashMap<String, String>, // targetId -> sessionId
    active_target_id: Option<String>,
    next_target_order: u64,
    reader_style_script: Option<String>,
    reader_script_ids: HashMap<String, String>, // sessionId -> addScriptToEvaluateOnNewDocument id
    onboarding_guard: Option<ExtensionOnboardingGuard>,
}

impl CdpSessionState {
    fn next_order(&mut self) -> u64 {
        self.next_target_order += 1;
        self.next_target_order
    }
}

type BrowserEventCallback = Arc<dyn Fn(&str) + Send + Sync>;
pub type IsolatedCdpEventHandler = Arc<dyn Fn(CdpEventMessage) + Send + Sync>;

pub trait BridgeCdpTransport: Send + Sync {
    fn send_command<'a>(
        &'a self,
        method: &'a str,
        params: Option<Value>,
        session_id: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = CoreResult<Value>> + Send + 'a>>;

    fn claim_isolated_session(
        &self,
        session_id: String,
        handler: IsolatedCdpEventHandler,
    ) -> CoreResult<()>;

    fn release_isolated_session(&self, session_id: &str);
}

impl BridgeCdpTransport for CdpPipeHandle {
    fn send_command<'a>(
        &'a self,
        method: &'a str,
        params: Option<Value>,
        session_id: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = CoreResult<Value>> + Send + 'a>> {
        Box::pin(self.send_cdp(method, params, session_id))
    }

    fn claim_isolated_session(
        &self,
        session_id: String,
        handler: IsolatedCdpEventHandler,
    ) -> CoreResult<()> {
        CdpPipeHandle::claim_isolated_session(self, session_id, handler)
    }

    fn release_isolated_session(&self, session_id: &str) {
        CdpPipeHandle::release_isolated_session(self, session_id);
    }
}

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
pub struct CdpPipeHandle {
    next_id: Arc<AtomicU64>,
    writer: Arc<Mutex<File>>,
    pending: Arc<Mutex<HashMap<u64, PendingReply>>>,
    state: Arc<Mutex<CdpSessionState>>,
    isolated_sessions: Arc<Mutex<HashMap<String, IsolatedCdpEventHandler>>>,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

impl CdpPipeHandle {
    #[cfg(test)]
    pub(crate) fn new_for_test(writer: File, reader: File) -> Arc<Self> {
        Self::new(writer, reader, None, None, None)
    }

    fn new(
        writer: File,
        mut reader: File,
        on_browser_event: Option<BrowserEventCallback>,
        history_db: Option<CabinetDb>,
        initial_reader_style_script: Option<String>,
    ) -> Arc<Self> {
        let pending: Arc<Mutex<HashMap<u64, PendingReply>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let state = Arc::new(Mutex::new(CdpSessionState {
            targets: HashMap::new(),
            sessions: HashMap::new(),
            active_target_id: None,
            next_target_order: 0,
            reader_style_script: initial_reader_style_script,
            reader_script_ids: HashMap::new(),
            onboarding_guard: None,
        }));
        let isolated_sessions: Arc<Mutex<HashMap<String, IsolatedCdpEventHandler>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer = Arc::new(Mutex::new(writer));
        let next_id = Arc::new(AtomicU64::new(1));

        let pending_bg = Arc::clone(&pending);
        let state_bg = Arc::clone(&state);
        let isolated_bg = Arc::clone(&isolated_sessions);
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
                            if let Some(sid) = session_id {
                                let handler = isolated_bg.lock().unwrap().get(sid).cloned();
                                if let Some(cb) = handler {
                                    cb(CdpEventMessage {
                                        method: method.to_string(),
                                        params: params.cloned(),
                                        session_id: Some(sid.to_string()),
                                    });
                                    continue;
                                }
                            }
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
                                            let (prev_url, suppressed) = {
                                                let mut st = state_bg.lock().unwrap();
                                                let prev = st.targets.get(tid).cloned();
                                                let prev_url = prev.as_ref().map(|t| t.url.clone());
                                                let created_order = prev
                                                    .as_ref()
                                                    .map(|t| t.created_order)
                                                    .unwrap_or_else(|| st.next_order());
                                                let merged_title = if !title.is_empty() {
                                                    title.clone()
                                                } else if prev_url.as_deref() == Some(url.as_str()) {
                                                    prev.map(|t| t.title).unwrap_or_default()
                                                } else {
                                                    String::new()
                                                };
                                                let suppressed = is_suppressed_onboarding_target(
                                                    &st,
                                                    tid,
                                                    &url,
                                                    &merged_title,
                                                );
                                                st.targets.insert(
                                                    tid.to_string(),
                                                    TrackedTarget {
                                                        target_id: tid.to_string(),
                                                        target_type: ttype.to_string(),
                                                        url: url.clone(),
                                                        title: merged_title,
                                                        created_order,
                                                    },
                                                );
                                                if !suppressed
                                                    && st.active_target_id.is_none()
                                                    && !is_internal_target_type_and_url(ttype, &url)
                                                {
                                                    st.active_target_id = Some(tid.to_string());
                                                }
                                                (prev_url, suppressed)
                                            };
                                            if !suppressed {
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
                                                let reader_script = {
                                                    let st = state_bg.lock().unwrap();
                                                    st.reader_style_script.clone()
                                                };
                                                if let Some(script) = reader_script {
                                                    let r_add_id = next_id_bg.fetch_add(1, Ordering::Relaxed);
                                                    let r_add_msg = json!({
                                                        "id": r_add_id,
                                                        "method": "Page.addScriptToEvaluateOnNewDocument",
                                                        "params": { "source": script },
                                                        "sessionId": sid,
                                                    });
                                                    batch.extend_from_slice(&encode_cdp_message(&r_add_msg));
                                                    if target_url.starts_with("chrome-distiller://") {
                                                        let r_eval_id = next_id_bg.fetch_add(1, Ordering::Relaxed);
                                                        let r_eval_msg = json!({
                                                            "id": r_eval_id,
                                                            "method": "Runtime.evaluate",
                                                            "params": { "expression": script },
                                                            "sessionId": sid,
                                                        });
                                                        batch.extend_from_slice(&encode_cdp_message(&r_eval_msg));
                                                    }
                                                }
                                            }
                                            if let Ok(mut w) = writer_bg.lock() {
                                                let _ = w.write_all(&batch);
                                                let _ = w.flush();
                                            }
                                            if !is_internal_target_type_and_url(ttype, target_url) {
                                                emit_tab = true;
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
                                        st.reader_script_ids.remove(sid);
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
                                                if url.starts_with("chrome-distiller://") {
                                                    let reader_script = {
                                                        let st = state_bg.lock().unwrap();
                                                        st.reader_style_script.clone()
                                                    };
                                                    if let Some(script) = reader_script {
                                                        let r_eval_id = next_id_bg.fetch_add(1, Ordering::Relaxed);
                                                        let r_eval_msg = json!({
                                                            "id": r_eval_id,
                                                            "method": "Runtime.evaluate",
                                                            "params": { "expression": script },
                                                            "sessionId": sid,
                                                        });
                                                        let bytes = encode_cdp_message(&r_eval_msg);
                                                        if let Ok(mut w) = writer_bg.lock() {
                                                            let _ = w.write_all(&bytes);
                                                            let _ = w.flush();
                                                        }
                                                    }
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
                                        let (is_web_tab, is_distiller, reader_script) = {
                                            let st = state_bg.lock().unwrap();
                                            let target = st
                                                .sessions
                                                .iter()
                                                .find(|(_, v)| v.as_str() == sid)
                                                .and_then(|(tid, _)| st.targets.get(tid));
                                            let is_web = target
                                                .map(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                                                .unwrap_or(false);
                                            let is_dist = target
                                                .map(|t| t.url.starts_with("chrome-distiller://"))
                                                .unwrap_or(false);
                                            (is_web, is_dist, st.reader_style_script.clone())
                                        };
                                        if is_distiller {
                                            if let Some(script) = reader_script {
                                                let r_eval_id = next_id_bg.fetch_add(1, Ordering::Relaxed);
                                                let r_eval_msg = json!({
                                                    "id": r_eval_id,
                                                    "method": "Runtime.evaluate",
                                                    "params": { "expression": script },
                                                    "sessionId": sid,
                                                });
                                                let bytes = encode_cdp_message(&r_eval_msg);
                                                if let Ok(mut w) = writer_bg.lock() {
                                                    let _ = w.write_all(&bytes);
                                                    let _ = w.flush();
                                                }
                                            }
                                        }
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
            isolated_sessions,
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

    pub fn claim_isolated_session(
        &self,
        session_id: String,
        handler: IsolatedCdpEventHandler,
    ) -> CoreResult<()> {
        let mut map = self.isolated_sessions.lock().unwrap();
        if map.contains_key(&session_id) {
            return Err(CoreError::InvalidPath("CDP session is already owned".into()));
        }
        map.insert(session_id, handler);
        Ok(())
    }

    pub fn release_isolated_session(&self, session_id: &str) {
        self.isolated_sessions.lock().unwrap().remove(session_id);
    }

    pub async fn send_cdp(
        &self,
        method: &str,
        params: Option<Value>,
        session_id: Option<&str>,
    ) -> CoreResult<Value> {
        self.send(method, params, session_id).await
    }

    pub(crate) async fn send(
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

    pub(crate) fn send_blocking(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> CoreResult<Value> {
        self.send_blocking_session(method, params, None, timeout)
    }

    pub(crate) fn send_blocking_session(
        &self,
        method: &str,
        params: Option<Value>,
        session_id: Option<&str>,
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
        if let Some(sid) = session_id {
            msg["sessionId"] = Value::String(sid.to_string());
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

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }

    pub(crate) fn active_target_id_snapshot(&self) -> Option<String> {
        self.state.lock().unwrap().active_target_id.clone()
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
        let (is_web_tab, is_distiller, reader_script) = {
            let st = self.state.lock().unwrap();
            let target = st.targets.get(target_id);
            let is_web = target
                .map(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                .unwrap_or(true);
            let is_dist = target
                .map(|t| t.url.starts_with("chrome-distiller://"))
                .unwrap_or(false);
            (is_web, is_dist, st.reader_style_script.clone())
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
            if let Some(script) = reader_script {
                if let Ok(res) = self
                    .send(
                        "Page.addScriptToEvaluateOnNewDocument",
                        Some(json!({ "source": script })),
                        Some(&sid),
                    )
                    .await
                {
                    if let Some(ident) = res.get("identifier").and_then(Value::as_str) {
                        self.state
                            .lock()
                            .unwrap()
                            .reader_script_ids
                            .insert(sid.clone(), ident.to_string());
                    }
                }
                if is_distiller {
                    let _ = self
                        .send(
                            "Runtime.evaluate",
                            Some(json!({ "expression": script })),
                            Some(&sid),
                        )
                        .await;
                }
            }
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
                let created_order = st
                    .targets
                    .get(tid)
                    .map(|t| t.created_order)
                    .unwrap_or_else(|| st.next_order());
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
                        created_order,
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

    async fn probe_tab_visibility(&self, target_id: &str) -> TabVisibilityProbe {
        let probe_fut = async {
            let sid = self.session_for(target_id).await.ok()?;
            let res = self
                .send(
                    "Runtime.evaluate",
                    Some(json!({
                        "expression": "({ v: document.visibilityState === 'visible', f: document.hasFocus() })",
                        "returnByValue": true,
                    })),
                    Some(&sid),
                )
                .await
                .ok()?;
            let val = res.pointer("/result/value")?;
            let visible = val.get("v").and_then(Value::as_bool)?;
            let focused = val.get("f").and_then(Value::as_bool).unwrap_or(false);
            Some(TabVisibilityProbe::Known { visible, focused })
        };
        match tokio::time::timeout(Duration::from_millis(300), probe_fut).await {
            Ok(Some(probe)) => probe,
            _ => TabVisibilityProbe::Unavailable,
        }
    }

    /// Reconcile `active_target_id` with Chromium's live foreground tab.
    ///
    /// Clicking a `<a target="_blank">` link, calling `window.open()`, or
    /// switching tabs in Chromium's tab strip changes the active tab without a
    /// dedicated CDP target-activation event. Probing `document.visibilityState`
    /// and `document.hasFocus()` keeps `active_target_id` accurate while
    /// preserving focus when the user is interacting with the Cabinet shell.
    async fn sync_active_target(self: &Arc<Self>) {
        let (candidates, current_active): (Vec<(String, u64)>, Option<String>) = {
            let st = self.state.lock().unwrap();
            let mut cands: Vec<(String, u64)> = st
                .targets
                .values()
                .filter(|t| !is_internal_target_type_and_url(&t.target_type, &t.url))
                .map(|t| (t.target_id.clone(), t.created_order))
                .collect();
            cands.sort_by_key(|(_, order)| *order);
            let cur = st
                .active_target_id
                .as_ref()
                .filter(|id| cands.iter().any(|(cid, _)| cid == *id))
                .cloned();
            (cands, cur)
        };

        if candidates.is_empty() {
            self.state.lock().unwrap().active_target_id = None;
            return;
        }

        let needs_activation = current_active.is_none();
        let chosen = if candidates.len() == 1 {
            Some(candidates[0].0.clone())
        } else {
            let mut probes: Vec<TabProbeResult> = Vec::with_capacity(candidates.len());
            let mut probed_cur = false;

            if let Some(ref cur_id) = current_active {
                let cur_order = candidates
                    .iter()
                    .find(|(id, _)| id == cur_id)
                    .map(|(_, o)| *o)
                    .unwrap_or(0);
                let cur_probe = self.probe_tab_visibility(cur_id).await;
                if matches!(
                    cur_probe,
                    TabVisibilityProbe::Known {
                        visible: true,
                        focused: true
                    }
                ) {
                    // Fast path: the tracked active tab is both visible and focused.
                    return;
                }
                probes.push(TabProbeResult {
                    target_id: cur_id.clone(),
                    created_order: cur_order,
                    probe: cur_probe,
                });
                probed_cur = true;
            }

            let mut join_set = tokio::task::JoinSet::new();
            for (tid, order) in candidates {
                if probed_cur && current_active.as_deref() == Some(tid.as_str()) {
                    continue;
                }
                let handle = Arc::clone(self);
                join_set.spawn(async move {
                    let probe = handle.probe_tab_visibility(&tid).await;
                    TabProbeResult {
                        target_id: tid,
                        created_order: order,
                        probe,
                    }
                });
            }
            while let Some(res) = join_set.join_next().await {
                if let Ok(item) = res {
                    probes.push(item);
                }
            }

            select_active_target_from_probes(current_active.as_deref(), &probes)
        };

        if let Some(id) = chosen {
            if needs_activation {
                let _ = self
                    .send("Target.activateTarget", Some(json!({ "targetId": id })), None)
                    .await;
                if let Ok(sid) = self.session_for(&id).await {
                    let _ = self
                        .send("Page.bringToFront", Some(json!({})), Some(&sid))
                        .await;
                }
            }
            self.state.lock().unwrap().active_target_id = Some(id);
        }
    }

    pub(crate) fn arm_extension_onboarding_guard(
        &self,
        pre_existing: &HashSet<String>,
        runtime_ids: &HashSet<String>,
        publisher_hosts: &HashSet<String>,
        protected_origin: Option<&str>,
        ttl: Duration,
    ) {
        let mut st = self.state.lock().unwrap();
        let next_until = Instant::now() + ttl;
        if let Some(ref mut guard) = st.onboarding_guard {
            if Instant::now() < guard.until {
                if next_until > guard.until {
                    guard.until = next_until;
                }
                guard.pre_existing_page_ids.extend(pre_existing.iter().cloned());
                guard.loaded_runtime_ids.extend(runtime_ids.iter().cloned());
                guard.publisher_hosts.extend(publisher_hosts.iter().cloned());
                if guard.protected_origin.is_none() {
                    guard.protected_origin = protected_origin.map(str::to_string);
                }
                return;
            }
        }
        st.onboarding_guard = Some(ExtensionOnboardingGuard {
            until: next_until,
            pre_existing_page_ids: pre_existing.clone(),
            loaded_runtime_ids: runtime_ids.clone(),
            publisher_hosts: publisher_hosts.clone(),
            protected_origin: protected_origin.map(str::to_string),
        });
    }

    fn snapshot_tabs(&self) -> Vec<BrowserTab> {
        let st = self.state.lock().unwrap();
        let active_id = st.active_target_id.as_deref();
        let mut live: Vec<&TrackedTarget> = st
            .targets
            .values()
            .filter(|t| {
                !is_internal_target_type_and_url(&t.target_type, &t.url)
                    && !is_suppressed_onboarding_target(&st, &t.target_id, &t.url, &t.title)
            })
            .collect();
        live.sort_by_key(|t| t.created_order);
        live.into_iter()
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
                agent_owned: None,
                agent_control: None,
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
    extensions: Option<crate::extensions::ExtensionManager>,
    reader_style_script: Option<String>,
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
                extensions: None,
                reader_style_script: None,
            })),
        }
    }

    pub fn set_event_callback(&self, cb: BrowserEventCallback) {
        self.inner.lock().unwrap().on_browser_event = Some(cb);
    }

    pub fn set_history_db(&self, db: CabinetDb) {
        self.inner.lock().unwrap().history_db = Some(db);
    }

    pub fn set_extensions(&self, extensions: crate::extensions::ExtensionManager) {
        self.inner.lock().unwrap().extensions = Some(extensions);
    }

    pub fn cdp_handle_if_running(&self) -> Option<Arc<CdpPipeHandle>> {
        self.inner
            .lock()
            .unwrap()
            .cdp
            .clone()
            .filter(|h| !h.is_closed())
    }

    pub fn default_ui_origin(&self) -> Option<String> {
        let raw = self.inner.lock().unwrap().default_ui_url.clone()?;
        origin_from_url(&raw)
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
        cdp.sync_active_target().await;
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
                agent_owned: None,
                agent_control: None,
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
            let created_order = st
                .targets
                .get(&tid)
                .map(|t| t.created_order)
                .unwrap_or_else(|| st.next_order());
            st.targets.insert(
                tid.clone(),
                TrackedTarget {
                    target_id: tid.clone(),
                    target_type: "page".into(),
                    url: url.to_string(),
                    title: String::new(),
                    created_order,
                },
            );
        }
        Ok(BrowserTab {
            id: tid.clone(),
            target_id: tid,
            url: url.to_string(),
            title: String::new(),
            active: true,
            agent_owned: None,
            agent_control: None,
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
                agent_owned: None,
                agent_control: None,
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
        cdp.sync_active_target().await;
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
            agent_owned: None,
            agent_control: None,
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

    pub async fn set_reader_style(&self, config: ReaderStyleConfig) -> CoreResult<usize> {
        let script = build_reader_distiller_inject_script(&config);
        let cdp = {
            let mut guard = self.inner.lock().unwrap();
            guard.reader_style_script = Some(script.clone());
            guard.cdp.clone()
        };
        let Some(cdp) = cdp else {
            return Ok(0);
        };
        if cdp.is_closed() {
            return Ok(0);
        }
        let _ = cdp.refresh_targets().await;
        let (existing_sessions, distiller_targets) = {
            let mut st = cdp.state.lock().unwrap();
            st.reader_style_script = Some(script.clone());
            let sessions: Vec<(String, Option<String>)> = st
                .sessions
                .values()
                .map(|sid| (sid.clone(), st.reader_script_ids.get(sid).cloned()))
                .collect();
            let distiller: Vec<String> = st
                .targets
                .values()
                .filter(|t| t.url.starts_with("chrome-distiller://"))
                .map(|t| t.target_id.clone())
                .collect();
            (sessions, distiller)
        };

        for (sid, prev_ident) in existing_sessions {
            if let Some(ident) = prev_ident {
                let _ = cdp
                    .send(
                        "Page.removeScriptToEvaluateOnNewDocument",
                        Some(json!({ "identifier": ident })),
                        Some(&sid),
                    )
                    .await;
            }
            if let Ok(res) = cdp
                .send(
                    "Page.addScriptToEvaluateOnNewDocument",
                    Some(json!({ "source": script })),
                    Some(&sid),
                )
                .await
            {
                if let Some(ident) = res.get("identifier").and_then(Value::as_str) {
                    cdp.state
                        .lock()
                        .unwrap()
                        .reader_script_ids
                        .insert(sid, ident.to_string());
                }
            }
        }

        let mut applied = 0usize;
        for tid in distiller_targets {
            if let Ok(sid) = cdp.session_for(&tid).await {
                if cdp
                    .send(
                        "Runtime.evaluate",
                        Some(json!({ "expression": script })),
                        Some(&sid),
                    )
                    .await
                    .is_ok()
                {
                    applied += 1;
                }
            }
        }
        Ok(applied)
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

        let expected_origin = ui_url.and_then(origin_from_url);
        let on_event = guard.on_browser_event.clone();
        let on_event_ext = guard.on_browser_event.clone();
        let extensions = guard.extensions.clone();
        let history_db = guard.history_db.clone();
        let reader_style_script = guard.reader_style_script.clone();
        let (child, cdp_handle) = spawn_chromium_with_cdp_pipes(
            &bin,
            &args,
            stdout_cfg,
            stderr_cfg,
            on_event,
            history_db,
            reader_style_script,
        )?;
        let pid = child.id();
        guard.child = Some(child);
        if let Some(ref cdp) = cdp_handle {
            spawn_window_bounds_tracker(Arc::clone(cdp), state_path, saved_bounds);
            let cdp_startup = Arc::clone(cdp);
            std::thread::spawn(move || {
                run_post_launch_startup_blocking(
                    &cdp_startup,
                    expected_origin.as_deref(),
                    extensions.as_ref(),
                    on_event_ext.as_ref(),
                );
            });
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

fn origin_from_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if scheme.is_empty() || authority.is_empty() {
        return None;
    }
    Some(format!("{scheme}://{authority}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HostShellProbe {
    target_id: String,
    url: String,
    ready_state: String,
    has_host: bool,
    root_children: usize,
    body_text_len: usize,
    body_text_sample: String,
}

fn is_host_shell_probe_ready(probe: &HostShellProbe) -> bool {
    probe.ready_state == "complete"
        && probe.has_host
        && probe.root_children > 0
        && probe.body_text_len > 0
        && probe.body_text_sample.trim() != "Loading Cabinet…"
}

fn find_browser_ui_target_blocking(
    cdp: &CdpPipeHandle,
    expected_origin: Option<&str>,
    timeout: Duration,
) -> Option<(String, String)> {
    let res = cdp
        .send_blocking_session("Target.getTargets", None, None, timeout)
        .ok()?;
    let infos = res.get("targetInfos")?.as_array()?;
    let mut fallback: Option<(String, String)> = None;
    for info in infos {
        if info.get("type").and_then(Value::as_str) != Some("browser_ui") {
            continue;
        }
        let Some(tid) = info.get("targetId").and_then(Value::as_str) else {
            continue;
        };
        let url = info.get("url").and_then(Value::as_str).unwrap_or("");
        if let Some(origin) = expected_origin {
            if url.starts_with(origin) {
                return Some((tid.to_string(), url.to_string()));
            }
        }
        if fallback.is_none() {
            fallback = Some((tid.to_string(), url.to_string()));
        }
    }
    fallback
}

fn probe_host_shell_blocking(
    cdp: &CdpPipeHandle,
    target_id: &str,
    url: &str,
    timeout: Duration,
) -> Option<HostShellProbe> {
    let attach = cdp
        .send_blocking_session(
            "Target.attachToTarget",
            Some(json!({ "targetId": target_id, "flatten": true })),
            None,
            timeout,
        )
        .ok()?;
    let sid = attach.get("sessionId").and_then(Value::as_str)?.to_string();

    let eval_res = cdp.send_blocking_session(
        "Runtime.evaluate",
        Some(json!({
            "expression": r#"(() => {
                const root = document.getElementById("root");
                const text = (document.body?.innerText || "").trim();
                return {
                    readyState: document.readyState || "",
                    hasHost: Boolean(window.cabinetHost),
                    rootChildren: root ? root.children.length : 0,
                    bodyTextLen: text.length,
                    bodyTextSample: text.slice(0, 64),
                };
            })()"#,
            "returnByValue": true,
        })),
        Some(&sid),
        timeout,
    );

    let _ = cdp.send_blocking_session(
        "Target.detachFromTarget",
        Some(json!({ "sessionId": sid })),
        None,
        Duration::from_secs(1),
    );

    let val = eval_res.ok()?.get("result")?.get("value")?.clone();
    Some(HostShellProbe {
        target_id: target_id.to_string(),
        url: url.to_string(),
        ready_state: val
            .get("readyState")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        has_host: val.get("hasHost").and_then(Value::as_bool).unwrap_or(false),
        root_children: val
            .get("rootChildren")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        body_text_len: val
            .get("bodyTextLen")
            .and_then(Value::as_u64)
            .unwrap_or(0) as usize,
        body_text_sample: val
            .get("bodyTextSample")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    })
}

fn reload_host_shell_blocking(cdp: &CdpPipeHandle, target_id: &str, timeout: Duration) -> bool {
    let Ok(attach) = cdp.send_blocking_session(
        "Target.attachToTarget",
        Some(json!({ "targetId": target_id, "flatten": true })),
        None,
        timeout,
    ) else {
        return false;
    };
    let Some(sid) = attach.get("sessionId").and_then(Value::as_str) else {
        return false;
    };
    let reloaded = cdp
        .send_blocking_session(
            "Page.reload",
            Some(json!({ "ignoreCache": true })),
            Some(sid),
            timeout,
        )
        .is_ok();
    let _ = cdp.send_blocking_session(
        "Target.detachFromTarget",
        Some(json!({ "sessionId": sid })),
        None,
        Duration::from_secs(1),
    );
    reloaded
}

fn run_post_launch_startup_blocking(
    cdp: &CdpPipeHandle,
    expected_origin: Option<&str>,
    extensions: Option<&crate::extensions::ExtensionManager>,
    on_event_ext: Option<&BrowserEventCallback>,
) {
    for _ in 0..50 {
        if cdp.is_closed() {
            return;
        }
        if cdp
            .send_blocking("Browser.getVersion", None, Duration::from_secs(2))
            .is_ok()
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }

    if expected_origin.is_some() {
        let start = std::time::Instant::now();
        let mut first_reload_done = false;
        let mut second_reload_done = false;
        loop {
            if cdp.is_closed() {
                return;
            }
            if let Some((tid, url)) =
                find_browser_ui_target_blocking(cdp, expected_origin, Duration::from_secs(2))
            {
                if let Some(probe) =
                    probe_host_shell_blocking(cdp, &tid, &url, Duration::from_secs(2))
                {
                    if is_host_shell_probe_ready(&probe) {
                        break;
                    }
                    let elapsed = start.elapsed();
                    if !first_reload_done && elapsed >= Duration::from_secs(4) {
                        tracing::warn!(
                            target_id = %probe.target_id,
                            url = %probe.url,
                            ready_state = %probe.ready_state,
                            has_host = probe.has_host,
                            root_children = probe.root_children,
                            body_text_len = probe.body_text_len,
                            "host shell stalled during startup; forcing ignore-cache reload"
                        );
                        reload_host_shell_blocking(cdp, &tid, Duration::from_secs(3));
                        first_reload_done = true;
                    } else if first_reload_done
                        && !second_reload_done
                        && elapsed >= Duration::from_secs(10)
                    {
                        tracing::warn!(
                            target_id = %probe.target_id,
                            url = %probe.url,
                            ready_state = %probe.ready_state,
                            has_host = probe.has_host,
                            root_children = probe.root_children,
                            body_text_len = probe.body_text_len,
                            "host shell still stalled after first reload; retrying reload"
                        );
                        reload_host_shell_blocking(cdp, &tid, Duration::from_secs(3));
                        second_reload_done = true;
                    }
                }
            }
            let elapsed = start.elapsed();
            if (!first_reload_done && elapsed >= Duration::from_secs(6))
                || (first_reload_done && elapsed >= Duration::from_secs(12))
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    if let Some(ext_mgr) = extensions {
        let loaded = ext_mgr.apply_all_blocking_with_origin(cdp, expected_origin);
        if loaded > 0 {
            if let Some(cb) = on_event_ext {
                cb("browser:extension");
            }
        }
    }

    if expected_origin.is_some() && !cdp.is_closed() {
        std::thread::sleep(Duration::from_millis(1500));
        if cdp.is_closed() {
            return;
        }
        if let Some((tid, url)) =
            find_browser_ui_target_blocking(cdp, expected_origin, Duration::from_secs(2))
        {
            if let Some(probe) =
                probe_host_shell_blocking(cdp, &tid, &url, Duration::from_secs(2))
            {
                if !is_host_shell_probe_ready(&probe) {
                    tracing::warn!(
                        target_id = %probe.target_id,
                        url = %probe.url,
                        ready_state = %probe.ready_state,
                        has_host = probe.has_host,
                        root_children = probe.root_children,
                        body_text_len = probe.body_text_len,
                        "host shell became unrendered after extension load; forcing ignore-cache reload"
                    );
                    reload_host_shell_blocking(cdp, &tid, Duration::from_secs(3));
                }
            }
        }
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
    initial_reader_style_script: Option<String>,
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
            let handle = CdpPipeHandle::new(
                cdp_write,
                cdp_read,
                on_browser_event,
                history_db,
                initial_reader_style_script,
            );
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
    _initial_reader_style_script: Option<String>,
) -> CoreResult<(Child, Option<Arc<CdpPipeHandle>>)> {
    let child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(stdout_cfg)
        .stderr(stderr_cfg)
        .spawn()?;
    Ok((child, None))
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderStyleConfig {
    #[serde(default = "default_reader_theme")]
    pub theme: String,
    #[serde(default = "default_reader_width_px")]
    pub width_px: u32,
    #[serde(default = "default_reader_font_size_px")]
    pub font_size_px: u32,
    #[serde(default = "default_reader_font_family")]
    pub font_family: String,
}

fn default_reader_theme() -> String {
    "sepia".to_string()
}

fn default_reader_width_px() -> u32 {
    680
}

fn default_reader_font_size_px() -> u32 {
    17
}

fn default_reader_font_family() -> String {
    "\"Charter\", \"Bitstream Charter\", Georgia, serif".to_string()
}

fn sanitize_local_font_name(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len().min(100));
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_control() || matches!(ch, '"' | '\'' | '\\' | ';' | '{' | '}' | '<' | '>' | '`') {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
        if out.len() >= 100 {
            break;
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() || trimmed.starts_with('.') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("url(") || lower.contains("expression(") || lower.contains("@import") {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn sanitize_font_family_stack(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 240 {
        return default_reader_font_family();
    }
    let lower = trimmed.to_ascii_lowercase();
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, ';' | '{' | '}' | '<' | '>' | '\\' | '`' | '@'))
        || lower.contains("/*")
        || lower.contains("*/")
        || lower.contains("url(")
        || lower.contains("expression(")
    {
        return default_reader_font_family();
    }

    let mut sanitized = Vec::new();
    for part in trimmed.split(',').take(8) {
        let token = part.trim().trim_matches(|c| c == '"' || c == '\'').trim();
        if token.is_empty() || token.contains('"') || token.contains('\'') {
            continue;
        }
        let is_generic = matches!(
            token,
            "serif"
                | "sans-serif"
                | "monospace"
                | "cursive"
                | "fantasy"
                | "system-ui"
                | "ui-serif"
                | "ui-sans-serif"
                | "ui-monospace"
                | "-apple-system"
                | "BlinkMacSystemFont"
        );
        if is_generic {
            sanitized.push(token.to_string());
        } else if let Some(safe) = sanitize_local_font_name(token) {
            sanitized.push(format!("\"{safe}\""));
        }
    }
    if sanitized.is_empty() {
        default_reader_font_family()
    } else {
        sanitized.join(", ")
    }
}

pub fn build_reader_distiller_css(config: &ReaderStyleConfig) -> String {
    let width_px = config.width_px.clamp(460, 1100);
    let font_size_px = config.font_size_px.clamp(12, 30);
    let font_family = sanitize_font_family_stack(&config.font_family);
    let (bg, text, link, visited, code_bg, code_border, table_stripe, table_border) =
        match config.theme.as_str() {
            "light" => (
                "#ffffff",
                "#202124",
                "#1a73e8",
                "#7627bb",
                "#f1f3f4",
                "#dadce0",
                "#f5f5f5",
                "#dadce0",
            ),
            "dark" => (
                "#2f3237",
                "#e6e8ec",
                "#8ab4f8",
                "#c58af9",
                "#25282c",
                "rgba(255, 255, 255, 0.16)",
                "#383c42",
                "#525760",
            ),
            _ => (
                "#f8f1e3",
                "#3b2f24",
                "#1a5fb4",
                "#6b3fa0",
                "#efe5d1",
                "rgba(59, 47, 36, 0.22)",
                "#efe5d1",
                "rgba(59, 47, 36, 0.28)",
            ),
        };
    format!(
        "html {{ font-size: {font_size_px}px !important; background-color: {bg} !important; }}\n\
         body, body.light, body.sepia, body.dark {{ background-color: {bg} !important; color: {text} !important; font-family: {font_family} !important; transition-duration: 120ms !important; }}\n\
         #main-content {{ width: min(100%, {width_px}px) !important; max-width: 100% !important; box-sizing: border-box !important; padding-inline: 1.5rem !important; font-family: {font_family} !important; }}\n\
         #article-header {{ margin-top: 24px !important; }}\n\
         #settings-container {{ display: none !important; }}\n\
         a:link {{ color: {link} !important; }}\n\
         a:visited {{ color: {visited} !important; }}\n\
         code, pre {{ background-color: {code_bg} !important; border-color: {code_border} !important; font-family: ui-monospace, \"SF Mono\", Menlo, Monaco, Consolas, monospace !important; }}\n\
         tbody tr:nth-child(2n+1) {{ background-color: {table_stripe} !important; }}\n\
         th, td {{ border-inline-start-color: {table_border} !important; }}"
    )
}

pub fn build_reader_distiller_inject_script(config: &ReaderStyleConfig) -> String {
    let css = build_reader_distiller_css(config);
    let css_json = serde_json::to_string(&css).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "(() => {{\n\
           if (typeof location === \"undefined\" || location.protocol !== \"chrome-distiller:\") return;\n\
           const css = {css_json};\n\
           const apply = () => {{\n\
             try {{\n\
               if (typeof CSSStyleSheet === \"function\" && \"adoptedStyleSheets\" in document) {{\n\
                 let sheet = window.__cabinetReaderSheet;\n\
                 if (!sheet) {{\n\
                   sheet = new CSSStyleSheet();\n\
                   window.__cabinetReaderSheet = sheet;\n\
                 }}\n\
                 sheet.replaceSync(css);\n\
                 if (!document.adoptedStyleSheets.includes(sheet)) {{\n\
                   document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];\n\
                 }}\n\
                 return;\n\
               }}\n\
             }} catch {{}}\n\
             const id = \"cabinet-reader-appearance\";\n\
             let el = document.getElementById(id);\n\
             if (!el) {{\n\
               el = document.createElement(\"style\");\n\
               el.id = id;\n\
               (document.head || document.documentElement).appendChild(el);\n\
             }}\n\
             if (el.textContent !== css) el.textContent = css;\n\
           }};\n\
           apply();\n\
           if (document.readyState === \"loading\") {{\n\
             document.addEventListener(\"DOMContentLoaded\", apply, {{ once: true }});\n\
           }}\n\
         }})();"
    )
}

#[cfg(target_os = "macos")]
fn query_system_font_families() -> Vec<String> {
    use std::collections::BTreeSet;
    use std::ffi::{CStr, c_char, c_void};

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreText", kind = "framework")]
    unsafe extern "C" {
        fn CTFontManagerCopyAvailableFontFamilyNames() -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(the_array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
        fn CFStringGetLength(the_string: *const c_void) -> isize;
        fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            the_string: *const c_void,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFRelease(cf: *const c_void);
    }

    let mut seen = BTreeSet::new();
    unsafe {
        let array = CTFontManagerCopyAvailableFontFamilyNames();
        if array.is_null() {
            return Vec::new();
        }
        let count = CFArrayGetCount(array);
        for i in 0..count {
            let cf_str = CFArrayGetValueAtIndex(array, i);
            if cf_str.is_null() {
                continue;
            }
            let len = CFStringGetLength(cf_str);
            let max_size = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
            if max_size <= 1 || max_size > 1024 {
                continue;
            }
            let mut buf = vec![0u8; max_size as usize];
            if CFStringGetCString(
                cf_str,
                buf.as_mut_ptr() as *mut c_char,
                max_size,
                K_CF_STRING_ENCODING_UTF8,
            ) {
                if let Ok(name) = CStr::from_ptr(buf.as_ptr() as *const c_char).to_str() {
                    if let Some(safe) = sanitize_local_font_name(name) {
                        seen.insert(safe);
                    }
                }
            }
        }
        CFRelease(array);
    }
    let mut families: Vec<String> = seen.into_iter().collect();
    families.sort_by_key(|f| f.to_ascii_lowercase());
    families
}

#[cfg(not(target_os = "macos"))]
fn query_system_font_families() -> Vec<String> {
    use std::collections::BTreeSet;
    let Ok(output) = Command::new("fc-list").args([":", "family"]).output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let mut seen = BTreeSet::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        for part in line.split(',') {
            if let Some(safe) = sanitize_local_font_name(part) {
                seen.insert(safe);
            }
        }
    }
    let mut families: Vec<String> = seen.into_iter().collect();
    families.sort_by_key(|f| f.to_ascii_lowercase());
    families
}

/// Returns a sorted list of locally installed font family names (cached per process).
pub fn list_local_font_families() -> Vec<String> {
    static CACHE: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    CACHE.get_or_init(query_system_font_families).clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_tab_url_allowlist_and_loopback_origin() {
        assert!(validate_tab_url("https://example.com/docs").is_ok());
        assert!(validate_tab_url("chrome-extension://abcdef/options.html").is_ok());
        assert!(validate_tab_url(
            "chrome-distiller://00000000-0000-0000-0000-000000000000_3abc9728ea73e1ff05025c89e713a6d5443b037b2d5c58d79569d0da40bfb7b6/?url=https%3A%2F%2Fexample.com%2Farticle"
        ).is_ok());
        assert!(validate_tab_url("chrome-distiller://00000000/?url=javascript%3Aalert(1)").is_err());
        assert!(validate_tab_url("chrome-distiller://00000000/?url=file%3A%2F%2F%2Fetc%2Fpasswd").is_err());
        assert!(validate_tab_url("chrome-distiller://00000000/").is_err());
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
        assert!(args.iter().any(|a| a == "--enable-dom-distiller"));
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

    #[test]
    fn select_active_target_from_probes_tracks_foreground_new_tabs_and_preserves_background_tabs() {
        let probe = |id: &str, order: u64, p: TabVisibilityProbe| TabProbeResult {
            target_id: id.to_string(),
            created_order: order,
            probe: p,
        };

        // Clicking a target="_blank" link switches foreground tab from A -> B.
        assert_eq!(
            select_active_target_from_probes(
                Some("tab-a"),
                &[
                    probe("tab-a", 1, TabVisibilityProbe::Known { visible: false, focused: false }),
                    probe("tab-b", 2, TabVisibilityProbe::Known { visible: true, focused: true }),
                ],
            ),
            Some("tab-b".to_string())
        );

        // Even if both tabs transiently report visible (multi-window or host transition),
        // prefer the focused visible tab.
        assert_eq!(
            select_active_target_from_probes(
                Some("tab-a"),
                &[
                    probe("tab-a", 1, TabVisibilityProbe::Known { visible: true, focused: false }),
                    probe("tab-b", 2, TabVisibilityProbe::Known { visible: true, focused: true }),
                ],
            ),
            Some("tab-b".to_string())
        );

        // Cmd+click / middle-click background tab keeps A active.
        assert_eq!(
            select_active_target_from_probes(
                Some("tab-a"),
                &[
                    probe("tab-a", 1, TabVisibilityProbe::Known { visible: true, focused: true }),
                    probe("tab-b", 2, TabVisibilityProbe::Known { visible: false, focused: false }),
                ],
            ),
            Some("tab-a".to_string())
        );

        // Focus in Cabinet shell (toolbar/sidebar): no tab has DOM focus, A is visible -> keep A.
        assert_eq!(
            select_active_target_from_probes(
                Some("tab-a"),
                &[
                    probe("tab-a", 1, TabVisibilityProbe::Known { visible: true, focused: false }),
                    probe("tab-b", 2, TabVisibilityProbe::Known { visible: false, focused: false }),
                ],
            ),
            Some("tab-a".to_string())
        );

        // Foreground link tab opened while still mid-navigation (Unavailable) after A turned hidden -> pick newer B.
        assert_eq!(
            select_active_target_from_probes(
                Some("tab-a"),
                &[
                    probe("tab-old-crashed", 1, TabVisibilityProbe::Unavailable),
                    probe("tab-a", 2, TabVisibilityProbe::Known { visible: false, focused: false }),
                    probe("tab-b", 3, TabVisibilityProbe::Unavailable),
                ],
            ),
            Some("tab-b".to_string())
        );

        // Minimized window (all hidden, only an older tab is Unavailable) -> keep A, don't jump to older tab.
        assert_eq!(
            select_active_target_from_probes(
                Some("tab-a"),
                &[
                    probe("tab-old-crashed", 1, TabVisibilityProbe::Unavailable),
                    probe("tab-a", 2, TabVisibilityProbe::Known { visible: false, focused: false }),
                ],
            ),
            Some("tab-a".to_string())
        );

        // Active tab closed (current_active = None) -> pick visible fallback.
        assert_eq!(
            select_active_target_from_probes(
                None,
                &[
                    probe("tab-a", 1, TabVisibilityProbe::Known { visible: false, focused: false }),
                    probe("tab-b", 2, TabVisibilityProbe::Known { visible: true, focused: false }),
                ],
            ),
            Some("tab-b".to_string())
        );
    }

    #[test]
    fn builds_safe_reader_distiller_css_and_enumerates_local_fonts() {
        assert_eq!(
            sanitize_font_family_stack("\"Hoefler Text\", Georgia, serif"),
            "\"Hoefler Text\", \"Georgia\", serif"
        );
        // Reject CSS injection attempts back to safe default.
        let injected = sanitize_font_family_stack("Arial; } body { background: url(https://evil.invalid) }");
        assert!(!injected.contains("evil.invalid"));
        assert!(!injected.contains(';'));

        let css = build_reader_distiller_css(&ReaderStyleConfig {
            theme: "dark".to_string(),
            width_px: 1500, // clamped to 1100
            font_size_px: 8, // clamped to 12
            font_family: "\"Iowan Old Style\", Georgia, serif".to_string(),
        });
        assert!(css.contains("#2f3237"), "dark mode must use darkish grey background");
        assert!(css.contains("width: min(100%, 1100px) !important;"));
        assert!(css.contains("font-size: 12px !important;"));
        assert!(css.contains("#settings-container { display: none !important; }"));
        assert!(css.contains("\"Iowan Old Style\""));

        let script = build_reader_distiller_inject_script(&ReaderStyleConfig {
            theme: "dark".to_string(),
            width_px: 760,
            font_size_px: 18,
            font_family: "\"Charter\", serif".to_string(),
        });
        assert!(script.contains("chrome-distiller:"));
        assert!(script.contains("cabinet-reader-appearance"));

        #[cfg(target_os = "macos")]
        {
            let families = list_local_font_families();
            assert!(!families.is_empty(), "expected macOS CoreText to enumerate installed fonts");
            assert!(
                families.iter().all(|f| !f.starts_with('.')),
                "hidden dot-prefixed system fonts must be filtered out"
            );
        }
    }

    #[test]
    fn sanitizes_durable_browser_workspace_stripping_ephemeral_tab_ids() {
        let input = json!({
            "version": 1,
            "room": "research",
            "futureFlag": true,
            "favorites": [
                { "id": "fav-1", "url": "https://example.com", "title": "Example", "tabId": "CDP_1", "customTag": "a" }
            ],
            "folders": [
                {
                    "id": "fold-1",
                    "name": "Papers",
                    "collapsed": false,
                    "items": [
                        { "id": "item-1", "url": "https://arxiv.org", "title": "arXiv", "tabId": "CDP_2" }
                    ]
                }
            ],
            "openTabs": [
                { "url": "https://rust-lang.org", "title": "Rust", "tabId": "CDP_3" }
            ],
            "lastActiveUrl": "https://rust-lang.org"
        });
        let sanitized = sanitize_durable_browser_workspace(Some(&input));
        assert_eq!(sanitized["version"], 1);
        assert_eq!(sanitized["generation"], 0);
        assert_eq!(sanitized["futureFlag"], true);
        assert!(sanitized.get("room").is_none());
        assert!(sanitized["favorites"][0].get("tabId").is_none());
        assert_eq!(sanitized["favorites"][0]["customTag"], "a");
        assert!(sanitized["folders"][0]["items"][0].get("tabId").is_none());
        assert!(sanitized["openTabs"][0].get("tabId").is_none());
        assert_eq!(sanitized["lastActiveUrl"], "https://rust-lang.org");

        // Drops private, incognito, agentOwned, and non-http tabs while preserving duplicates & unknown fields
        let rich = json!({
            "version": 1,
            "generation": 7,
            "futureRoot": { "nested": 1 },
            "favorites": [{ "id": "f1", "url": "https://a.example", "targetId": "T1", "extraFav": true }],
            "folders": [],
            "openTabs": [
                { "id": "t1", "url": "https://dup.example/doc", "title": "First", "tabId": "C1", "targetId": "T2", "note": "keep1" },
                { "id": "t2", "url": "https://dup.example/doc", "title": "Second", "note": "keep2" },
                { "id": "t3", "url": "https://priv.example", "private": true },
                { "id": "t4", "url": "https://incog.example", "incognito": true },
                { "id": "t5", "url": "https://agent.example", "agentOwned": true },
                { "id": "t6", "url": "about:blank" }
            ],
            "lastActiveUrl": "https://dup.example/doc",
            "expectedGeneration": 6,
            "corrupted": true,
            "recoveryAvailable": true
        });
        let s2 = sanitize_durable_browser_workspace(Some(&rich));
        assert_eq!(s2["generation"], 7);
        assert!(s2.get("expectedGeneration").is_none());
        assert!(s2.get("corrupted").is_none());
        assert!(s2.get("recoveryAvailable").is_none());
        assert_eq!(s2["futureRoot"]["nested"], 1);
        assert!(s2["favorites"][0].get("targetId").is_none());
        assert_eq!(s2["favorites"][0]["extraFav"], true);
        let tabs = s2["openTabs"].as_array().unwrap();
        assert_eq!(tabs.len(), 2, "must preserve legitimate duplicate URLs and drop private/agentOwned/about:blank");
        assert_eq!(tabs[0]["id"], "t1");
        assert_eq!(tabs[0]["note"], "keep1");
        assert!(tabs[0].get("tabId").is_none());
        assert!(tabs[0].get("targetId").is_none());
        assert_eq!(tabs[1]["id"], "t2");
        assert_eq!(tabs[1]["note"], "keep2");

        // parse_durable_browser_workspace_bytes distinguishes malformed JSON from valid objects
        assert!(parse_durable_browser_workspace_bytes(b"{not-json").is_err());
        assert!(parse_durable_browser_workspace_bytes(b"[1,2,3]").is_err());
        assert!(parse_durable_browser_workspace_bytes(br#"{"version":1}"#).is_ok());

        let fallback = sanitize_durable_browser_workspace(Some(&json!("malformed")));
        assert_eq!(fallback["version"], 1);
        assert_eq!(fallback["generation"], 0);
        assert_eq!(fallback["favorites"], json!([]));
        assert_eq!(fallback["folders"], json!([]));
        assert_eq!(fallback["openTabs"], json!([]));
        assert!(fallback["lastActiveUrl"].is_null());
    }

    #[test]
    fn host_shell_probe_readiness_checks_dom_host_and_suspense() {
        let ready = HostShellProbe {
            target_id: "shell-1".into(),
            url: "http://127.0.0.1:52658/".into(),
            ready_state: "complete".into(),
            has_host: true,
            root_children: 1,
            body_text_len: 120,
            body_text_sample: "Cabinet\nMY STUDY".into(),
        };
        assert!(is_host_shell_probe_ready(&ready));

        let blank_root = HostShellProbe {
            root_children: 0,
            body_text_len: 0,
            body_text_sample: String::new(),
            ..ready.clone()
        };
        assert!(!is_host_shell_probe_ready(&blank_root));

        let stuck_suspense = HostShellProbe {
            body_text_sample: "Loading Cabinet…".into(),
            ..ready.clone()
        };
        assert!(!is_host_shell_probe_ready(&stuck_suspense));

        let missing_host = HostShellProbe {
            has_host: false,
            ..ready.clone()
        };
        assert!(!is_host_shell_probe_ready(&missing_host));

        let loading_state = HostShellProbe {
            ready_state: "interactive".into(),
            ..ready
        };
        assert!(!is_host_shell_probe_ready(&loading_state));
    }

    #[cfg(unix)]
    #[test]
    fn host_shell_probe_and_reload_always_detach_sessions_even_on_eval_error() {
        use std::os::unix::io::FromRawFd;

        let detached = Arc::new(Mutex::new(Vec::<String>::new()));
        let detached_c = Arc::clone(&detached);
        let attached_count = Arc::new(Mutex::new(0usize));
        let attached_c = Arc::clone(&attached_count);

        let mut to_mock = [0i32; 2];
        let mut from_mock = [0i32; 2];
        unsafe {
            assert_eq!(libc::pipe(to_mock.as_mut_ptr()), 0);
            assert_eq!(libc::pipe(from_mock.as_mut_ptr()), 0);
        }
        let parent_writer = unsafe { File::from_raw_fd(to_mock[1]) };
        let parent_reader = unsafe { File::from_raw_fd(from_mock[0]) };
        let mut mock_reader = unsafe { File::from_raw_fd(to_mock[0]) };
        let mut mock_writer = unsafe { File::from_raw_fd(from_mock[1]) };

        let _join = std::thread::spawn(move || {
            let mut acc = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                match mock_reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        acc.extend_from_slice(&buf[..n]);
                        while let Some(pos) = acc.iter().position(|&b| b == 0) {
                            let frame = acc.drain(..=pos).collect::<Vec<u8>>();
                            let Ok(req) = serde_json::from_slice::<Value>(&frame[..frame.len() - 1]) else {
                                continue;
                            };
                            let Some(id) = req.get("id").and_then(Value::as_u64) else {
                                continue;
                            };
                            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                            let resp = match method {
                                "Target.attachToTarget" => {
                                    let mut n = attached_c.lock().unwrap();
                                    *n += 1;
                                    json!({ "id": id, "result": { "sessionId": format!("probe-sid-{}", *n) } })
                                }
                                "Runtime.evaluate" => {
                                    json!({ "id": id, "error": { "code": -32000, "message": "simulated eval failure" } })
                                }
                                "Page.reload" => json!({ "id": id, "result": {} }),
                                "Target.detachFromTarget" => {
                                    if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
                                        detached_c.lock().unwrap().push(sid.to_string());
                                    }
                                    json!({ "id": id, "result": {} })
                                }
                                _ => json!({ "id": id, "result": {} }),
                            };
                            let mut out = serde_json::to_vec(&resp).unwrap();
                            out.push(0);
                            if mock_writer.write_all(&out).is_err() {
                                return;
                            }
                            let _ = mock_writer.flush();
                        }
                    }
                }
            }
        });

        let cdp = CdpPipeHandle::new_for_test(parent_writer, parent_reader);
        let probe = probe_host_shell_blocking(&cdp, "shell-ui", "http://127.0.0.1:4123/", Duration::from_secs(2));
        assert!(probe.is_none(), "expected None when Runtime.evaluate fails");
        assert!(reload_host_shell_blocking(&cdp, "shell-ui", Duration::from_secs(2)));

        assert_eq!(*attached_count.lock().unwrap(), 2);
        assert_eq!(
            detached.lock().unwrap().clone(),
            vec!["probe-sid-1".to_string(), "probe-sid-2".to_string()],
            "every probe and reload session must be detached with zero orphans"
        );
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_tabs_hides_suppressed_onboarding_target() {
        use std::os::unix::io::FromRawFd;
        let mut to_mock = [0i32; 2];
        let mut from_mock = [0i32; 2];
        unsafe {
            assert_eq!(libc::pipe(to_mock.as_mut_ptr()), 0);
            assert_eq!(libc::pipe(from_mock.as_mut_ptr()), 0);
        }
        let parent_writer = unsafe { File::from_raw_fd(to_mock[1]) };
        let parent_reader = unsafe { File::from_raw_fd(from_mock[0]) };
        let _mock_reader = unsafe { File::from_raw_fd(to_mock[0]) };
        let _mock_writer = unsafe { File::from_raw_fd(from_mock[1]) };

        let cdp = CdpPipeHandle::new_for_test(parent_writer, parent_reader);
        let mut pre = HashSet::new();
        pre.insert("tab-user".to_string());
        let mut hosts = HashSet::new();
        hosts.insert("wikiwand.com".to_string());
        cdp.arm_extension_onboarding_guard(
            &pre,
            &HashSet::new(),
            &hosts,
            None,
            Duration::from_secs(10),
        );

        {
            let mut st = cdp.state.lock().unwrap();
            st.targets.insert(
                "tab-user".to_string(),
                TrackedTarget {
                    target_id: "tab-user".to_string(),
                    target_type: "page".to_string(),
                    url: "https://www.letemps.ch/".to_string(),
                    title: "Le Temps".to_string(),
                    created_order: 1,
                },
            );
            st.targets.insert(
                "tab-wikiwand".to_string(),
                TrackedTarget {
                    target_id: "tab-wikiwand".to_string(),
                    target_type: "page".to_string(),
                    url: "https://www.wikiwand.com/en/home".to_string(),
                    title: "Welcome to Wikiwand in your browser!".to_string(),
                    created_order: 2,
                },
            );
        }

        let tabs = cdp.snapshot_tabs();
        let ids: Vec<String> = tabs.into_iter().map(|t| t.id).collect();
        assert_eq!(ids, vec!["tab-user".to_string()]);
    }
}
