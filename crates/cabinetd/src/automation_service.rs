use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex as AsyncMutex, watch};
use tracing::warn;

use cabinet_core::assets::write_uploaded_asset_atomic;
use cabinet_core::automation::{
    AgentApprovalRequest, AgentApprovalStatus, AgentHumanInputResponse, AgentResumeRequest,
    AgentResumeResponse, AgentRunState, AgentRunSummary, AgentRunsResponse, AgentTabControlInfo,
    AgentTakeoverResponse, AlohaJetManager, BrowserAutomationCallRequest,
    BrowserAutomationSettings, BrowserAutomationStatus, BrowserRunContextRequest,
    BrowserToolDescriptor, BrowserToolResult, CreateAgentApprovalRequest,
    DecideAgentApprovalRequest, UpdateBrowserAutomationSettingsRequest, browser_tool_descriptors,
    clean_download_filename, content_disposition_filename, is_native_import_tool,
    map_aloha_tool_call, normalize_allowed_origin, provenance_url, sanitize_action_label,
    sanitize_saved_page_markdown, scoped_room_directory, sha256_hex,
};
use cabinet_core::browser::{BridgeCdpTransport, ChromiumHostManager, LaunchChromiumRequest};
use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::events::EventBus;
use cabinet_core::search::SearchEngine;
use cabinet_core::ssrf::{resolve_and_validate_public_url, validate_public_http_url};
use cabinet_core::tree::TreeCache;

use crate::cdp_bridge::{BridgeControlState, CdpBridge, CdpBridgeHandle};

const DEFAULT_MAX_SESSIONS: usize = 8;
const DEFAULT_IDLE_MS: u64 = 10 * 60 * 1000;
const DEFAULT_RUN_TTL_MS: u64 = 30 * 60 * 1000;
const DEFAULT_APPROVAL_TTL_MS: u64 = 120 * 1000;
const MIN_APPROVAL_TTL_MS: u64 = 5 * 1000;
const MAX_APPROVAL_TTL_MS: u64 = 600 * 1000;
const MAX_RETAINED_TERMINAL_RUNS: usize = 50;
const MAX_DOWNLOAD_BYTES: usize = 100 * 1024 * 1024;
const REQUIRED_ALOHA_TOOLS: &[&str] = &[
    "manage_tabs",
    "page_click",
    "page_type",
    "page_select",
    "get_text",
    "page_navigate",
    "page_press_keys",
    "page_wait_for",
];
const ALLOWED_DOWNLOAD_EXTS: &[&str] = &[".pdf", ".docx", ".xlsx", ".pptx", ".txt", ".csv", ".json"];
const DOCUMENT_DOWNLOAD_EXTS: &[&str] = &[".pdf", ".docx", ".xlsx", ".pptx"];

fn resolve_run_ttl_ms() -> u64 {
    std::env::var("CABINET_AUTOMATION_RUN_TTL_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_RUN_TTL_MS)
}

#[derive(Debug, Clone)]
pub struct BrowserRunContext {
    pub run_id: String,
    pub agent_slug: String,
    pub cabinet_path: Option<String>,
    pub expires_at_ms: u64,
}

struct RunRecord {
    run_id: String,
    agent_slug: String,
    room: Option<String>,
    state: AgentRunState,
    grant_generation: u64,
    created_at_ms: u64,
    updated_at_ms: u64,
    expires_at_ms: u64,
    allowed_origins: Vec<String>,
    control: Arc<BridgeControlState>,
    gate: Arc<AsyncMutex<()>>,
    cancel_tx: watch::Sender<u64>,
    in_flight_action: Option<String>,
    last_action: Option<String>,
    dispatched_count: u64,
    canceled_queued_count: u64,
    last_error: Option<String>,
    pause_reason: Option<String>,
    reason: Option<String>,
}

impl RunRecord {
    fn to_summary(&self) -> AgentRunSummary {
        AgentRunSummary {
            run_id: self.run_id.clone(),
            agent_slug: self.agent_slug.clone(),
            room: self.room.clone(),
            state: self.state,
            grant_generation: self.grant_generation,
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
            expires_at_ms: self.expires_at_ms,
            allowed_origins: self.allowed_origins.clone(),
            owned_targets: self.control.owned_targets_snapshot(),
            in_flight_action: self.in_flight_action.clone(),
            last_action: self.last_action.clone(),
            dispatched_count: self.dispatched_count,
            canceled_queued_count: self.canceled_queued_count,
            last_error: self.last_error.clone(),
            pause_reason: self.pause_reason.clone(),
            reason: self.reason.clone(),
        }
    }

    fn to_tab_control(&self) -> AgentTabControlInfo {
        AgentTabControlInfo {
            run_id: self.run_id.clone(),
            agent_slug: self.agent_slug.clone(),
            state: self.state,
            room: self.room.clone(),
            allowed_origins: self.allowed_origins.clone(),
            in_flight_action: self.in_flight_action.clone(),
            grant_generation: self.grant_generation,
        }
    }

    fn to_legacy_context(&self) -> BrowserRunContext {
        BrowserRunContext {
            run_id: self.run_id.clone(),
            agent_slug: self.agent_slug.clone(),
            cabinet_path: self.room.clone(),
            expires_at_ms: self.expires_at_ms,
        }
    }

    fn is_terminal(&self) -> bool {
        matches!(
            self.state,
            AgentRunState::Revoked | AgentRunState::Completed | AgentRunState::Failed
        )
    }
}

fn is_origin_permitted(allowed_origins: &[String], raw_url: &str) -> bool {
    if allowed_origins.is_empty() {
        return true;
    }
    let Some(origin) = normalize_allowed_origin(raw_url) else {
        return false;
    };
    allowed_origins.iter().any(|allowed| allowed == &origin)
}

struct McpProcess {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl McpProcess {
    async fn send_rpc(
        &mut self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> CoreResult<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let mut msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(p) = params {
            msg["params"] = p;
        }
        let line = format!("{msg}\n");
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| CoreError::Internal(format!("Failed writing to AlohaJet MCP: {e}")))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| CoreError::Internal(format!("Failed flushing AlohaJet MCP: {e}")))?;

        let read_fut = async {
            let mut buf = String::new();
            loop {
                buf.clear();
                let n = self.stdout.read_line(&mut buf).await.map_err(|e| {
                    CoreError::Internal(format!("Failed reading AlohaJet MCP output: {e}"))
                })?;
                if n == 0 {
                    return Err(CoreError::Internal("AlohaJet MCP process exited".into()));
                }
                let trimmed = buf.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if val.get("id").and_then(Value::as_u64) != Some(id) {
                    continue;
                }
                if let Some(err) = val.get("error") {
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("AlohaJet MCP error");
                    return Err(CoreError::Internal(message.to_string()));
                }
                return Ok(val.get("result").cloned().unwrap_or(Value::Null));
            }
        };

        tokio::time::timeout(timeout, read_fut)
            .await
            .map_err(|_| CoreError::Internal(format!("AlohaJet MCP request timed out: {method}")))?
    }

    async fn send_notification(&mut self, method: &str, params: Option<Value>) -> CoreResult<()> {
        let mut msg = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(p) = params {
            msg["params"] = p;
        }
        let line = format!("{msg}\n");
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| CoreError::Internal(format!("Failed writing MCP notification: {e}")))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| CoreError::Internal(format!("Failed flushing MCP notification: {e}")))?;
        Ok(())
    }

    async fn shutdown(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

struct AutomationSession {
    bridge: CdpBridgeHandle,
    mcp: AsyncMutex<McpProcess>,
    last_used_ms: AtomicU64,
}

impl AutomationSession {
    async fn start(
        executable: &Path,
        env_vars: Vec<(String, String)>,
        transport: Arc<dyn BridgeCdpTransport>,
        hidden_origin: Option<String>,
        control: Arc<BridgeControlState>,
    ) -> CoreResult<Self> {
        let bridge = CdpBridge::start_with_control(transport, hidden_origin, control).await?;
        let endpoint = bridge.endpoint().to_string();

        let mut child = match Command::new(executable)
            .args(["mcp", "--cdp", &endpoint])
            .env_clear()
            .envs(env_vars)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(c) => c,
            Err(err) => {
                bridge.close().await;
                return Err(CoreError::Internal(format!(
                    "Failed to start AlohaJet MCP: {err}"
                )));
            }
        };

        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill().await;
            bridge.close().await;
            return Err(CoreError::Internal("AlohaJet MCP stdin unavailable".into()));
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill().await;
            bridge.close().await;
            return Err(CoreError::Internal("AlohaJet MCP stdout unavailable".into()));
        };

        let mut proc = McpProcess {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
        };

        let handshake_res: CoreResult<()> = async {
            proc.send_rpc(
                "initialize",
                Some(json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "cabinet-browser", "version": "1.0.0" }
                })),
                Duration::from_secs(20),
            )
            .await?;
            proc.send_notification("notifications/initialized", None)
                .await?;
            let listed = proc
                .send_rpc("tools/list", Some(json!({})), Duration::from_secs(10))
                .await?;
            let tool_names: HashSet<&str> = listed
                .get("tools")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| t.get("name").and_then(Value::as_str))
                        .collect()
                })
                .unwrap_or_default();
            for required in REQUIRED_ALOHA_TOOLS {
                if !tool_names.contains(required) {
                    return Err(CoreError::Internal(format!(
                        "AlohaJet tool is unavailable: {required}"
                    )));
                }
            }
            Ok(())
        }
        .await;

        if let Err(err) = handshake_res {
            proc.shutdown().await;
            bridge.close().await;
            return Err(err);
        }

        Ok(Self {
            bridge,
            mcp: AsyncMutex::new(proc),
            last_used_ms: AtomicU64::new(now_epoch_ms()),
        })
    }

    fn touch(&self) {
        self.last_used_ms.store(now_epoch_ms(), Ordering::Relaxed);
    }

    async fn call_tool(&self, name: &str, arguments: Value) -> CoreResult<BrowserToolResult> {
        self.touch();
        let mut mcp = self.mcp.lock().await;
        let res = mcp
            .send_rpc(
                "tools/call",
                Some(json!({ "name": name, "arguments": arguments })),
                Duration::from_secs(30),
            )
            .await?;
        parse_tool_result(res)
    }

    async fn close(&self) {
        self.mcp.lock().await.shutdown().await;
        self.bridge.close().await;
    }
}

