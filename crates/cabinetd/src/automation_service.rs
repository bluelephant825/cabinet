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
use tokio::sync::Mutex as AsyncMutex;
use tracing::warn;

use cabinet_core::assets::write_uploaded_asset_atomic;
use cabinet_core::automation::{
    AlohaJetManager, BrowserAutomationCallRequest, BrowserAutomationSettings,
    BrowserAutomationStatus, BrowserRunContextRequest, BrowserToolDescriptor, BrowserToolResult,
    UpdateBrowserAutomationSettingsRequest, browser_tool_descriptors, clean_download_filename,
    content_disposition_filename, is_native_import_tool, map_aloha_tool_call, provenance_url,
    sanitize_saved_page_markdown, scoped_room_directory, sha256_hex,
};
use cabinet_core::browser::{BridgeCdpTransport, ChromiumHostManager, LaunchChromiumRequest};
use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::events::EventBus;
use cabinet_core::search::SearchEngine;
use cabinet_core::ssrf::{resolve_and_validate_public_url, validate_public_http_url};
use cabinet_core::tree::TreeCache;

use crate::cdp_bridge::{CdpBridge, CdpBridgeHandle};

const DEFAULT_MAX_SESSIONS: usize = 8;
const DEFAULT_IDLE_MS: u64 = 10 * 60 * 1000;
const DEFAULT_RUN_TTL_MS: u64 = 30 * 60 * 1000;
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
    ) -> CoreResult<Self> {
        let bridge = CdpBridge::start(transport, hidden_origin).await?;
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
    contexts: Arc<Mutex<HashMap<String, BrowserRunContext>>>,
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
            contexts: Arc::new(Mutex::new(HashMap::new())),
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
        let svc = Self {
            manager,
            chromium,
            data_dir,
            search,
            tree,
            events,
            contexts: Arc::new(Mutex::new(HashMap::new())),
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
            override_transport: Arc::new(Mutex::new(Some(transport))),
            override_hidden_origin: Arc::new(Mutex::new(hidden_origin)),
            max_sessions: DEFAULT_MAX_SESSIONS,
            idle_ms,
        };
        svc
    }

    fn spawn_idle_reaper(&self) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let contexts = Arc::downgrade(&self.contexts);
        let sessions = Arc::downgrade(&self.sessions);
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
                if let Some(ctx_arc) = contexts.upgrade() {
                    let mut ctx_map = ctx_arc.lock().unwrap();
                    let ttl_expired: Vec<String> = ctx_map
                        .iter()
                        .filter(|(_, c)| now >= c.expires_at_ms)
                        .map(|(k, _)| k.clone())
                        .collect();
                    for k in ttl_expired {
                        ctx_map.remove(&k);
                        expired_keys.insert(k);
                    }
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
        let cabinet_path = req
            .cabinet_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let expires_at_ms = now_epoch_ms().saturating_add(resolve_run_ttl_ms());
        self.contexts.lock().unwrap().insert(
            run_id.clone(),
            BrowserRunContext {
                run_id,
                agent_slug,
                cabinet_path,
                expires_at_ms,
            },
        );
        Ok(())
    }

    pub async fn release_run(&self, run_id: &str) {
        self.contexts.lock().unwrap().remove(run_id);
        self.close_session(run_id).await;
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

    async fn get_or_create_session(&self, run_id: &str) -> CoreResult<Arc<AutomationSession>> {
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
            AutomationSession::start(&executable, env_vars, transport, hidden_origin).await?,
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
        let ctx = {
            let ctx = self
                .contexts
                .lock()
                .unwrap()
                .get(&run_id)
                .cloned()
                .ok_or_else(|| CoreError::InvalidPath("Browser automation run is not active".into()))?;
            if now_epoch_ms() >= ctx.expires_at_ms {
                self.contexts.lock().unwrap().remove(&run_id);
                self.close_session(&run_id).await;
                return Err(CoreError::InvalidPath("Browser automation run has expired".into()));
            }
            ctx
        };
        if !self.manager.read_settings().enabled {
            return Err(CoreError::InvalidPath("Browser automation is disabled".into()));
        }
        let known = browser_tool_descriptors().iter().any(|d| d.name == name);
        if !known {
            return Err(CoreError::InvalidPath(format!("Unknown browser tool: {name}")));
        }

        if is_native_import_tool(&name) {
            return self.call_native_import(&ctx, &name, &req.arguments).await;
        }
        self.call_aloha(&run_id, &name, &req.arguments).await
    }

    async fn call_aloha(
        &self,
        run_id: &str,
        name: &str,
        args: &Value,
    ) -> CoreResult<BrowserToolResult> {
        let mapped = map_aloha_tool_call(name, args)?;
        let session = self.get_or_create_session(run_id).await?;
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
    ) -> CoreResult<BrowserToolResult> {
        match name {
            "browser_save_page" => self.save_page(ctx, args).await,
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
            .call_aloha(&ctx.run_id, "browser_read", &json!({ "tabId": tab_id }))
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
        let mut map = self.contexts.lock().unwrap();
        let Some(ctx) = map.get(run_id) else {
            return Err(CoreError::InvalidPath("Browser automation run is not active".into()));
        };
        if now >= ctx.expires_at_ms {
            map.remove(run_id);
            return Err(CoreError::InvalidPath("Browser automation run has expired".into()));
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
        })
        .unwrap();

        // List tabs excludes user tabs and hidden-ui until an owned tab is created
        let listed = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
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
            })
            .await
            .unwrap();
        assert!(extract_result_text(&opened).contains("owned-1"));

        let listed_after = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-1".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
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
        })
        .unwrap();
        let run2_list = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-2".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
            })
            .await
            .unwrap();
        assert!(!extract_result_text(&run2_list).contains("owned-1"));
        let run2_close = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-2".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "close", "tabId": "owned-1" }),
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
            })
            .await;
        assert!(after_release.is_err(), "expected released run to be rejected");

        // Expired run is rejected and evicted
        svc.contexts.lock().unwrap().insert(
            "run-expired".into(),
            BrowserRunContext {
                run_id: "run-expired".into(),
                agent_slug: "researcher".into(),
                cabinet_path: Some("research".into()),
                expires_at_ms: now_epoch_ms().saturating_sub(1),
            },
        );
        let expired_res = svc
            .call(BrowserAutomationCallRequest {
                run_id: "run-expired".into(),
                name: "browser_tabs".into(),
                arguments: json!({ "action": "list" }),
            })
            .await;
        assert!(
            expired_res.is_err_and(|e| e.to_string().contains("expired")),
            "expected expired run rejection"
        );
        assert!(!svc.contexts.lock().unwrap().contains_key("run-expired"));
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
        })
        .unwrap();
        let active_ctx = svc.contexts.lock().unwrap().get("pdf-run").unwrap().clone();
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
}