fn parse_tool_result(value: Value) -> CoreResult<BrowserToolResult> {
    if let Ok(parsed) = serde_json::from_value::<BrowserToolResult>(value.clone()) {
        return Ok(parsed);
    }
    Ok(BrowserToolResult {
        content: vec![json!({
            "type": "text",
            "text": serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into()),
        })],
        is_error: value.get("isError").and_then(Value::as_bool),
        structured_content: Some(value),
    })
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct BrowserAutomationService {
    manager: AlohaJetManager,
    chromium: ChromiumHostManager,
    data_dir: PathBuf,
    search: SearchEngine,
    tree: TreeCache,
    events: EventBus,
    runs: Arc<Mutex<HashMap<String, RunRecord>>>,
    approvals: Arc<Mutex<HashMap<String, AgentApprovalRequest>>>,
    sessions: Arc<AsyncMutex<HashMap<String, Arc<AutomationSession>>>>,
    override_transport: Arc<Mutex<Option<Arc<dyn BridgeCdpTransport>>>>,
    override_hidden_origin: Arc<Mutex<Option<String>>>,
    max_sessions: usize,
    idle_ms: u64,
}

impl BrowserAutomationService {
    pub fn new(
        manager: AlohaJetManager,
        chromium: ChromiumHostManager,
        data_dir: PathBuf,
        search: SearchEngine,
        tree: TreeCache,
        events: EventBus,
    ) -> Self {
        let svc = Self {
            manager,
            chromium,
            data_dir,
            search,
            tree,
            events,
            runs: Arc::new(Mutex::new(HashMap::new())),
            approvals: Arc::new(Mutex::new(HashMap::new())),
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
            override_transport: Arc::new(Mutex::new(None)),
            override_hidden_origin: Arc::new(Mutex::new(None)),
            max_sessions: DEFAULT_MAX_SESSIONS,
            idle_ms: DEFAULT_IDLE_MS,
        };
        svc.spawn_idle_reaper();
        svc
    }

    #[cfg(test)]
    pub(crate) fn with_test_transport(
        manager: AlohaJetManager,
        chromium: ChromiumHostManager,
        data_dir: PathBuf,
        search: SearchEngine,
        tree: TreeCache,
        events: EventBus,
        transport: Arc<dyn BridgeCdpTransport>,
        hidden_origin: Option<String>,
        idle_ms: u64,
    ) -> Self {
        Self {
            manager,
            chromium,
            data_dir,
            search,
            tree,
            events,
            runs: Arc::new(Mutex::new(HashMap::new())),
            approvals: Arc::new(Mutex::new(HashMap::new())),
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
            override_transport: Arc::new(Mutex::new(Some(transport))),
            override_hidden_origin: Arc::new(Mutex::new(hidden_origin)),
            max_sessions: DEFAULT_MAX_SESSIONS,
            idle_ms,
        }
    }

    fn publish_automation_event(&self) {
        self.events.publish("browser", "browser:automation", None);
    }

    fn publish_tab_event(&self) {
        self.events.publish("browser", "browser:tab", None);
    }

    fn reconcile_expiry_locked(
        runs: &mut HashMap<String, RunRecord>,
        approvals: &mut HashMap<String, AgentApprovalRequest>,
        now: u64,
    ) -> Vec<String> {
        let mut expired_runs = Vec::new();
        for rec in runs.values_mut() {
            if !rec.is_terminal() && now >= rec.expires_at_ms {
                rec.state = AgentRunState::Failed;
                rec.reason = Some("expired".into());
                rec.updated_at_ms = now;
                rec.grant_generation = rec.grant_generation.saturating_add(1);
                rec.control.set_revoked();
                let _ = rec.cancel_tx.send(rec.grant_generation);
                expired_runs.push(rec.run_id.clone());
            }
        }
        let expired_set: HashSet<&str> = expired_runs.iter().map(String::as_str).collect();
        for ap in approvals.values_mut() {
            if ap.status == AgentApprovalStatus::Pending {
                let run_inactive = runs
                    .get(&ap.run_id)
                    .map(|r| r.is_terminal() || expired_set.contains(r.run_id.as_str()))
                    .unwrap_or(true);
                let target_lost = ap.target_id.as_deref().is_some_and(|tid| {
                    runs.get(&ap.run_id)
                        .map(|r| !r.control.has_owned_target(tid))
                        .unwrap_or(true)
                });
                if now >= ap.expires_at_ms || run_inactive || target_lost {
                    ap.status = AgentApprovalStatus::Expired;
                }
            }
        }
        Self::prune_terminal_runs_locked(runs);
        expired_runs
    }

    fn prune_terminal_runs_locked(runs: &mut HashMap<String, RunRecord>) {
        let mut terminal: Vec<(String, u64)> = runs
            .iter()
            .filter(|(_, r)| r.is_terminal())
            .map(|(k, r)| (k.clone(), r.updated_at_ms))
            .collect();
        if terminal.len() <= MAX_RETAINED_TERMINAL_RUNS {
            return;
        }
        terminal.sort_by_key(|(_, ts)| *ts);
        let to_remove = terminal.len() - MAX_RETAINED_TERMINAL_RUNS;
        for (k, _) in terminal.into_iter().take(to_remove) {
            runs.remove(&k);
        }
    }

    fn spawn_idle_reaper(&self) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let runs = Arc::downgrade(&self.runs);
        let approvals = Arc::downgrade(&self.approvals);
        let sessions = Arc::downgrade(&self.sessions);
        let events = self.events.clone();
        let idle_ms = self.idle_ms;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.tick().await;
            loop {
                interval.tick().await;
                let Some(map_arc) = sessions.upgrade() else {
                    break;
                };
                let now = now_epoch_ms();
                let mut expired_keys: HashSet<String> = HashSet::new();
                if let (Some(runs_arc), Some(approvals_arc)) = (runs.upgrade(), approvals.upgrade())
                {
                    let mut runs_map = runs_arc.lock().unwrap();
                    let mut approvals_map = approvals_arc.lock().unwrap();
                    let expired = Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
                    if !expired.is_empty() {
                        events.publish("browser", "browser:automation", None);
                    }
                    expired_keys.extend(expired);
                }
                let expired: Vec<Arc<AutomationSession>> = {
                    let mut map = map_arc.lock().await;
                    let stale_keys: Vec<String> = map
                        .iter()
                        .filter(|(k, s)| {
                            expired_keys.contains(*k)
                                || now.saturating_sub(s.last_used_ms.load(Ordering::Relaxed)) > idle_ms
                        })
                        .map(|(k, _)| k.clone())
                        .collect();
                    stale_keys
                        .into_iter()
                        .filter_map(|k| map.remove(&k))
                        .collect()
                };
                for sess in expired {
                    sess.close().await;
                }
            }
        });
    }

    pub fn manager(&self) -> &AlohaJetManager {
        &self.manager
    }

    pub fn status(&self) -> BrowserAutomationStatus {
        self.manager.status()
    }

    pub fn tools(&self) -> Vec<BrowserToolDescriptor> {
        browser_tool_descriptors()
    }

    pub fn register_run(&self, req: BrowserRunContextRequest) -> CoreResult<()> {
        let run_id = req.run_id.trim().to_string();
        if run_id.is_empty() {
            return Err(CoreError::InvalidPath("runId is required".into()));
        }
        let agent_slug = req
            .agent_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("agent")
            .to_string();
        let room = req
            .cabinet_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let mut allowed_origins = Vec::new();
        for raw in &req.allowed_origins {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let norm = normalize_allowed_origin(trimmed)
                .ok_or_else(|| CoreError::InvalidPath(format!("Invalid allowed origin: {trimmed}")))?;
            if !allowed_origins.contains(&norm) {
                allowed_origins.push(norm);
            }
        }
        allowed_origins.sort();
        let origin_set = if allowed_origins.is_empty() {
            None
        } else {
            Some(allowed_origins.iter().cloned().collect())
        };
        let control = Arc::new(BridgeControlState::new(origin_set));
        let events_cb = self.events.clone();
        let approvals_cb = Arc::clone(&self.approvals);
        let runs_cb = Arc::downgrade(&self.runs);
        control.set_on_targets_changed(Arc::new(move || {
            let now = now_epoch_ms();
            if let Some(runs_arc) = runs_cb.upgrade() {
                let mut runs_map = runs_arc.lock().unwrap();
                let mut approvals_map = approvals_cb.lock().unwrap();
                Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            }
            events_cb.publish("browser", "browser:automation", None);
            events_cb.publish("browser", "browser:tab", None);
        }));

        let now = now_epoch_ms();
        let expires_at_ms = now.saturating_add(resolve_run_ttl_ms());
        let (cancel_tx, _) = watch::channel(1u64);
        {
            let mut runs_map = self.runs.lock().unwrap();
            if let Some(prev) = runs_map.get(&run_id) {
                if !prev.is_terminal() {
                    prev.control.set_revoked();
                    let _ = prev.cancel_tx.send(prev.grant_generation.saturating_add(1));
                }
            }
            runs_map.insert(
                run_id.clone(),
                RunRecord {
                    run_id,
                    agent_slug,
                    room,
                    state: AgentRunState::Active,
                    grant_generation: 1,
                    created_at_ms: now,
                    updated_at_ms: now,
                    expires_at_ms,
                    allowed_origins,
                    control,
                    gate: Arc::new(AsyncMutex::new(())),
                    cancel_tx,
                    in_flight_action: None,
                    last_action: None,
                    dispatched_count: 0,
                    canceled_queued_count: 0,
                    last_error: None,
                    pause_reason: None,
                    reason: None,
                },
            );
            Self::prune_terminal_runs_locked(&mut runs_map);
        }
        self.publish_automation_event();
        Ok(())
    }

    pub fn list_runs_and_approvals(&self) -> AgentRunsResponse {
        let now = now_epoch_ms();
        let (mut runs, mut approvals) = {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let runs: Vec<AgentRunSummary> = runs_map.values().map(RunRecord::to_summary).collect();
            let approvals: Vec<AgentApprovalRequest> = approvals_map.values().cloned().collect();
            (runs, approvals)
        };
        runs.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        approvals.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        AgentRunsResponse { runs, approvals }
    }

    pub fn tab_control_map(&self) -> HashMap<String, AgentTabControlInfo> {
        let now = now_epoch_ms();
        let mut map = HashMap::new();
        let mut runs_map = self.runs.lock().unwrap();
        let mut approvals_map = self.approvals.lock().unwrap();
        Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
        for rec in runs_map.values() {
            if matches!(rec.state, AgentRunState::Active | AgentRunState::Paused) {
                let info = rec.to_tab_control();
                for tid in rec.control.owned_targets_snapshot() {
                    map.insert(tid, info.clone());
                }
            }
        }
        map
    }

    pub async fn release_run(&self, run_id: &str) {
        self.release_run_with_status(run_id, AgentRunState::Completed, None)
            .await;
    }

    pub async fn release_run_with_status(
        &self,
        run_id: &str,
        status: AgentRunState,
        reason: Option<String>,
    ) {
        let target_status = match status {
            AgentRunState::Revoked | AgentRunState::Failed => status,
            _ => AgentRunState::Completed,
        };
        let now = now_epoch_ms();
        let changed = {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            if let Some(rec) = runs_map.get_mut(run_id) {
                if !rec.is_terminal() {
                    rec.state = target_status;
                    rec.reason = reason;
                    rec.pause_reason = None;
                    rec.in_flight_action = None;
                    rec.updated_at_ms = now;
                    rec.grant_generation = rec.grant_generation.saturating_add(1);
                    rec.control.set_revoked();
                    let _ = rec.cancel_tx.send(rec.grant_generation);
                }
                Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
                true
            } else {
                false
            }
        };
        self.close_session(run_id).await;
        if changed {
            self.publish_automation_event();
            self.publish_tab_event();
        }
    }

    pub fn takeover_run(
        &self,
        run_id: &str,
        reason: Option<String>,
    ) -> CoreResult<AgentTakeoverResponse> {
        let now = now_epoch_ms();
        let resp = {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let rec = runs_map
                .get_mut(run_id)
                .ok_or_else(|| CoreError::NotFound(format!("Browser automation run not found: {run_id}")))?;
            if rec.is_terminal() {
                return Err(CoreError::InvalidPath(format!(
                    "Browser automation run is already {:?}",
                    rec.state
                )));
            }
            let already_dispatched = rec
                .in_flight_action
                .clone()
                .or_else(|| rec.last_action.clone());
            // Revoke new actions synchronously before acknowledging success.
            rec.control.set_paused(true);
            rec.state = AgentRunState::Paused;
            rec.pause_reason = reason
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| Some("human_takeover".into()));
            rec.updated_at_ms = now;
            rec.grant_generation = rec.grant_generation.saturating_add(1);
            let _ = rec.cancel_tx.send(rec.grant_generation);
            let canceled_queued = rec.canceled_queued_count;
            let summary = rec.to_summary();
            for ap in approvals_map.values_mut() {
                if ap.run_id == run_id && ap.status == AgentApprovalStatus::Pending {
                    ap.status = AgentApprovalStatus::Expired;
                }
            }
            AgentTakeoverResponse {
                ok: true,
                run: summary,
                revoked_immediately: true,
                canceled_queued,
                already_dispatched,
                fresh_grant_required: true,
            }
        };
        self.publish_automation_event();
        self.publish_tab_event();
        Ok(resp)
    }

    pub async fn stop_run(
        &self,
        run_id: &str,
        reason: Option<String>,
    ) -> CoreResult<AgentTakeoverResponse> {
        let now = now_epoch_ms();
        let resp = {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let rec = runs_map
                .get_mut(run_id)
                .ok_or_else(|| CoreError::NotFound(format!("Browser automation run not found: {run_id}")))?;
            let already_dispatched = rec
                .in_flight_action
                .clone()
                .or_else(|| rec.last_action.clone());
            // Permanently revoke before closing the session.
            rec.control.set_revoked();
            if rec.state != AgentRunState::Revoked {
                rec.state = AgentRunState::Revoked;
                rec.reason = reason
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .or_else(|| Some("user_stopped".into()));
                rec.pause_reason = None;
                rec.in_flight_action = None;
                rec.updated_at_ms = now;
                rec.grant_generation = rec.grant_generation.saturating_add(1);
                let _ = rec.cancel_tx.send(rec.grant_generation);
            }
            let canceled_queued = rec.canceled_queued_count;
            let summary = rec.to_summary();
            for ap in approvals_map.values_mut() {
                if ap.run_id == run_id && ap.status == AgentApprovalStatus::Pending {
                    ap.status = AgentApprovalStatus::Expired;
                }
            }
            AgentTakeoverResponse {
                ok: true,
                run: summary,
                revoked_immediately: true,
                canceled_queued,
                already_dispatched,
                fresh_grant_required: true,
            }
        };
        self.close_session(run_id).await;
        self.publish_automation_event();
        self.publish_tab_event();
        Ok(resp)
    }

    pub fn resume_run(
        &self,
        run_id: &str,
        req: AgentResumeRequest,
    ) -> CoreResult<AgentResumeResponse> {
        let now = now_epoch_ms();
        let resp = {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let rec = runs_map
                .get_mut(run_id)
                .ok_or_else(|| CoreError::NotFound(format!("Browser automation run not found: {run_id}")))?;
            if rec.state != AgentRunState::Paused {
                return Err(CoreError::InvalidPath(format!(
                    "Only paused runs can resume (current state: {:?})",
                    rec.state
                )));
            }
            if let Some(ref expected_tid) = req.expected_target_id {
                let tid = expected_tid.trim();
                if !tid.is_empty() && !rec.control.has_owned_target(tid) {
                    return Err(CoreError::NotFound(
                        "Expected target is no longer owned by this run".into(),
                    ));
                }
            }
            if let Some(ref next_origins_raw) = req.allowed_origins {
                let mut normalized = Vec::new();
                for raw in next_origins_raw {
                    let norm = normalize_allowed_origin(raw).ok_or_else(|| {
                        CoreError::InvalidPath(format!("Invalid allowed origin: {raw}"))
                    })?;
                    if !normalized.contains(&norm) {
                        normalized.push(norm);
                    }
                }
                normalized.sort();
                let set = if normalized.is_empty() {
                    None
                } else {
                    Some(normalized.iter().cloned().collect())
                };
                rec.allowed_origins = normalized;
                rec.control.set_allowed_origins(set);
            }
            if let Some(ref expected_origin) = req.expected_origin {
                let norm = normalize_allowed_origin(expected_origin).ok_or_else(|| {
                    CoreError::InvalidPath(format!("Invalid expected origin: {expected_origin}"))
                })?;
                if !rec.allowed_origins.is_empty() && !rec.allowed_origins.contains(&norm) {
                    return Err(CoreError::PathTraversal(
                        "Expected origin is outside authorized scope".into(),
                    ));
                }
            }
            rec.grant_generation = rec.grant_generation.saturating_add(1);
            rec.control.set_paused(false);
            rec.state = AgentRunState::Active;
            rec.pause_reason = None;
            rec.updated_at_ms = now;
            let grant_generation = rec.grant_generation;
            AgentResumeResponse {
                ok: true,
                run: rec.to_summary(),
                grant_generation,
            }
        };
        self.publish_automation_event();
        self.publish_tab_event();
        Ok(resp)
    }

    pub fn record_human_input_on_target(
        &self,
        target_id: &str,
        kind: Option<String>,
    ) -> AgentHumanInputResponse {
        let tid = target_id.trim();
        let input_kind = kind
            .as_deref()
            .map(str::trim)
            .filter(|s| matches!(*s, "click" | "scroll" | "type" | "navigate"))
            .unwrap_or("input");
        let run_ids: Vec<String> = {
            let runs_map = self.runs.lock().unwrap();
            runs_map
                .values()
                .filter(|r| r.state == AgentRunState::Active && r.control.has_owned_target(tid))
                .map(|r| r.run_id.clone())
                .collect()
        };
        let mut paused_runs = Vec::new();
        let mut canceled_queued = 0u64;
        for rid in run_ids {
            if let Ok(res) = self.takeover_run(&rid, Some(format!("human_input:{input_kind}"))) {
                canceled_queued = canceled_queued.saturating_add(res.canceled_queued);
                paused_runs.push(res.run);
            }
        }
        AgentHumanInputResponse {
            ok: true,
            paused_runs,
            canceled_queued,
        }
    }

    pub fn notify_target_closed(&self, target_id: &str) {
        let tid = target_id.trim();
        if tid.is_empty() {
            return;
        }
        let now = now_epoch_ms();
        let controls: Vec<Arc<BridgeControlState>> = {
            let runs_map = self.runs.lock().unwrap();
            runs_map
                .values()
                .filter(|rec| rec.control.has_owned_target(tid))
                .map(|rec| Arc::clone(&rec.control))
                .collect()
        };
        let mut changed = !controls.is_empty();
        // Drop `runs` lock before invoking `remove_owned_target`, which triggers
        // the `on_targets_changed` callback that locks `runs` and `approvals`.
        for ctrl in controls {
            ctrl.remove_owned_target(tid);
        }
        {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            for ap in approvals_map.values_mut() {
                if ap.status == AgentApprovalStatus::Pending
                    && ap.target_id.as_deref() == Some(tid)
                {
                    ap.status = AgentApprovalStatus::Expired;
                    changed = true;
                }
            }
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
        }
        if changed {
            self.publish_automation_event();
            self.publish_tab_event();
        }
    }

    pub fn create_approval_request(
        &self,
        req: CreateAgentApprovalRequest,
    ) -> CoreResult<AgentApprovalRequest> {
        let run_id = req.run_id.trim();
        if run_id.is_empty() {
            return Err(CoreError::InvalidPath("runId is required".into()));
        }
        let destination_origin = normalize_allowed_origin(&req.url)
            .ok_or_else(|| CoreError::InvalidPath("Approval URL must be http(s)".into()))?;
        let sanitized_url = provenance_url(&req.url);
        let action = sanitize_action_label(&req.action);
        let target_id = req
            .target_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let ttl = req
            .ttl_ms
            .unwrap_or(DEFAULT_APPROVAL_TTL_MS)
            .clamp(MIN_APPROVAL_TTL_MS, MAX_APPROVAL_TTL_MS);
        let now = now_epoch_ms();
        let approval = {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let rec = runs_map
                .get(run_id)
                .ok_or_else(|| CoreError::NotFound(format!("Browser automation run not found: {run_id}")))?;
            if rec.is_terminal() {
                return Err(CoreError::InvalidPath(
                    "Cannot create approval for an inactive run".into(),
                ));
            }
            if let Some(ref tid) = target_id {
                if !rec.control.has_owned_target(tid) {
                    return Err(CoreError::NotFound(
                        "Approval target is not owned by this run".into(),
                    ));
                }
            }
            static NEXT_APPROVAL_SEQ: AtomicU64 = AtomicU64::new(1);
            let seq = NEXT_APPROVAL_SEQ.fetch_add(1, Ordering::Relaxed);
            let ap = AgentApprovalRequest {
                request_id: format!("apr-{now}-{seq}"),
                run_id: rec.run_id.clone(),
                agent_slug: rec.agent_slug.clone(),
                room: rec.room.clone(),
                target_id,
                action,
                destination_origin,
                sanitized_url,
                status: AgentApprovalStatus::Pending,
                created_at_ms: now,
                expires_at_ms: now.saturating_add(ttl),
            };
            approvals_map.insert(ap.request_id.clone(), ap.clone());
            ap
        };
        self.publish_automation_event();
        Ok(approval)
    }

    pub fn decide_approval(
        &self,
        request_id: &str,
        req: DecideAgentApprovalRequest,
    ) -> CoreResult<AgentApprovalRequest> {
        let now = now_epoch_ms();
        let updated = {
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let ap = approvals_map
                .get_mut(request_id)
                .ok_or_else(|| CoreError::NotFound(format!("Approval request not found: {request_id}")))?;
            if ap.status != AgentApprovalStatus::Pending {
                return Err(CoreError::InvalidPath(format!(
                    "Approval request is no longer pending ({:?})",
                    ap.status
                )));
            }
            let rec = runs_map
                .get_mut(&ap.run_id)
                .ok_or_else(|| CoreError::NotFound("Originating run no longer exists".into()))?;
            if rec.is_terminal() {
                ap.status = AgentApprovalStatus::Expired;
                return Err(CoreError::InvalidPath("Originating run is no longer active".into()));
            }
            if req.approve {
                ap.status = AgentApprovalStatus::Approved;
                if !rec.allowed_origins.is_empty()
                    && !rec.allowed_origins.contains(&ap.destination_origin)
                {
                    rec.allowed_origins.push(ap.destination_origin.clone());
                    rec.allowed_origins.sort();
                    rec.control.add_allowed_origin(ap.destination_origin.clone());
                }
                rec.updated_at_ms = now;
            } else {
                ap.status = AgentApprovalStatus::Denied;
            }
            ap.clone()
        };
        self.publish_automation_event();
        Ok(updated)
    }

    pub async fn update_settings(
        &self,
        req: UpdateBrowserAutomationSettingsRequest,
    ) -> CoreResult<BrowserAutomationSettings> {
        self.close_all().await;
        self.manager.update_settings(req).await
    }

    pub async fn close_all(&self) {
        let all: Vec<Arc<AutomationSession>> = {
            let mut map = self.sessions.lock().await;
            map.drain().map(|(_, s)| s).collect()
        };
        for s in all {
            s.close().await;
        }
    }

    async fn close_session(&self, run_id: &str) {
        let removed = self.sessions.lock().await.remove(run_id);
        if let Some(sess) = removed {
            sess.close().await;
        }
    }

    async fn resolve_transport(&self) -> CoreResult<(Arc<dyn BridgeCdpTransport>, Option<String>)> {
        if let Some(mock) = self.override_transport.lock().unwrap().clone() {
            let hidden = self.override_hidden_origin.lock().unwrap().clone();
            return Ok((mock, hidden));
        }
        if self.chromium.cdp_handle_if_running().is_none() {
            let _ = self.chromium.launch(LaunchChromiumRequest::default());
        }
        let cdp = self
            .chromium
            .cdp_handle_if_running()
            .ok_or_else(|| CoreError::Internal("Cabinet Browser is not running".into()))?;
        let transport: Arc<dyn BridgeCdpTransport> = cdp;
        let hidden = self.chromium.default_ui_origin();
        Ok((transport, hidden))
    }

    async fn get_or_create_session(
        &self,
        run_id: &str,
        control: Arc<BridgeControlState>,
    ) -> CoreResult<Arc<AutomationSession>> {
        if let Some(existing) = self.sessions.lock().await.get(run_id).cloned() {
            return Ok(existing);
        }
        if self.sessions.lock().await.len() >= self.max_sessions {
            return Err(CoreError::Internal(
                "Too many browser automation sessions are active".into(),
            ));
        }
        let executable = self.manager.executable().await?;
        let settings = self.manager.read_settings();
        let env_vars = self.manager.child_environment(&settings);
        let (transport, hidden_origin) = self.resolve_transport().await?;
        let created = Arc::new(
            AutomationSession::start(&executable, env_vars, transport, hidden_origin, control)
                .await?,
        );

        let mut map = self.sessions.lock().await;
        if let Some(existing) = map.get(run_id).cloned() {
            drop(map);
            created.close().await;
            return Ok(existing);
        }
        if map.len() >= self.max_sessions {
            drop(map);
            created.close().await;
            return Err(CoreError::Internal(
                "Too many browser automation sessions are active".into(),
            ));
        }
        map.insert(run_id.to_string(), Arc::clone(&created));
        Ok(created)
    }

    pub async fn call(&self, req: BrowserAutomationCallRequest) -> CoreResult<BrowserToolResult> {
        let run_id = req.run_id.trim().to_string();
        let name = req.name.trim().to_string();
        if run_id.is_empty() || name.is_empty() {
            return Err(CoreError::InvalidPath("runId and name are required".into()));
        }
        if !self.manager.read_settings().enabled {
            return Err(CoreError::InvalidPath("Browser automation is disabled".into()));
        }
        let known = browser_tool_descriptors().iter().any(|d| d.name == name);
        if !known {
            return Err(CoreError::InvalidPath(format!("Unknown browser tool: {name}")));
        }

        let (initial_gen, gate, mut cancel_rx, control) = {
            let now = now_epoch_ms();
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let rec = runs_map
                .get(&run_id)
                .ok_or_else(|| CoreError::InvalidPath("Browser automation run is not active".into()))?;
            if rec.state == AgentRunState::Paused {
                return Err(CoreError::InvalidPath(
                    "Browser automation run is paused — human has control".into(),
                ));
            }
            if rec.is_terminal() {
                if rec.reason.as_deref() == Some("expired") {
                    return Err(CoreError::InvalidPath("Browser automation run has expired".into()));
                }
                return Err(CoreError::InvalidPath(format!(
                    "Browser automation run is not active ({:?})",
                    rec.state
                )));
            }
            if let Some(expected_gen) = req.grant_generation {
                if expected_gen != rec.grant_generation {
                    return Err(CoreError::InvalidPath(
                        "Stale browser automation grant rejected".into(),
                    ));
                }
            }
            (
                rec.grant_generation,
                Arc::clone(&rec.gate),
                rec.cancel_tx.subscribe(),
                Arc::clone(&rec.control),
            )
        };

        // Serialize per-run tool calls; queued calls abort cleanly on pause/stop/release.
        let _guard = tokio::select! {
            biased;
            _ = cancel_rx.changed() => {
                if let Some(rec) = self.runs.lock().unwrap().get_mut(&run_id) {
                    rec.canceled_queued_count = rec.canceled_queued_count.saturating_add(1);
                    rec.updated_at_ms = now_epoch_ms();
                }
                self.publish_automation_event();
                return Err(CoreError::InvalidPath("Browser automation action canceled by user control".into()));
            }
            g = gate.lock() => g,
        };

        let ctx = {
            let now = now_epoch_ms();
            let mut runs_map = self.runs.lock().unwrap();
            let mut approvals_map = self.approvals.lock().unwrap();
            Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
            let Some(rec) = runs_map.get_mut(&run_id) else {
                return Err(CoreError::InvalidPath("Browser automation run is not active".into()));
            };
            if rec.state != AgentRunState::Active
                || rec.grant_generation != initial_gen
                || !self.manager.read_settings().enabled
            {
                rec.canceled_queued_count = rec.canceled_queued_count.saturating_add(1);
                rec.updated_at_ms = now;
                drop(runs_map);
                drop(approvals_map);
                self.publish_automation_event();
                return Err(CoreError::InvalidPath("Browser automation action canceled by user control".into()));
            }

            // Pre-dispatch origin scope verification for open/navigate.
            if (name == "browser_tabs"
                && req.arguments.get("action").and_then(Value::as_str) == Some("open"))
                || (name == "browser_navigate"
                    && req.arguments.get("action").and_then(Value::as_str) == Some("goto"))
            {
                if let Some(url) = req.arguments.get("url").and_then(Value::as_str) {
                    let trimmed = url.trim();
                    if !trimmed.is_empty() && trimmed != "about:blank" {
                        let hidden = self.override_hidden_origin.lock().unwrap().clone().or_else(|| self.chromium.default_ui_origin());
                        let norm_dest = normalize_allowed_origin(trimmed);
                        let norm_hidden = hidden.as_deref().and_then(normalize_allowed_origin);
                        if norm_hidden.is_some() && norm_dest == norm_hidden {
                            return Err(CoreError::PathTraversal(
                                "Browser automation cannot access Cabinet's protected surface".into(),
                            ));
                        }
                        if !is_origin_permitted(&rec.allowed_origins, trimmed) {
                            return Err(CoreError::PathTraversal(
                                "Destination origin is outside this run's authorized scope".into(),
                            ));
                        }
                    }
                }
            }

            let action_label = sanitize_action_label(&name);
            rec.in_flight_action = Some(action_label);
            rec.dispatched_count = rec.dispatched_count.saturating_add(1);
            rec.updated_at_ms = now;
            rec.to_legacy_context()
        };
        self.publish_automation_event();

        let result = if is_native_import_tool(&name) {
            self.call_native_import(&ctx, &name, &req.arguments, Arc::clone(&control))
                .await
        } else {
            self.call_aloha(&run_id, &name, &req.arguments, Arc::clone(&control))
                .await
        };

        {
            let mut runs_map = self.runs.lock().unwrap();
            if let Some(rec) = runs_map.get_mut(&run_id) {
                rec.in_flight_action = None;
                rec.last_action = Some(sanitize_action_label(&name));
                rec.updated_at_ms = now_epoch_ms();
                if let Err(ref err) = result {
                    rec.last_error = Some(err.to_string().chars().take(180).collect());
                } else if result.as_ref().ok().and_then(|r| r.is_error) == Some(true) {
                    rec.last_error = Some("Tool returned an error".into());
                } else {
                    rec.last_error = None;
                }
            }
        }
        self.publish_automation_event();
        result
    }

    async fn call_aloha(
        &self,
        run_id: &str,
        name: &str,
        args: &Value,
        control: Arc<BridgeControlState>,
    ) -> CoreResult<BrowserToolResult> {
        let mapped = map_aloha_tool_call(name, args)?;
        let session = self.get_or_create_session(run_id, control).await?;
        session.touch();

        if let Some(ref tid) = mapped.select_tab_id {
            let selected = session
                .call_tool("manage_tabs", json!({ "action": "use", "tab_id": tid }))
                .await;
            match selected {
                Ok(res) if res.is_error == Some(true) => return Ok(res),
                Ok(_) => {}
                Err(err) => {
                    self.close_session(run_id).await;
                    return Err(err);
                }
            }
        }

        match session.call_tool(&mapped.name, mapped.arguments).await {
            Ok(res) => {
                if res.is_error == Some(true) {
                    let msg = extract_result_text(&res).to_lowercase();
                    if msg.contains("could not reach a browser")
                        || msg.contains("connection closed")
                        || msg.contains("browser session unavailable")
                    {
                        self.close_session(run_id).await;
                    }
                }
                Ok(res)
            }
            Err(err) => {
                self.close_session(run_id).await;
                Err(err)
            }
        }
    }

    async fn call_native_import(
        &self,
        ctx: &BrowserRunContext,
        name: &str,
        args: &Value,
        control: Arc<BridgeControlState>,
    ) -> CoreResult<BrowserToolResult> {
        match name {
            "browser_save_page" => self.save_page(ctx, args, control).await,
            "browser_download" => self.download_public_file(ctx, args, false).await,
            "browser_import_pdf" => self.download_public_file(ctx, args, true).await,
            _ => Err(CoreError::InvalidPath(format!(
                "Unknown browser import tool: {name}"
            ))),
        }
    }

    async fn save_page(
        &self,
        ctx: &BrowserRunContext,
        args: &Value,
        control: Arc<BridgeControlState>,
    ) -> CoreResult<BrowserToolResult> {
        let tab_id = args
            .get("tabId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CoreError::InvalidPath("tabId is required".into()))?;
        let dest_raw = args
            .get("destinationDir")
            .and_then(Value::as_str)
            .unwrap_or("");
        let dest_dir = scoped_room_directory(ctx.cabinet_path.as_deref(), dest_raw)?;
        let requested_title = args.get("title").and_then(Value::as_str);

        let read_res = self
            .call_aloha(&ctx.run_id, "browser_read", &json!({ "tabId": tab_id }), control)
            .await?;
        if read_res.is_error == Some(true) {
            return Ok(read_res);
        }
        let raw_text = extract_result_text(&read_res);
        let (filename, markdown, truncated) =
            sanitize_saved_page_markdown(&raw_text, requested_title);
        let virtual_path = format!("{dest_dir}/{filename}");

        let written = write_uploaded_asset_atomic(&self.data_dir, &virtual_path, markdown.as_bytes())?;
        if let Ok(abs) = cabinet_core::path_policy::resolve_content_path(&self.data_dir, &written.path) {
            let _ = self.search.sync_fs_path(&abs);
        }
        self.tree.invalidate();
        self.events.publish("tree", "tree:invalidated", None);

        let payload = json!({
            "virtualPath": written.path,
            "createdPaths": [written.path],
            "truncated": truncated,
        });
        Ok(BrowserToolResult {
            content: vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&payload).unwrap_or_default(),
            })],
            is_error: None,
            structured_content: Some(payload),
        })
    }

    async fn persist_fetched_download(
        &self,
        ctx: &BrowserRunContext,
        dest_dir: &str,
        override_filename: Option<&str>,
        pdf_only: bool,
        convert_to_markdown: bool,
        fetched: PublicDownloadFetched,
    ) -> CoreResult<BrowserToolResult> {
        // Re-check run validity after network I/O so cancelled/expired runs never write files.
        self.ensure_run_active(&ctx.run_id)?;

        let mut filename = clean_download_filename(
            override_filename.unwrap_or(&fetched.suggested_name),
        );
        let mut ext = Path::new(&filename)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_ascii_lowercase()))
            .unwrap_or_default();
        if ext.is_empty() && fetched.mime_type == "application/pdf" {
            filename.push_str(".pdf");
            ext = ".pdf".to_string();
        }
        if !ALLOWED_DOWNLOAD_EXTS.contains(&ext.as_str()) || (pdf_only && ext != ".pdf") {
            return Err(CoreError::InvalidPath(if pdf_only {
                "The URL did not return a PDF".into()
            } else {
                format!(
                    "Unsupported download type: {}",
                    if ext.is_empty() { &fetched.mime_type } else { &ext }
                )
            }));
        }
        if fetched.mime_type.contains("html") {
            return Err(CoreError::InvalidPath(
                "The download returned an HTML page instead of a supported file".into(),
            ));
        }

        let target_vpath = format!("{dest_dir}/{filename}");
        let written = write_uploaded_asset_atomic(&self.data_dir, &target_vpath, &fetched.bytes)?;

        let provenance = json!({
            "sourceUrl": provenance_url(&fetched.source_url),
            "finalUrl": provenance_url(&fetched.final_url),
            "importedAt": Utc::now().to_rfc3339(),
            "sha256": fetched.sha256,
            "bytes": fetched.bytes.len(),
            "mimeType": fetched.mime_type,
        });
        let base_leaf = Path::new(&written.path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("download");
        let meta_parent = written
            .path
            .rsplit_once('/')
            .map(|(p, _)| p)
            .unwrap_or("");
        let meta_vpath = if meta_parent.is_empty() {
            format!(".cabinet-source-{base_leaf}.json")
        } else {
            format!("{meta_parent}/.cabinet-source-{base_leaf}.json")
        };
        let meta_bytes = format!(
            "{}\n",
            serde_json::to_string_pretty(&provenance).unwrap_or_else(|_| "{}".into())
        );
        let meta_written = match write_uploaded_asset_atomic(
            &self.data_dir,
            &meta_vpath,
            meta_bytes.as_bytes(),
        ) {
            Ok(meta) => meta,
            Err(err) => {
                // Avoid leaving an orphaned imported file if provenance persistence fails.
                if let Ok(abs) = cabinet_core::path_policy::resolve_content_path(&self.data_dir, &written.path) {
                    let _ = fs::remove_file(abs);
                }
                return Err(err);
            }
        };

        if self.data_dir.join(".git").is_dir() {
            let commit_msg = format!("Import {}", written.path);
            let commit_paths = vec![written.path.clone(), meta_written.path.clone()];
            if let Err(err) = cabinet_core::git::git_commit(&self.data_dir, &commit_msg, &commit_paths) {
                warn!(path = %written.path, error = %err, "failed to record git history entry for browser import");
            }
        }

        if !DOCUMENT_DOWNLOAD_EXTS.contains(&ext.as_str()) {
            if let Ok(abs) = cabinet_core::path_policy::resolve_content_path(&self.data_dir, &written.path) {
                let _ = self.search.sync_fs_path(&abs);
            }
        }
        self.tree.invalidate();
        self.events.publish("tree", "tree:invalidated", None);

        let mut payload = json!({
            "virtualPath": written.path,
            "sourceUrl": provenance["sourceUrl"],
            "finalUrl": provenance["finalUrl"],
            "bytes": fetched.bytes.len(),
            "mimeType": fetched.mime_type,
            "sha256": fetched.sha256,
            "createdPaths": [written.path, meta_written.path],
        });
        if pdf_only && convert_to_markdown {
            payload["conversionError"] = Value::String(
                "Automatic PDF-to-Markdown conversion is available after opening the PDF in Cabinet"
                    .into(),
            );
        }
        Ok(BrowserToolResult {
            content: vec![json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&payload).unwrap_or_default(),
            })],
            is_error: None,
            structured_content: Some(payload),
        })
    }

    fn ensure_run_active(&self, run_id: &str) -> CoreResult<()> {
        let now = now_epoch_ms();
        let mut runs_map = self.runs.lock().unwrap();
        let mut approvals_map = self.approvals.lock().unwrap();
        Self::reconcile_expiry_locked(&mut runs_map, &mut approvals_map, now);
        let Some(rec) = runs_map.get(run_id) else {
            return Err(CoreError::InvalidPath("Browser automation run is not active".into()));
        };
        if rec.state == AgentRunState::Paused {
            return Err(CoreError::InvalidPath(
                "Browser automation run is paused — human has control".into(),
            ));
        }
        if rec.is_terminal() {
            if rec.reason.as_deref() == Some("expired") {
                return Err(CoreError::InvalidPath("Browser automation run has expired".into()));
            }
            return Err(CoreError::InvalidPath(format!(
                "Browser automation run is not active ({:?})",
                rec.state
            )));
        }
        Ok(())
    }

    async fn download_public_file(
        &self,
        ctx: &BrowserRunContext,
        args: &Value,
        pdf_only: bool,
    ) -> CoreResult<BrowserToolResult> {
        let source_url = args
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CoreError::InvalidPath("url is required".into()))?
            .to_string();
        let dest_raw = args
            .get("destinationDir")
            .and_then(Value::as_str)
            .unwrap_or("");
        let dest_dir = scoped_room_directory(ctx.cabinet_path.as_deref(), dest_raw)?;
        let override_filename = args
            .get("filename")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let convert_to_markdown = args
            .get("convertToMarkdown")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let fetched = tokio::task::spawn_blocking(move || fetch_public_url_ssrf_safe(&source_url))
            .await
            .map_err(|e| CoreError::Internal(format!("Download task failed: {e}")))??;

        self.persist_fetched_download(
            ctx,
            &dest_dir,
            override_filename.as_deref(),
            pdf_only,
            convert_to_markdown,
            fetched,
        )
        .await
    }
}

fn extract_result_text(res: &BrowserToolResult) -> String {
    res.content
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|item| item.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

struct PublicDownloadFetched {
    source_url: String,
    final_url: String,
    bytes: Vec<u8>,
    mime_type: String,
    sha256: String,
    suggested_name: String,
}

#[derive(Default)]
struct ParsedHeaders {
    location: Option<String>,
    content_type: Option<String>,
    content_disposition: Option<String>,
    content_length: Option<usize>,
}

fn parse_last_header_block(raw: &str) -> ParsedHeaders {
    let mut parsed = ParsedHeaders::default();
    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.starts_with("HTTP/") {
            parsed = ParsedHeaders::default();
            continue;
        }
        let Some((name, val)) = trimmed.split_once(':') else {
            continue;
        };
        let key = name.trim().to_ascii_lowercase();
        let value = val.trim().to_string();
        match key.as_str() {
            "location" => parsed.location = Some(value),
            "content-type" => parsed.content_type = Some(value),
            "content-disposition" => parsed.content_disposition = Some(value),
            "content-length" => parsed.content_length = value.parse::<usize>().ok(),
            _ => {}
        }
    }
    parsed
}

fn resolve_redirect_url(base: &str, location: &str) -> CoreResult<String> {
    let loc = location.trim();
    if loc.starts_with("http://") || loc.starts_with("https://") {
        return Ok(loc.to_string());
    }
    let (scheme, rest) = base
        .split_once("://")
        .ok_or_else(|| CoreError::InvalidPath("Download redirected to an unsupported URL".into()))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if loc.starts_with("//") {
        return Ok(format!("{scheme}:{loc}"));
    }
    if loc.starts_with('/') {
        return Ok(format!("{scheme}://{authority}{loc}"));
    }
    let base_path = rest
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .strip_prefix(authority)
        .unwrap_or("/");
    let dir = base_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    Ok(format!("{scheme}://{authority}{dir}/{loc}"))
}

fn fetch_public_url_ssrf_safe(source_url: &str) -> CoreResult<PublicDownloadFetched> {
    let mut current = source_url.trim().to_string();
    validate_public_http_url(&current)?;

    let temp_dir = tempfile::Builder::new()
        .prefix("cabinet-dl-")
        .tempdir()
        .map_err(CoreError::Io)?;

    for hop in 0..=5 {
        let (host, port) = validate_public_http_url(&current)?;
        let pinned_ips = resolve_and_validate_public_url(&current)?;
        let pinned_ip = pinned_ips[0];

        let hdr_path = temp_dir.path().join(format!("hdr-{hop}.txt"));
        let body_path = temp_dir.path().join(format!("body-{hop}.bin"));
        let resolve_arg = format!("{host}:{port}:{pinned_ip}");

        let mut cmd = std::process::Command::new("/usr/bin/curl");
        cmd.args([
            "-sS",
            "--max-redirs",
            "0",
            "--max-time",
            "60",
            "--max-filesize",
            &MAX_DOWNLOAD_BYTES.to_string(),
            "--dump-header",
        ])
        .arg(&hdr_path)
        .arg("--output")
        .arg(&body_path)
        .args(["--user-agent", "Cabinet/1", "--write-out", "%{http_code}"]);
        if host.parse::<std::net::IpAddr>().is_err() {
            cmd.arg("--resolve").arg(&resolve_arg);
        }
        cmd.arg(&current);

        let out = cmd
            .output()
            .map_err(|e| CoreError::Internal(format!("Download request failed: {e}")))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(CoreError::Internal(if stderr.is_empty() {
                "Download request failed".into()
            } else {
                format!("Download request failed: {stderr}")
            }));
        }
        let status: u16 = String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse()
            .unwrap_or(500);
        let raw_headers = fs::read_to_string(&hdr_path).unwrap_or_default();
        let headers = parse_last_header_block(&raw_headers);

        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(loc) = headers.location else {
                return Err(CoreError::InvalidPath("Download redirect limit exceeded".into()));
            };
            if hop == 5 {
                return Err(CoreError::InvalidPath("Download redirect limit exceeded".into()));
            }
            current = resolve_redirect_url(&current, &loc)?;
            validate_public_http_url(&current)?;
            continue;
        }

        if !(200..300).contains(&status) {
            return Err(CoreError::Internal(format!("Download failed ({status})")));
        }
        if headers
            .content_length
            .is_some_and(|len| len > MAX_DOWNLOAD_BYTES)
        {
            return Err(CoreError::InvalidPath("Download exceeds the size limit".into()));
        }
        let meta = fs::metadata(&body_path)?;
        if meta.len() as usize > MAX_DOWNLOAD_BYTES {
            return Err(CoreError::InvalidPath("Download exceeds the size limit".into()));
        }
        let bytes = fs::read(&body_path)?;
        let mime_type = headers
            .content_type
            .as_deref()
            .unwrap_or("application/octet-stream")
            .split(';')
            .next()
            .unwrap_or("application/octet-stream")
            .trim()
            .to_ascii_lowercase();
        let url_leaf = current
            .split(['?', '#'])
            .next()
            .and_then(|s| s.rsplit('/').next())
            .filter(|s| !s.is_empty())
            .unwrap_or("download");
        let suggested = content_disposition_filename(headers.content_disposition.as_deref())
            .unwrap_or_else(|| url_leaf.to_string());
        let sha = sha256_hex(&bytes);

        return Ok(PublicDownloadFetched {
            source_url: source_url.trim().to_string(),
            final_url: current,
            bytes,
            mime_type,
            sha256: sha,
            suggested_name: clean_download_filename(&suggested),
        });
    }

    warn!("unexpected exit from download redirect loop");
    Err(CoreError::InvalidPath("Download redirect limit exceeded".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use cabinet_core::browser::IsolatedCdpEventHandler;
    use tempfile::tempdir;

    struct ScriptedCdp {
        targets: Mutex<Vec<Value>>,
        isolated: Mutex<HashMap<String, IsolatedCdpEventHandler>>,
    }

    impl ScriptedCdp {
        fn new(targets: Vec<Value>) -> Self {
            Self {
                targets: Mutex::new(targets),
                isolated: Mutex::new(HashMap::new()),
            }
        }
    }

    impl BridgeCdpTransport for ScriptedCdp {
        fn send_command<'a>(
            &'a self,
            method: &'a str,
            params: Option<Value>,
            _session_id: Option<&'a str>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CoreResult<Value>> + Send + 'a>>
        {
            let params = params.unwrap_or_else(|| json!({}));
            let res = match method {
                "Target.attachToBrowserTarget" => Ok(json!({ "sessionId": "root-1" })),
                "Target.detachFromTarget" => Ok(json!({})),
                "Target.getTargets" => Ok(json!({ "targetInfos": self.targets.lock().unwrap().clone() })),
                "Target.createTarget" => {
                    let tid = "owned-1".to_string();
                    let url = params.get("url").and_then(Value::as_str).unwrap_or("about:blank");
                    self.targets.lock().unwrap().push(json!({
                        "targetId": tid,
                        "type": "page",
                        "url": url,
                        "title": "Opened Page"
                    }));
                    Ok(json!({ "targetId": tid }))
                }
                "Target.closeTarget" => {
                    let tid = params.get("targetId").and_then(Value::as_str).unwrap_or("");
                    self.targets
                        .lock()
                        .unwrap()
                        .retain(|t| t.get("targetId").and_then(Value::as_str) != Some(tid));
                    Ok(json!({ "success": true }))
                }
                _ => Ok(json!({})),
            };
            Box::pin(async move { res })
        }

        fn claim_isolated_session(
            &self,
            session_id: String,
            handler: IsolatedCdpEventHandler,
        ) -> CoreResult<()> {
            self.isolated.lock().unwrap().insert(session_id, handler);
            Ok(())
        }

        fn release_isolated_session(&self, session_id: &str) {
            self.isolated.lock().unwrap().remove(session_id);
        }
    }

    fn write_mock_alohajet_mcp(path: &Path) {
        let script = r#"#!/usr/bin/env node
if (process.argv.includes("--version")) {
  process.stdout.write("alohajet 0.4.4\n");
  process.exit(0);
}
const rl = require("node:readline").createInterface({ input: process.stdin });
const argCdpIdx = process.argv.indexOf("--cdp");
const cdpUrl = argCdpIdx >= 0 ? process.argv[argCdpIdx + 1] : "";
let ws = null;
let rpcId = 1;
const pending = new Map();

function ensureWs() {
  if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws = new WebSocket(cdpUrl);
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", (e) => reject(new Error("ws error")));
    ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    });
  });
}

function sendCdp(method, params) {
  return new Promise((resolve, reject) => {
    const id = rpcId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

const TOOLS = [
  "manage_tabs", "page_click", "page_type", "page_select",
  "get_text", "page_navigate", "page_press_keys", "page_wait_for"
].map((name) => ({ name, description: name, inputSchema: { type: "object" } }));

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
  try {
    if (req.method === "initialize") return respond({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock-alohajet", version: "0.4.4" } });
    if (req.method === "notifications/initialized") return;
    if (req.method === "tools/list") return respond({ tools: TOOLS });
    if (req.method === "tools/call") {
      await ensureWs();
      const { name, arguments: args = {} } = req.params || {};
      if (name === "manage_tabs") {
        if (args.action === "list") {
          const targets = await sendCdp("Target.getTargets", {});
          return respond({ content: [{ type: "text", text: JSON.stringify(targets.targetInfos) }] });
        }
        if (args.action === "open") {
          const created = await sendCdp("Target.createTarget", { url: args.url });
          return respond({ content: [{ type: "text", text: JSON.stringify(created) }] });
        }
        if (args.action === "close") {
          await sendCdp("Target.closeTarget", { targetId: args.tab_id });
          return respond({ content: [{ type: "text", text: "closed" }] });
        }
        if (args.action === "use") {
          return respond({ content: [{ type: "text", text: "selected" }] });
        }
        if (args.action === "read") {
          return respond({
            content: [{
              type: "text",
              text: 'Tab: "Mock Page"\nURL: https://example.org/doc?a=1\n<untrusted_page_markdown>\n<interactive_page_markdown>\n# Mock Heading {aloha-id="h1"}\nBody text\n</interactive_page_markdown>\n</untrusted_page_markdown>'
            }]
          });
        }
      }
      return respond({ content: [{ type: "text", text: "ok" }] });
    }
  } catch (err) {
    respond({ content: [{ type: "text", text: err.message }], isError: true });
  }
});
"#;
        fs::write(path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[tokio::test]
    async fn automation_service_runs_mcp_over_loopback_bridge_and_blocks_ssrf_downloads() {
        let tmp = tempdir().unwrap();
        let data_dir = tmp.path().join("cabinet");
        fs::create_dir_all(data_dir.join("research")).unwrap();

        let mock_bin = tmp.path().join("mock-alohajet-mcp.js");
        write_mock_alohajet_mcp(&mock_bin);

        let settings_path = data_dir.join(".devin/browser-automation.json");
        let mgr = AlohaJetManager::with_paths(
            "darwin".into(),
            "arm64".into(),
            tmp.path().join("alohajet"),
            settings_path,
            Some(mock_bin),
            None,
        );
        mgr.update_settings(UpdateBrowserAutomationSettingsRequest {
            enabled: Some(true),
            max_observation_tokens: Some(8000),
            compact_tools: Some(false),
        })
        .await
        .unwrap();

        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let tree = TreeCache::new(data_dir.clone());
        let events = EventBus::new(32);
        let chromium = ChromiumHostManager::from_env(&data_dir);
        let transport: Arc<dyn BridgeCdpTransport> = Arc::new(ScriptedCdp::new(vec![
            json!({ "targetId": "user-1", "type": "page", "url": "https://example.com/" }),
            json!({ "targetId": "hidden-ui", "type": "page", "url": "http://127.0.0.1:3002/home" }),
        ]));

        let svc = BrowserAutomationService::with_test_transport(
            mgr,
            chromium,
            data_dir.clone(),
            search,
            tree,
            events,
            transport,
            Some("http://127.0.0.1:3002".into()),
            600_000,
        );

        svc.register_run(BrowserRunContextRequest {
            run_id: "run-1".into(),
            agent_slug: Some("researcher".into()),
            cabinet_path: Some("research".into()),
            allowed_origins: Vec::new(),
        })
        .unwrap();

        // List tabs excludes user tabs and hidden-ui until an owned tab is created
        let listed = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        let text = extract_result_text(&listed);
        assert!(!text.contains("user-1"));
        assert!(!text.contains("hidden-ui"));

        // Refuses to close pre-existing user tab via bridge
        let close_user = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "close", "tabId": "user-1" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        assert_eq!(close_user.is_error, Some(true));

        // Open an owned tab, list shows only owned-1, save_page works on owned-1, close owned-1 works
        let opened = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "open", "url": "https://example.org" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        assert!(extract_result_text(&opened).contains("owned-1"));

        let listed_after = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        let text_after = extract_result_text(&listed_after);
        assert!(text_after.contains("owned-1"));
        assert!(!text_after.contains("user-1"));
        assert!(!text_after.contains("hidden-ui"));

        // Second run cannot see or close run-1's owned tab
        svc.register_run(BrowserRunContextRequest {
            run_id: "run-2".into(),
            agent_slug: Some("other".into()),
            cabinet_path: Some("research".into()),
            allowed_origins: Vec::new(),
        })
        .unwrap();
        let run2_list = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-2".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        assert!(!extract_result_text(&run2_list).contains("owned-1"));
        let run2_close = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-2".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "close", "tabId": "owned-1" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        assert_eq!(run2_close.is_error, Some(true));
        svc.release_run("run-2").await;

        // browser_save_page writes sanitized markdown inside scoped room dir
        let saved = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_save_page".into(),
                arguments: json!({ "tabId": "owned-1", "destinationDir": "clips" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        let vpath = saved.structured_content.as_ref().unwrap()["virtualPath"]
            .as_str()
            .unwrap();
        assert_eq!(vpath, "research/clips/Mock Page.md");
        let saved_md = fs::read_to_string(data_dir.join(vpath)).unwrap();
        assert!(saved_md.contains("# Mock Heading"));
        assert!(!saved_md.contains("aloha-id"));

        let closed = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "close", "tabId": "owned-1" }),
                grant_generation: None,
            })
            .await
            .unwrap();
        assert_ne!(closed.is_error, Some(true));

        // SSRF check blocks private/loopback/metadata/file URLs before curl runs
        for bad_url in [
            "http://127.0.0.1:8080/secret.pdf",
            "http://169.254.169.254/latest/meta-data/",
            "file:///etc/passwd",
        ] {
            let res = svc
                .call(BrowserAutomationCallRequest {
                    run_id: "run-1".into(),
                    name: "browser_download".into(),
                    arguments: json!({ "url": bad_url, "destinationDir": "clips" }),
                    grant_generation: None,
                })
                .await;
            assert!(res.is_err(), "expected SSRF rejection for {bad_url}");
        }

        // Hidden or escaping destinationDir fails
        let bad_dest = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_download".into(),
                arguments: json!({
                    "url": "https://example.com/report.pdf",
                    "destinationDir": "../outside"
                }),
                grant_generation: None,
            })
            .await;
        assert!(bad_dest.is_err());

        svc.release_run("run-1").await;

        // Released run cannot invoke tools afterward
        let after_release = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
                grant_generation: None,
            })
            .await;
        assert!(after_release.is_err(), "expected released run to be rejected");

        // Expired run is rejected and marked Failed (reason = "expired")
        svc.register_run(BrowserRunContextRequest {
            run_id: "run-expired".into(),
            agent_slug: Some("researcher".into()),
            cabinet_path: Some("research".into()),
            allowed_origins: Vec::new(),
        })
        .unwrap();
        svc.runs.lock().unwrap().get_mut("run-expired").unwrap().expires_at_ms =
            now_epoch_ms().saturating_sub(1);
        let expired_res = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-expired".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
                grant_generation: None,
            })
            .await;
        assert!(
            expired_res.is_err_and(|e| e.to_string().contains("expired")),
            "expected expired run rejection"
        );
        assert_eq!(
            svc.runs.lock().unwrap().get("run-expired").unwrap().state,
            AgentRunState::Failed
        );
    }

    #[tokio::test]
    async fn pdf_import_records_history_and_leaves_no_partial_files_on_cancel_or_error() {
        let tmp = tempdir().unwrap();
        let data_dir = tmp.path().join("cabinet");
        let imports_dir = data_dir.join("research/imports");
        fs::create_dir_all(&imports_dir).unwrap();

        // Initialize isolated git repository for history verification
        let run_git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .arg("-C")
                .arg(&data_dir)
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&["init"]);
        run_git(&["config", "user.name", "Cabinet Test"]);
        run_git(&["config", "user.email", "test@example.invalid"]);
        fs::write(data_dir.join("research/index.md"), "# Research\n").unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-m", "init"]);

        let mgr = AlohaJetManager::with_paths(
            "darwin".into(),
            "arm64".into(),
            tmp.path().join("alohajet"),
            data_dir.join(".devin/browser-automation.json"),
            None,
            None,
        );
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let tree = TreeCache::new(data_dir.clone());
        let events = EventBus::new(16);
        let chromium = ChromiumHostManager::from_env(&data_dir);
        let transport: Arc<dyn BridgeCdpTransport> = Arc::new(ScriptedCdp::new(vec![]));
        let svc = BrowserAutomationService::with_test_transport(
            mgr,
            chromium,
            data_dir.clone(),
            search,
            tree,
            events,
            transport,
            None,
            600_000,
        );

        let pdf_bytes = b"%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n".to_vec();
        let make_fetched = |name: &str| PublicDownloadFetched {
            source_url: format!("https://example.org/{name}?token=secret"),
            final_url: format!("https://example.org/{name}"),
            bytes: pdf_bytes.clone(),
            mime_type: "application/pdf".into(),
            sha256: sha256_hex(&pdf_bytes),
            suggested_name: name.into(),
        };

        // 1. Cancelled/unregistered run writes zero files
        let inactive_ctx = BrowserRunContext {
            run_id: "cancelled-run".into(),
            agent_slug: "researcher".into(),
            cabinet_path: Some("research".into()),
            expires_at_ms: now_epoch_ms().saturating_add(60_000),
        };
        let cancel_err = svc
            .persist_fetched_download(
                &inactive_ctx,
                "research/imports",
                Some("cancelled.pdf"),
                true,
                false,
                make_fetched("cancelled.pdf"),
            )
            .await;
        assert!(cancel_err.is_err());
        assert!(fs::read_dir(&imports_dir).unwrap().next().is_none());

        // 2. Active run commits PDF + provenance JSON and records exactly 1 history entry
        svc.register_run(BrowserRunContextRequest {
            run_id: "pdf-run".into(),
            agent_slug: Some("researcher".into()),
            cabinet_path: Some("research".into()),
            allowed_origins: Vec::new(),
        })
        .unwrap();
        let active_ctx = svc
            .runs
            .lock()
            .unwrap()
            .get("pdf-run")
            .unwrap()
            .to_legacy_context();
        let imported = svc
            .persist_fetched_download(
                &active_ctx,
                "research/imports",
                Some("fixture.pdf"),
                true,
                false,
                make_fetched("fixture.pdf"),
            )
            .await
            .unwrap();
        let vpath = imported.structured_content.as_ref().unwrap()["virtualPath"]
            .as_str()
            .unwrap();
        assert_eq!(vpath, "research/imports/fixture.pdf");
        assert!(data_dir.join(vpath).is_file());
        let commits = cabinet_core::git::git_log(&data_dir, Some(vpath), 10).unwrap();
        assert_eq!(commits.len(), 1, "expected 1 git history entry for imported PDF");
        let meta_raw = fs::read_to_string(data_dir.join("research/imports/.cabinet-source-fixture.pdf.json")).unwrap();
        assert!(!meta_raw.contains("token=secret"), "provenance must strip query strings");

        // 3. Failed write (read-only destination dir) leaves zero partial or temp files
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let ro_dir = data_dir.join("research/readonly");
            fs::create_dir_all(&ro_dir).unwrap();
            let mut perms = fs::metadata(&ro_dir).unwrap().permissions();
            perms.set_mode(0o555);
            fs::set_permissions(&ro_dir, perms).unwrap();
            let ro_res = svc
                .persist_fetched_download(
                    &active_ctx,
                    "research/readonly",
                    Some("should-fail.pdf"),
                    true,
                    false,
                    make_fetched("should-fail.pdf"),
                )
                .await;
            let mut restore = fs::metadata(&ro_dir).unwrap().permissions();
            restore.set_mode(0o755);
            fs::set_permissions(&ro_dir, restore).unwrap();
            assert!(ro_res.is_err(), "expected write failure on read-only directory");
            assert!(
                fs::read_dir(&ro_dir).unwrap().next().is_none(),
                "read-only write failure must leave zero partial or temp files"
            );
        }

        svc.release_run("pdf-run").await;
    }

    #[tokio::test]
    async fn a1_takeover_stop_resume_queued_cancel_approvals_and_secret_hygiene() {
        let tmp = tempdir().unwrap();
        let data_dir = tmp.path().join("cabinet");
        fs::create_dir_all(data_dir.join("research")).unwrap();

        let mock_bin = tmp.path().join("mock-alohajet-a1.js");
        write_mock_alohajet_mcp(&mock_bin);

        let settings_path = data_dir.join(".devin/browser-automation.json");
        let mgr = AlohaJetManager::with_paths(
            "darwin".into(),
            "arm64".into(),
            tmp.path().join("alohajet"),
            settings_path,
            Some(mock_bin.clone()),
            None,
        );
        mgr.update_settings(UpdateBrowserAutomationSettingsRequest {
            enabled: Some(true),
            max_observation_tokens: None,
            compact_tools: None,
        })
        .await
        .unwrap();

        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let tree = TreeCache::new(data_dir.clone());
        let events = EventBus::new(32);
        let chromium = ChromiumHostManager::from_env(&data_dir);
        let transport: Arc<dyn BridgeCdpTransport> = Arc::new(ScriptedCdp::new(vec![]));
        let svc = BrowserAutomationService::with_test_transport(
            mgr,
            chromium,
            data_dir,
            search,
            tree,
            events,
            transport,
            Some("http://127.0.0.1:3002".into()),
            600_000,
        );

        // Register two scoped runs
        svc.register_run(BrowserRunContextRequest {
            run_id: "run-a".into(),
            agent_slug: Some("researcher".into()),
            cabinet_path: Some("research".into()),
            allowed_origins: vec!["https://example.org".into()],
        })
        .unwrap();
        svc.register_run(BrowserRunContextRequest {
            run_id: "run-b".into(),
            agent_slug: Some("summarizer".into()),
            cabinet_path: Some("notes".into()),
            allowed_origins: vec!["https://docs.example.net".into()],
        })
        .unwrap();

        // Unauthorized navigation on run-a is blocked before dispatch
        let unauth_nav = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-a".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "open", "url": "https://other.example.com/" }),
                grant_generation: Some(1),
            })
            .await;
        assert!(unauth_nav.is_err());

        // Authorized open succeeds and attaches run-a control to target
        let open_res = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-a".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "open", "url": "https://example.org/page" }),
                grant_generation: Some(1),
            })
            .await
            .unwrap();
        assert!(extract_result_text(&open_res).contains("owned-1"));
        let ctrl_map = svc.tab_control_map();
        assert_eq!(ctrl_map["owned-1"].run_id, "run-a");
        assert_eq!(ctrl_map["owned-1"].state, AgentRunState::Active);

        // Secret hygiene: typed password must never appear in run summary or last_action
        let _ = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-a".into(),
                name: "browser_type".into(),
                arguments: json!({ "tabId": "owned-1", "alohaId": "pw", "text": "ULTRA_SECRET_PW_123" }),
                grant_generation: Some(1),
            })
            .await
            .unwrap();
        let snapshot_json = serde_json::to_string(&svc.list_runs_and_approvals()).unwrap();
        assert!(!snapshot_json.contains("ULTRA_SECRET_PW_123"));

        // Queued action cancels immediately on human takeover without dispatching
        let gate_arc = Arc::clone(&svc.runs.lock().unwrap().get("run-a").unwrap().gate);
        let held_gate = gate_arc.lock().await;
        let svc_q = svc.clone();
        let queued = tokio::spawn(async move {
            svc_q
                .call(BrowserAutomationCallRequest {
                    run_id: "run-a".into(),
                    name: "browser_tabs".into(),
                    arguments: json!({ "action": "list" }),
                    grant_generation: Some(1),
                })
                .await
        });
        tokio::time::sleep(Duration::from_millis(40)).await;
        let human = svc.record_human_input_on_target("owned-1", Some("click".into()));
        assert_eq!(human.paused_runs.len(), 1);
        assert_eq!(human.paused_runs[0].state, AgentRunState::Paused);
        drop(held_gate);
        let q_res = queued.await.unwrap();
        assert!(q_res.is_err_and(|e| e.to_string().contains("canceled")));

        // Stale grant generation rejected after explicit resume
        let resumed = svc
            .resume_run(
                "run-a",
                AgentResumeRequest {
                    expected_target_id: Some("owned-1".into()),
                    expected_origin: Some("https://example.org".into()),
                    allowed_origins: None,
                },
            )
            .unwrap();
        assert!(resumed.grant_generation > 1);
        let stale_err = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-a".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
                grant_generation: Some(1),
            })
            .await;
        assert!(stale_err.is_err_and(|e| e.to_string().contains("Stale")));

        // Two distinct pending approvals; approving run-a's does NOT grant run-b
        let ap1 = svc
            .create_approval_request(CreateAgentApprovalRequest {
                run_id: "run-a".into(),
                target_id: Some("owned-1".into()),
                action: "browser_navigate".into(),
                url: "https://approved.example.com/path?access_token=SECRET_TOK#frag".into(),
                ttl_ms: Some(60_000),
            })
            .unwrap();
        let ap2 = svc
            .create_approval_request(CreateAgentApprovalRequest {
                run_id: "run-b".into(),
                target_id: None,
                action: "browser_navigate".into(),
                url: "https://other.example.com/".into(),
                ttl_ms: Some(60_000),
            })
            .unwrap();
        assert_ne!(ap1.request_id, ap2.request_id);
        assert!(!ap1.sanitized_url.contains("SECRET_TOK"));
        assert!(!ap1.sanitized_url.contains("#frag"));
        let decided = svc
            .decide_approval(&ap1.request_id, DecideAgentApprovalRequest { approve: true, reason: None })
            .unwrap();
        assert_eq!(decided.status, AgentApprovalStatus::Approved);
        assert!(
            svc.runs
                .lock()
                .unwrap()
                .get("run-a")
                .unwrap()
                .allowed_origins
                .contains(&"https://approved.example.com".to_string())
        );
        assert!(
            !svc.runs
                .lock()
                .unwrap()
                .get("run-b")
                .unwrap()
                .allowed_origins
                .contains(&"https://approved.example.com".to_string())
        );

        // Closing target removes ownership and expires linked pending approval
        let ap3 = svc
            .create_approval_request(CreateAgentApprovalRequest {
                run_id: "run-a".into(),
                target_id: Some("owned-1".into()),
                action: "browser_navigate".into(),
                url: "https://third.example.com/".into(),
                ttl_ms: Some(60_000),
            })
            .unwrap();
        svc.notify_target_closed("owned-1");
        assert!(svc.tab_control_map().is_empty());
        assert_eq!(
            svc.approvals.lock().unwrap().get(&ap3.request_id).unwrap().status,
            AgentApprovalStatus::Expired
        );

        // Stop permanently revokes run-a and refuses resume; also expires run-b's approval on stop
        let stopped = svc.stop_run("run-a", Some("user_stopped".into())).await.unwrap();
        assert_eq!(stopped.run.state, AgentRunState::Revoked);
        assert!(svc.resume_run("run-a", AgentResumeRequest::default()).is_err());

        svc.stop_run("run-b", Some("user_stopped".into())).await.unwrap();
        assert_eq!(
            svc.approvals.lock().unwrap().get(&ap2.request_id).unwrap().status,
            AgentApprovalStatus::Expired
        );
    }
}
