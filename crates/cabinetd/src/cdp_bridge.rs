use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::ws::{CloseFrame, Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use cabinet_core::automation::{new_bridge_capability, normalize_allowed_origin};
use cabinet_core::browser::{
    BridgeCdpTransport, is_allowed_bridge_cdp_method, validate_tab_url,
};
use cabinet_core::cdp::CdpEventMessage;
use cabinet_core::config::constant_time_eq;
use cabinet_core::error::{CoreError, CoreResult};

/// Shared control & scope state owned by the trusted daemon service and
/// checked synchronously inside the CDP bridge before every command or event.
pub struct BridgeControlState {
    paused: AtomicBool,
    revoked: AtomicBool,
    owned_targets: Mutex<HashSet<String>>,
    origin_violated_targets: Mutex<HashSet<String>>,
    allowed_origins: Mutex<Option<HashSet<String>>>,
    on_targets_changed: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Default for BridgeControlState {
    fn default() -> Self {
        Self::new(None)
    }
}

impl BridgeControlState {
    pub fn new(allowed_origins: Option<HashSet<String>>) -> Self {
        Self {
            paused: AtomicBool::new(false),
            revoked: AtomicBool::new(false),
            owned_targets: Mutex::new(HashSet::new()),
            origin_violated_targets: Mutex::new(HashSet::new()),
            allowed_origins: Mutex::new(allowed_origins),
            on_targets_changed: Mutex::new(None),
        }
    }

    pub fn set_on_targets_changed(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        *self.on_targets_changed.lock().unwrap() = Some(cb);
    }

    fn notify_targets_changed(&self) {
        let cb = self.on_targets_changed.lock().unwrap().clone();
        if let Some(cb) = cb {
            cb();
        }
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn set_revoked(&self) {
        self.revoked.store(true, Ordering::SeqCst);
    }

    pub fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::SeqCst)
    }

    pub fn is_blocked(&self) -> Option<&'static str> {
        if self.revoked.load(Ordering::SeqCst) {
            return Some("Browser automation run has been revoked");
        }
        if self.paused.load(Ordering::SeqCst) {
            return Some("Browser automation run is paused — human has control");
        }
        None
    }

    pub fn owned_targets_snapshot(&self) -> Vec<String> {
        let mut out: Vec<String> = self.owned_targets.lock().unwrap().iter().cloned().collect();
        out.sort();
        out
    }

    pub fn has_owned_target(&self, target_id: &str) -> bool {
        self.owned_targets.lock().unwrap().contains(target_id)
    }

    pub fn record_owned_target(&self, target_id: &str) {
        let inserted = self
            .owned_targets
            .lock()
            .unwrap()
            .insert(target_id.to_string());
        if inserted {
            self.notify_targets_changed();
        }
    }

    pub fn remove_owned_target(&self, target_id: &str) {
        let removed = self.owned_targets.lock().unwrap().remove(target_id);
        self.origin_violated_targets.lock().unwrap().remove(target_id);
        if removed {
            self.notify_targets_changed();
        }
    }

    pub fn set_allowed_origins(&self, origins: Option<HashSet<String>>) {
        *self.allowed_origins.lock().unwrap() = origins;
    }

    pub fn add_allowed_origin(&self, origin: String) {
        let mut guard = self.allowed_origins.lock().unwrap();
        if let Some(ref mut set) = *guard {
            set.insert(origin);
        }
    }

    pub fn allowed_origins_snapshot(&self) -> Vec<String> {
        match &*self.allowed_origins.lock().unwrap() {
            None => Vec::new(),
            Some(set) => {
                let mut out: Vec<String> = set.iter().cloned().collect();
                out.sort();
                out
            }
        }
    }

    pub fn is_origin_allowed(&self, raw_url: &str) -> bool {
        let guard = self.allowed_origins.lock().unwrap();
        let Some(ref set) = *guard else {
            return true;
        };
        let Some(origin) = normalize_allowed_origin(raw_url) else {
            return false;
        };
        set.contains(&origin)
    }

    pub fn mark_origin_violated(&self, target_id: &str) {
        let inserted = self
            .origin_violated_targets
            .lock()
            .unwrap()
            .insert(target_id.to_string());
        if inserted {
            self.notify_targets_changed();
        }
    }

    pub fn clear_origin_violated(&self, target_id: &str) {
        self.origin_violated_targets.lock().unwrap().remove(target_id);
    }

    pub fn is_origin_violated(&self, target_id: &str) -> bool {
        self.origin_violated_targets
            .lock()
            .unwrap()
            .contains(target_id)
    }
}

#[derive(Clone)]
struct BridgeServerState {
    capability: String,
    transport: Arc<dyn BridgeCdpTransport>,
    hidden_origin: Option<String>,
    control: Arc<BridgeControlState>,
    shutdown_rx: watch::Receiver<bool>,
}

pub struct CdpBridgeHandle {
    endpoint: String,
    shutdown_tx: Mutex<Option<watch::Sender<bool>>>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl CdpBridgeHandle {
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub async fn close(&self) {
        if let Some(tx) = self.shutdown_tx.lock().unwrap().take() {
            let _ = tx.send(true);
        }
        let handle = self.task.lock().unwrap().take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }
}

impl Drop for CdpBridgeHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.lock().unwrap().take() {
            let _ = tx.send(true);
        }
        if let Some(handle) = self.task.lock().unwrap().take() {
            handle.abort();
        }
    }
}

pub struct CdpBridge;

impl CdpBridge {
    /// Start an isolated loopback WebSocket CDP capability bridge bound strictly to `127.0.0.1:0`.
    /// Exposes only `GET /{capability}` with no `/json/version` discovery routes.
    pub async fn start(
        transport: Arc<dyn BridgeCdpTransport>,
        hidden_origin: Option<String>,
    ) -> CoreResult<CdpBridgeHandle> {
        Self::start_with_control(transport, hidden_origin, Arc::new(BridgeControlState::default()))
            .await
    }

    pub async fn start_with_control(
        transport: Arc<dyn BridgeCdpTransport>,
        hidden_origin: Option<String>,
        control: Arc<BridgeControlState>,
    ) -> CoreResult<CdpBridgeHandle> {
        let capability = new_bridge_capability();
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| CoreError::Internal(format!("Failed to bind CDP bridge: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| CoreError::Internal(format!("Failed to read bridge address: {e}")))?
            .port();
        let endpoint = format!("ws://127.0.0.1:{port}/{capability}");

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let state = BridgeServerState {
            capability,
            transport,
            hidden_origin: hidden_origin.map(|s| normalize_origin(&s)).unwrap_or(None),
            control,
            shutdown_rx: shutdown_rx.clone(),
        };

        let app = Router::new()
            .route("/{cap}", get(ws_upgrade_handler))
            .fallback(not_found_handler)
            .with_state(state);

        let mut shutdown_srv = shutdown_rx;
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    while !*shutdown_srv.borrow() {
                        if shutdown_srv.changed().await.is_err() {
                            break;
                        }
                    }
                })
                .await;
        });

        Ok(CdpBridgeHandle {
            endpoint,
            shutdown_tx: Mutex::new(Some(shutdown_tx)),
            task: Mutex::new(Some(task)),
        })
    }
}

async fn not_found_handler() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

async fn ws_upgrade_handler(
    State(state): State<BridgeServerState>,
    AxumPath(cap): AxumPath<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !constant_time_eq(cap.as_bytes(), state.capability.as_bytes()) {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    }
    if let Some(origin) = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
    {
        if origin != "null" {
            return (StatusCode::FORBIDDEN, "Forbidden").into_response();
        }
    }

    ws.max_message_size(1024 * 1024)
        .on_upgrade(move |socket| serve_bridge_socket(socket, state))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RpcRequest {
    id: Option<Value>,
    method: Option<String>,
    #[serde(default)]
    params: Value,
    session_id: Option<String>,
}

struct ConnectionPolicyState {
    root_session_id: String,
    sessions: HashSet<String>,
    session_targets: HashMap<String, String>,
    owned_targets: HashSet<String>,
    visible_targets: HashSet<String>,
}

fn rpc_error_json(id: Option<&Value>, code: i64, message: &str) -> String {
    json!({
        "id": id.cloned().unwrap_or(Value::Null),
        "error": {
            "code": code,
            "message": message,
        }
    })
    .to_string()
}

fn normalize_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(format!("{scheme_lower}://{}", authority.to_ascii_lowercase()))
}

fn is_visible_target(info: &Value, hidden_origin: Option<&str>) -> Option<String> {
    if info.get("type").and_then(Value::as_str) != Some("page") {
        return None;
    }
    let target_id = info
        .get("targetId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let url = info.get("url").and_then(Value::as_str).unwrap_or("");
    if url.is_empty() || url == "about:blank" {
        return Some(target_id.to_string());
    }
    let origin = normalize_origin(url)?;
    if hidden_origin.is_some_and(|hidden| hidden == origin) {
        return None;
    }
    Some(target_id.to_string())
}

fn is_safe_open_url(val: &Value) -> bool {
    let Some(raw) = val.as_str() else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed == "about:blank" {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return false;
    }
    validate_tab_url(trimmed).is_ok()
}

async fn serve_bridge_socket(mut ws: WebSocket, state: BridgeServerState) {
    let attached = match state
        .transport
        .send_command("Target.attachToBrowserTarget", None, None)
        .await
    {
        Ok(res) => res,
        Err(_) => {
            let _ = ws
                .send(WsMessage::Close(Some(CloseFrame {
                    code: 1011,
                    reason: "browser session unavailable".into(),
                })))
                .await;
            return;
        }
    };
    let Some(root_session_id) = attached
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        let _ = ws
            .send(WsMessage::Close(Some(CloseFrame {
                code: 1011,
                reason: "browser session unavailable".into(),
            })))
            .await;
        return;
    };

    let mut initial_sessions = HashSet::new();
    initial_sessions.insert(root_session_id.clone());
    let initial_owned: HashSet<String> = state.control.owned_targets_snapshot().into_iter().collect();
    let policy = Arc::new(Mutex::new(ConnectionPolicyState {
        root_session_id: root_session_id.clone(),
        sessions: initial_sessions,
        session_targets: HashMap::new(),
        owned_targets: initial_owned,
        visible_targets: HashSet::new(),
    }));

    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<String>();
    let handler = make_isolated_event_handler(
        Arc::clone(&policy),
        Arc::clone(&state.transport),
        state.hidden_origin.clone(),
        Arc::clone(&state.control),
        event_tx,
    );

    if state
        .transport
        .claim_isolated_session(root_session_id.clone(), handler.clone())
        .is_err()
    {
        let _ = ws
            .send(WsMessage::Close(Some(CloseFrame {
                code: 1011,
                reason: "browser session unavailable".into(),
            })))
            .await;
        return;
    }

    let mut shutdown_rx = state.shutdown_rx.clone();
    loop {
        tokio::select! {
            Some(evt_json) = event_rx.recv() => {
                if ws.send(WsMessage::Text(evt_json.into())).await.is_err() {
                    break;
                }
            }
            incoming = ws.recv() => {
                match incoming {
                    Some(Ok(WsMessage::Text(txt))) => {
                        let reply = handle_rpc_frame(
                            &txt,
                            &state,
                            &policy,
                            &handler,
                        ).await;
                        if ws.send(WsMessage::Text(reply.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(WsMessage::Binary(_))) => {
                        let err = rpc_error_json(None, -32700, "Binary CDP messages are not supported");
                        if ws.send(WsMessage::Text(err.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(WsMessage::Ping(p))) => {
                        if ws.send(WsMessage::Pong(p)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(WsMessage::Pong(_))) => {}
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let _ = ws
                        .send(WsMessage::Close(Some(CloseFrame {
                            code: 1001,
                            reason: "bridge closing".into(),
                        })))
                        .await;
                    break;
                }
            }
        }
    }

    let claimed_sessions: Vec<String> = policy.lock().unwrap().sessions.iter().cloned().collect();
    for sid in &claimed_sessions {
        state.transport.release_isolated_session(sid);
        if sid != &root_session_id {
            let _ = state
                .transport
                .send_command(
                    "Target.detachFromTarget",
                    Some(json!({ "sessionId": sid })),
                    None,
                )
                .await;
        }
    }
    let _ = state
        .transport
        .send_command(
            "Target.detachFromTarget",
            Some(json!({ "sessionId": root_session_id })),
            None,
        )
        .await;
}

fn make_isolated_event_handler(
    policy: Arc<Mutex<ConnectionPolicyState>>,
    transport: Arc<dyn BridgeCdpTransport>,
    hidden_origin: Option<String>,
    control: Arc<BridgeControlState>,
    event_tx: mpsc::UnboundedSender<String>,
) -> cabinet_core::browser::IsolatedCdpEventHandler {
    Arc::new(move |event: CdpEventMessage| {
        if control.is_blocked().is_some() && event.method != "Target.targetDestroyed" && event.method != "Target.detachedFromTarget" {
            return;
        }
        let mut p = policy.lock().unwrap();
        let params = event.params.as_ref();
        match event.method.as_str() {
            "Target.attachedToTarget" => {
                let child_sid = params
                    .and_then(|m| m.get("sessionId"))
                    .and_then(Value::as_str);
                let info = params.and_then(|m| m.get("targetInfo"));
                let target_id = info.and_then(|inf| inf.get("targetId")).and_then(Value::as_str);
                let target_url = info
                    .and_then(|inf| inf.get("url"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let is_allowed_url = target_url.is_empty()
                    || target_url == "about:blank"
                    || control.is_origin_allowed(target_url);
                let is_owned = target_id.is_some_and(|tid| {
                    p.owned_targets.contains(tid) || control.has_owned_target(tid)
                });
                let visible_owned = info
                    .and_then(|inf| is_visible_target(inf, hidden_origin.as_deref()))
                    .is_some()
                    && is_owned
                    && is_allowed_url
                    && target_id.is_some_and(|tid| !control.is_origin_violated(tid));
                if let Some(sid) = child_sid {
                    if !visible_owned {
                        return;
                    }
                    let sid_owned = sid.to_string();
                    if let Some(tid) = target_id {
                        p.owned_targets.insert(tid.to_string());
                        p.session_targets.insert(sid_owned.clone(), tid.to_string());
                    }
                    if p.sessions.insert(sid_owned.clone()) {
                        let self_handler = make_isolated_event_handler(
                            Arc::clone(&policy),
                            Arc::clone(&transport),
                            hidden_origin.clone(),
                            Arc::clone(&control),
                            event_tx.clone(),
                        );
                        let _ = transport.claim_isolated_session(sid_owned, self_handler);
                    }
                }
                if !visible_owned {
                    return;
                }
            }
            "Target.detachedFromTarget" => {
                let Some(sid) = params
                    .and_then(|m| m.get("sessionId"))
                    .and_then(Value::as_str)
                else {
                    return;
                };
                p.session_targets.remove(sid);
                if !p.sessions.remove(sid) {
                    return;
                }
                transport.release_isolated_session(sid);
            }
            "Target.targetCreated" => {
                let Some(info) = params.and_then(|m| m.get("targetInfo")) else {
                    return;
                };
                let tid_raw = info
                    .get("targetId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let owned_by_opener = info
                    .get("openerId")
                    .and_then(Value::as_str)
                    .is_some_and(|opener| {
                        p.owned_targets.contains(opener) || control.has_owned_target(opener)
                    });
                let already_owned = !tid_raw.is_empty()
                    && (p.owned_targets.contains(tid_raw) || control.has_owned_target(tid_raw));
                if !already_owned && !owned_by_opener {
                    return;
                }
                let Some(tid) = is_visible_target(info, hidden_origin.as_deref()) else {
                    if already_owned {
                        control.mark_origin_violated(tid_raw);
                        p.visible_targets.remove(tid_raw);
                    }
                    return;
                };
                let url = info.get("url").and_then(Value::as_str).unwrap_or("");
                if !url.is_empty() && url != "about:blank" && !control.is_origin_allowed(url) {
                    control.mark_origin_violated(&tid);
                    p.visible_targets.remove(&tid);
                    return;
                }
                p.owned_targets.insert(tid.clone());
                p.visible_targets.insert(tid.clone());
                control.clear_origin_violated(&tid);
                control.record_owned_target(&tid);
            }
            "Target.targetInfoChanged" => {
                let Some(info) = params.and_then(|m| m.get("targetInfo")) else {
                    return;
                };
                let tid_raw = info
                    .get("targetId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if tid_raw.is_empty()
                    || (!p.owned_targets.contains(tid_raw) && !control.has_owned_target(tid_raw))
                {
                    return;
                }
                let Some(tid) = is_visible_target(info, hidden_origin.as_deref()) else {
                    // Owned target navigated to a protected / hidden surface (e.g. redirect)
                    control.mark_origin_violated(tid_raw);
                    p.visible_targets.remove(tid_raw);
                    return;
                };
                let url = info.get("url").and_then(Value::as_str).unwrap_or("");
                if !url.is_empty() && url != "about:blank" && !control.is_origin_allowed(url) {
                    control.mark_origin_violated(&tid);
                    p.visible_targets.remove(&tid);
                    return;
                }
                p.owned_targets.insert(tid.clone());
                p.visible_targets.insert(tid.clone());
                control.clear_origin_violated(&tid);
            }
            "Target.targetDestroyed" => {
                let Some(tid) = params
                    .and_then(|m| m.get("targetId"))
                    .and_then(Value::as_str)
                else {
                    return;
                };
                let was_owned = p.owned_targets.remove(tid) || control.has_owned_target(tid);
                p.visible_targets.remove(tid);
                p.session_targets.retain(|_, v| v != tid);
                if was_owned {
                    control.remove_owned_target(tid);
                } else {
                    return;
                }
            }
            _ => {}
        }

        let mut payload = json!({ "method": event.method });
        if let Some(prm) = event.params {
            payload["params"] = prm;
        }
        if let Some(ref sid) = event.session_id {
            if sid != &p.root_session_id {
                payload["sessionId"] = Value::String(sid.clone());
            }
        }
        let _ = event_tx.send(payload.to_string());
    })
}

async fn handle_rpc_frame(
    raw: &str,
    state: &BridgeServerState,
    policy: &Arc<Mutex<ConnectionPolicyState>>,
    handler: &cabinet_core::browser::IsolatedCdpEventHandler,
) -> String {
    let req: RpcRequest = match serde_json::from_str(raw) {
        Ok(parsed) => parsed,
        Err(_) => return rpc_error_json(None, -32700, "Invalid JSON"),
    };
    let Some(ref id_val) = req.id else {
        return rpc_error_json(None, -32600, "Invalid CDP request");
    };
    let Some(ref method) = req.method else {
        return rpc_error_json(Some(id_val), -32600, "Invalid CDP request");
    };

    match forward_rpc_request(method, &req.params, req.session_id.as_deref(), state, policy, handler).await {
        Ok(result) => json!({ "id": id_val, "result": result }).to_string(),
        Err(err) => {
            let msg = err.to_string();
            rpc_error_json(Some(id_val), -32000, &msg)
        }
    }
}

async fn forward_rpc_request(
    method: &str,
    params: &Value,
    requested_sid: Option<&str>,
    state: &BridgeServerState,
    policy: &Arc<Mutex<ConnectionPolicyState>>,
    handler: &cabinet_core::browser::IsolatedCdpEventHandler,
) -> CoreResult<Value> {
    if let Some(blocked_reason) = state.control.is_blocked() {
        return Err(CoreError::InvalidPath(blocked_reason.into()));
    }

    let (session_id, root_session_id, is_root, target_owned, session_target_id) = {
        let p = policy.lock().unwrap();
        let sid = requested_sid.unwrap_or(&p.root_session_id).to_string();
        if !p.sessions.contains(&sid) {
            return Err(CoreError::Unauthorized);
        }
        let is_root = sid == p.root_session_id;
        let close_tid = params
            .get("targetId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let owned = p.owned_targets.contains(close_tid) || state.control.has_owned_target(close_tid);
        let session_target_id = p.session_targets.get(&sid).cloned();
        (sid, p.root_session_id.clone(), is_root, owned, session_target_id)
    };

    if !is_allowed_bridge_cdp_method(method, !is_root) {
        return Err(CoreError::InvalidPath(format!(
            "CDP method is not allowed: {method}"
        )));
    }

    if !is_root {
        let Some(ref bound_tid) = session_target_id else {
            return Err(CoreError::InvalidPath(
                "Target session is no longer bound to an owned target".into(),
            ));
        };
        if !state.control.has_owned_target(bound_tid)
            && !policy.lock().unwrap().owned_targets.contains(bound_tid)
        {
            return Err(CoreError::NotFound(
                "Target is no longer owned by this automation run".into(),
            ));
        }
        if state.control.is_origin_violated(bound_tid) {
            return Err(CoreError::PathTraversal(
                "Target navigated outside authorized origin scope".into(),
            ));
        }
    }

    if method == "Target.createTarget" {
        let url_val = params.get("url").unwrap_or(&Value::Null);
        if !is_safe_open_url(url_val) {
            return Err(CoreError::InvalidPath("Target URL is not allowed".into()));
        }
        if let Some(raw_url) = url_val.as_str().map(str::trim) {
            if !raw_url.is_empty() && raw_url != "about:blank" {
                let origin = normalize_allowed_origin(raw_url);
                if state
                    .hidden_origin
                    .as_deref()
                    .is_some_and(|hidden| origin.as_deref() == Some(hidden))
                {
                    return Err(CoreError::PathTraversal(
                        "Browser automation cannot access Cabinet's protected surface".into(),
                    ));
                }
                if !state.control.is_origin_allowed(raw_url) {
                    return Err(CoreError::PathTraversal(
                        "Destination origin is outside this run's authorized scope".into(),
                    ));
                }
            }
        }
    }

    if method == "Page.navigate" {
        let url_val = params.get("url").unwrap_or(&Value::Null);
        let raw_url = url_val.as_str().map(str::trim).unwrap_or("");
        if raw_url.is_empty() || raw_url == "about:blank" || !is_safe_open_url(url_val) {
            return Err(CoreError::InvalidPath("Navigation URL is not allowed".into()));
        }
        let origin = normalize_allowed_origin(raw_url);
        if state
            .hidden_origin
            .as_deref()
            .is_some_and(|hidden| origin.as_deref() == Some(hidden))
        {
            return Err(CoreError::PathTraversal(
                "Browser automation cannot navigate to Cabinet's protected surface".into(),
            ));
        }
        if !state.control.is_origin_allowed(raw_url) {
            return Err(CoreError::PathTraversal(
                "Navigation origin is outside this run's authorized scope".into(),
            ));
        }
    }

    if method == "Target.attachToTarget" || method == "Target.activateTarget" {
        let target_id = params
            .get("targetId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if target_id.is_empty()
            || !target_owned
            || state.control.is_origin_violated(target_id)
            || !refresh_visible_target(target_id, &root_session_id, state, policy).await
        {
            return Err(CoreError::NotFound(
                "Target is not available to browser automation".into(),
            ));
        }
    }

    if method == "Target.closeTarget" && !target_owned {
        return Err(CoreError::PathTraversal(
            "Browser automation cannot close a user tab".into(),
        ));
    }

    // Re-check control immediately before dispatching to Chromium
    if let Some(blocked_reason) = state.control.is_blocked() {
        return Err(CoreError::InvalidPath(blocked_reason.into()));
    }

    let send_params = if params.is_null() {
        Some(json!({}))
    } else {
        Some(params.clone())
    };
    let mut result = state
        .transport
        .send_command(method, send_params, Some(&session_id))
        .await?;

    if method == "Target.getTargets" {
        let filtered: Vec<Value> = result
            .get("targetInfos")
            .and_then(Value::as_array)
            .map(|arr| {
                let mut p = policy.lock().unwrap();
                arr.iter()
                    .filter(|info| {
                        if let Some(tid) =
                            is_visible_target(info, state.hidden_origin.as_deref())
                        {
                            let url = info.get("url").and_then(Value::as_str).unwrap_or("");
                            let owned = p.owned_targets.contains(&tid)
                                || state.control.has_owned_target(&tid);
                            let allowed = url.is_empty()
                                || url == "about:blank"
                                || state.control.is_origin_allowed(url);
                            if owned && allowed && !state.control.is_origin_violated(&tid) {
                                p.visible_targets.insert(tid);
                                return true;
                            }
                        }
                        false
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        if let Some(obj) = result.as_object_mut() {
            obj.insert("targetInfos".into(), Value::Array(filtered));
        } else {
            result = json!({ "targetInfos": filtered });
        }
        return Ok(result);
    }

    if method == "Target.createTarget" {
        if let Some(tid) = result.get("targetId").and_then(Value::as_str) {
            let mut p = policy.lock().unwrap();
            p.owned_targets.insert(tid.to_string());
            p.visible_targets.insert(tid.to_string());
            drop(p);
            state.control.record_owned_target(tid);
        }
    }

    if method == "Target.attachToTarget" {
        if let Some(new_sid) = result.get("sessionId").and_then(Value::as_str) {
            let target_id = params
                .get("targetId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let sid_owned = new_sid.to_string();
            {
                let mut p = policy.lock().unwrap();
                p.sessions.insert(sid_owned.clone());
                if !target_id.is_empty() {
                    p.session_targets.insert(sid_owned.clone(), target_id);
                }
            }
            let _ = state
                .transport
                .claim_isolated_session(sid_owned, handler.clone());
        }
    }

    if method == "Target.closeTarget" {
        if let Some(tid) = params.get("targetId").and_then(Value::as_str) {
            let mut p = policy.lock().unwrap();
            p.owned_targets.remove(tid);
            p.visible_targets.remove(tid);
            p.session_targets.retain(|_, v| v != tid);
            drop(p);
            state.control.remove_owned_target(tid);
        }
    }

    if result.is_null() {
        result = json!({});
    }
    Ok(result)
}

async fn refresh_visible_target(
    target_id: &str,
    root_session_id: &str,
    state: &BridgeServerState,
    policy: &Arc<Mutex<ConnectionPolicyState>>,
) -> bool {
    let Ok(res) = state
        .transport
        .send_command("Target.getTargets", Some(json!({})), Some(root_session_id))
        .await
    else {
        return false;
    };
    let Some(infos) = res.get("targetInfos").and_then(Value::as_array) else {
        return false;
    };
    let visible = infos.iter().any(|info| {
        info.get("targetId").and_then(Value::as_str) == Some(target_id)
            && is_visible_target(info, state.hidden_origin.as_deref()).is_some()
    });
    if visible {
        policy
            .lock()
            .unwrap()
            .visible_targets
            .insert(target_id.to_string());
    }
    visible
}

#[cfg(test)]
mod tests {
    use super::*;
    use cabinet_core::browser::IsolatedCdpEventHandler;
    use std::collections::HashMap;
    use std::future::Future;
    use std::pin::Pin;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    struct MockCdp {
        targets: Mutex<Vec<Value>>,
        next_target: Mutex<u64>,
        isolated: Mutex<HashMap<String, IsolatedCdpEventHandler>>,
    }

    impl MockCdp {
        fn new(initial_targets: Vec<Value>) -> Self {
            Self {
                targets: Mutex::new(initial_targets),
                next_target: Mutex::new(10),
                isolated: Mutex::new(HashMap::new()),
            }
        }
    }

    impl BridgeCdpTransport for MockCdp {
        fn send_command<'a>(
            &'a self,
            method: &'a str,
            params: Option<Value>,
            _session_id: Option<&'a str>,
        ) -> Pin<Box<dyn Future<Output = CoreResult<Value>> + Send + 'a>> {
            let params = params.unwrap_or_else(|| json!({}));
            let res = match method {
                "Target.attachToBrowserTarget" => Ok(json!({ "sessionId": "root-sess-1" })),
                "Target.detachFromTarget" => Ok(json!({})),
                "Target.getTargets" => {
                    let list = self.targets.lock().unwrap().clone();
                    Ok(json!({ "targetInfos": list }))
                }
                "Target.createTarget" => {
                    let mut n = self.next_target.lock().unwrap();
                    *n += 1;
                    let tid = format!("owned-tab-{}", *n);
                    let url = params
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("about:blank");
                    self.targets.lock().unwrap().push(json!({
                        "targetId": tid,
                        "type": "page",
                        "url": url,
                        "title": "New Tab"
                    }));
                    Ok(json!({ "targetId": tid }))
                }
                "Target.attachToTarget" => {
                    let tid = params
                        .get("targetId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    Ok(json!({ "sessionId": format!("page-sess-{tid}") }))
                }
                "Target.closeTarget" => {
                    let tid = params
                        .get("targetId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    self.targets
                        .lock()
                        .unwrap()
                        .retain(|t| t.get("targetId").and_then(Value::as_str) != Some(tid));
                    Ok(json!({ "success": true }))
                }
                "Page.navigate" => Ok(json!({ "frameId": "frame-1" })),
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

    async fn read_http_head(stream: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        while !buf.ends_with(b"\r\n\r\n") && buf.len() < 8192 {
            let n = stream.read(&mut byte).await.unwrap();
            if n == 0 {
                break;
            }
            buf.push(byte[0]);
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    async fn ws_connect(addr: &str, path: &str) -> TcpStream {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let head = read_http_head(&mut stream).await;
        assert!(head.starts_with("HTTP/1.1 101"), "unexpected upgrade response: {head}");
        stream
    }

    async fn ws_send_text(stream: &mut TcpStream, text: &str) {
        let payload = text.as_bytes();
        let mask = [0x12u8, 0x34, 0x56, 0x78];
        let mut frame = Vec::new();
        frame.push(0x81); // FIN + text
        if payload.len() < 126 {
            frame.push(0x80 | (payload.len() as u8));
        } else {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        for (i, b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i % 4]);
        }
        stream.write_all(&frame).await.unwrap();
    }

    async fn ws_recv_text(stream: &mut TcpStream) -> Value {
        let mut hdr = [0u8; 2];
        stream.read_exact(&mut hdr).await.unwrap();
        let masked = (hdr[1] & 0x80) != 0;
        let len_code = hdr[1] & 0x7f;
        let len: usize = if len_code < 126 {
            len_code as usize
        } else if len_code == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await.unwrap();
            u16::from_be_bytes(ext) as usize
        } else {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await.unwrap();
            u64::from_be_bytes(ext) as usize
        };
        assert!(!masked);
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).await.unwrap();
        serde_json::from_slice(&payload).unwrap()
    }

    #[tokio::test]
    async fn cdp_bridge_enforces_capability_origin_visibility_and_tab_ownership() {
        let transport: Arc<dyn BridgeCdpTransport> = Arc::new(MockCdp::new(vec![
            json!({ "targetId": "user-tab-1", "type": "page", "url": "https://example.com/" }),
            json!({ "targetId": "ui-tab", "type": "page", "url": "http://127.0.0.1:3002/workspace" }),
            json!({ "targetId": "ext-tab", "type": "page", "url": "chrome-extension://abcdefghijklmnopabcdefghijklmnop/panel.html" }),
        ]));
        let bridge = CdpBridge::start(
            Arc::clone(&transport),
            Some("http://127.0.0.1:3002".into()),
        )
        .await
        .unwrap();

        let without_scheme = bridge.endpoint().strip_prefix("ws://").unwrap();
        let (addr, cap_path) = without_scheme.split_once('/').unwrap();
        let cap_path = format!("/{cap_path}");

        // 1. No /json/version endpoint (returns 404)
        let mut json_ver = TcpStream::connect(addr).await.unwrap();
        json_ver
            .write_all(format!("GET /json/version HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let head = read_http_head(&mut json_ver).await;
        assert!(head.starts_with("HTTP/1.1 404"));

        // 2. Wrong capability rejects with 403
        let mut bad_cap = TcpStream::connect(addr).await.unwrap();
        bad_cap
            .write_all(format!("GET /wrongcap HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").as_bytes())
            .await
            .unwrap();
        assert!(read_http_head(&mut bad_cap).await.starts_with("HTTP/1.1 403"));

        // 3. Disallowed Origin header rejects with 403
        let mut bad_origin = TcpStream::connect(addr).await.unwrap();
        bad_origin
            .write_all(format!("GET {cap_path} HTTP/1.1\r\nHost: {addr}\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").as_bytes())
            .await
            .unwrap();
        assert!(read_http_head(&mut bad_origin).await.starts_with("HTTP/1.1 403"));

        // 4. Connected client sees ZERO pre-existing user/UI/extension tabs until it creates an owned tab
        let mut ws = ws_connect(addr, &cap_path).await;

        ws_send_text(&mut ws, &json!({ "id": 1, "method": "Target.getTargets", "params": {} }).to_string()).await;
        let targets_resp = ws_recv_text(&mut ws).await;
        let infos = targets_resp["result"]["targetInfos"].as_array().unwrap();
        assert_eq!(infos.len(), 0, "pre-existing user/UI/extension tabs must not be visible");

        // Attaching to hidden UI target or pre-existing user tab is rejected
        ws_send_text(&mut ws, &json!({ "id": 2, "method": "Target.attachToTarget", "params": { "targetId": "ui-tab", "flatten": true } }).to_string()).await;
        assert!(ws_recv_text(&mut ws).await["error"].is_object());

        ws_send_text(&mut ws, &json!({ "id": 21, "method": "Target.attachToTarget", "params": { "targetId": "user-tab-1", "flatten": true } }).to_string()).await;
        assert!(ws_recv_text(&mut ws).await["error"].is_object());

        ws_send_text(&mut ws, &json!({ "id": 22, "method": "Target.activateTarget", "params": { "targetId": "user-tab-1" } }).to_string()).await;
        assert!(ws_recv_text(&mut ws).await["error"].is_object());

        // Closing pre-existing user tab is refused
        ws_send_text(&mut ws, &json!({ "id": 3, "method": "Target.closeTarget", "params": { "targetId": "user-tab-1" } }).to_string()).await;
        assert!(ws_recv_text(&mut ws).await["error"].is_object());

        // Disallowed root domain/method is refused
        ws_send_text(&mut ws, &json!({ "id": 4, "method": "Runtime.evaluate", "params": { "expression": "1+1" } }).to_string()).await;
        assert!(ws_recv_text(&mut ws).await["error"].is_object());

        // Creating an owned target works, appears in getTargets, attaches session, navigates page domain
        ws_send_text(&mut ws, &json!({ "id": 5, "method": "Target.createTarget", "params": { "url": "https://example.org" } }).to_string()).await;
        let created = ws_recv_text(&mut ws).await;
        let owned_tid = created["result"]["targetId"].as_str().unwrap().to_string();

        ws_send_text(&mut ws, &json!({ "id": 51, "method": "Target.getTargets", "params": {} }).to_string()).await;
        let after_create = ws_recv_text(&mut ws).await;
        let after_infos = after_create["result"]["targetInfos"].as_array().unwrap();
        assert_eq!(after_infos.len(), 1);
        assert_eq!(after_infos[0]["targetId"], owned_tid);

        // Second isolated bridge (run-2) cannot see, attach, activate, or close run-1's tab
        let bridge2 = CdpBridge::start(
            Arc::clone(&transport),
            Some("http://127.0.0.1:3002".into()),
        )
        .await
        .unwrap();
        let (addr2, cap_path2) = bridge2.endpoint().strip_prefix("ws://").unwrap().split_once('/').unwrap();
        let mut ws2 = ws_connect(addr2, &format!("/{cap_path2}")).await;
        ws_send_text(&mut ws2, &json!({ "id": 1, "method": "Target.getTargets", "params": {} }).to_string()).await;
        let list2 = ws_recv_text(&mut ws2).await;
        assert_eq!(list2["result"]["targetInfos"].as_array().unwrap().len(), 0);
        ws_send_text(&mut ws2, &json!({ "id": 2, "method": "Target.attachToTarget", "params": { "targetId": owned_tid, "flatten": true } }).to_string()).await;
        assert!(ws_recv_text(&mut ws2).await["error"].is_object());
        ws_send_text(&mut ws2, &json!({ "id": 3, "method": "Target.closeTarget", "params": { "targetId": owned_tid } }).to_string()).await;
        assert!(ws_recv_text(&mut ws2).await["error"].is_object());
        drop(ws2);
        bridge2.close().await;

        ws_send_text(&mut ws, &json!({ "id": 6, "method": "Target.attachToTarget", "params": { "targetId": owned_tid, "flatten": true } }).to_string()).await;
        let attached = ws_recv_text(&mut ws).await;
        let page_sid = attached["result"]["sessionId"].as_str().unwrap().to_string();

        ws_send_text(&mut ws, &json!({ "id": 7, "method": "Page.navigate", "sessionId": page_sid, "params": { "url": "https://example.org/2" } }).to_string()).await;
        let nav = ws_recv_text(&mut ws).await;
        assert_eq!(nav["result"]["frameId"], "frame-1");

        ws_send_text(&mut ws, &json!({ "id": 8, "method": "Target.closeTarget", "params": { "targetId": owned_tid } }).to_string()).await;
        let closed = ws_recv_text(&mut ws).await;
        assert_eq!(closed["result"]["success"], true);

        drop(ws);
        bridge.close().await;
    }

    #[test]
    fn isolated_event_handler_drops_events_for_non_owned_targets() {
        let transport: Arc<dyn BridgeCdpTransport> = Arc::new(MockCdp::new(vec![]));
        let mut sessions = HashSet::new();
        sessions.insert("root-1".to_string());
        let mut owned = HashSet::new();
        owned.insert("owned-1".to_string());
        let policy = Arc::new(Mutex::new(ConnectionPolicyState {
            root_session_id: "root-1".into(),
            sessions,
            session_targets: HashMap::new(),
            owned_targets: owned,
            visible_targets: HashSet::new(),
        }));
        let control = Arc::new(BridgeControlState::default());
        control.record_owned_target("owned-1");
        let (tx, mut rx) = mpsc::unbounded_channel();
        let handler = make_isolated_event_handler(
            Arc::clone(&policy),
            transport,
            Some("http://127.0.0.1:3002".into()),
            control,
            tx,
        );

        // User tab event must be dropped
        handler(CdpEventMessage {
            method: "Target.targetCreated".into(),
            params: Some(json!({ "targetInfo": { "targetId": "user-tab", "type": "page", "url": "https://example.com/" } })),
            session_id: Some("root-1".into()),
        });
        assert!(rx.try_recv().is_err());

        // Child popup opened by owned-1 IS adopted and forwarded
        handler(CdpEventMessage {
            method: "Target.targetCreated".into(),
            params: Some(json!({ "targetInfo": { "targetId": "popup-1", "type": "page", "url": "https://example.org/popup", "openerId": "owned-1" } })),
            session_id: Some("root-1".into()),
        });
        let forwarded = rx.try_recv().expect("expected opener-attributed popup event");
        assert!(forwarded.contains("popup-1"));
        assert!(policy.lock().unwrap().owned_targets.contains("popup-1"));
    }

    #[tokio::test]
    async fn bridge_enforces_pause_revocation_origin_scope_and_protected_captures() {
        let transport: Arc<dyn BridgeCdpTransport> = Arc::new(MockCdp::new(vec![
            json!({ "targetId": "user-tab", "type": "page", "url": "https://user.example.com/" }),
        ]));
        let mut allowed = HashSet::new();
        allowed.insert("https://example.org".to_string());
        let control = Arc::new(BridgeControlState::new(Some(allowed)));
        let bridge = CdpBridge::start_with_control(
            Arc::clone(&transport),
            Some("http://127.0.0.1:3002".into()),
            Arc::clone(&control),
        )
        .await
        .unwrap();

        let (addr, cap_path) = bridge
            .endpoint()
            .strip_prefix("ws://")
            .unwrap()
            .split_once('/')
            .unwrap();
        let mut ws = ws_connect(addr, &format!("/{cap_path}")).await;

        // Creating a target on an unauthorized origin or protected shell fails closed
        ws_send_text(&mut ws, &json!({ "id": 1, "method": "Target.createTarget", "params": { "url": "https://evil.example.net/" } }).to_string()).await;
        let denied_origin = ws_recv_text(&mut ws).await;
        assert!(denied_origin["error"].is_object(), "unauthorized origin must be rejected: {denied_origin}");

        ws_send_text(&mut ws, &json!({ "id": 2, "method": "Target.createTarget", "params": { "url": "http://127.0.0.1:3002/" } }).to_string()).await;
        let denied_shell = ws_recv_text(&mut ws).await;
        assert!(denied_shell["error"].is_object(), "protected shell origin must be rejected: {denied_shell}");

        ws_send_text(&mut ws, &json!({ "id": 3, "method": "Target.createTarget", "params": { "url": "file:///etc/passwd" } }).to_string()).await;
        let denied_file = ws_recv_text(&mut ws).await;
        assert!(denied_file["error"].is_object(), "file:// URL must be rejected: {denied_file}");

        // Allowed origin succeeds
        ws_send_text(&mut ws, &json!({ "id": 4, "method": "Target.createTarget", "params": { "url": "https://example.org/start" } }).to_string()).await;
        let created = ws_recv_text(&mut ws).await;
        let owned_tid = created["result"]["targetId"].as_str().unwrap().to_string();
        assert!(control.has_owned_target(&owned_tid));

        ws_send_text(&mut ws, &json!({ "id": 5, "method": "Target.attachToTarget", "params": { "targetId": owned_tid, "flatten": true } }).to_string()).await;
        let attached = ws_recv_text(&mut ws).await;
        let page_sid = attached["result"]["sessionId"].as_str().unwrap().to_string();

        // In-tab navigation to unauthorized origin or chrome:// is denied
        ws_send_text(&mut ws, &json!({ "id": 6, "method": "Page.navigate", "sessionId": page_sid, "params": { "url": "https://evil.example.net/" } }).to_string()).await;
        let bad_nav = ws_recv_text(&mut ws).await;
        assert!(bad_nav["error"].is_object());

        ws_send_text(&mut ws, &json!({ "id": 7, "method": "Page.navigate", "sessionId": page_sid, "params": { "url": "chrome://settings" } }).to_string()).await;
        let bad_chrome = ws_recv_text(&mut ws).await;
        assert!(bad_chrome["error"].is_object());

        // Simulated redirect outside allowed scope marks target violated and blocks screenshot
        control.mark_origin_violated(&owned_tid);
        ws_send_text(&mut ws, &json!({ "id": 8, "method": "Page.captureScreenshot", "sessionId": page_sid, "params": {} }).to_string()).await;
        let blocked_shot = ws_recv_text(&mut ws).await;
        assert!(blocked_shot["error"].is_object(), "screenshot must fail after origin violation");
        control.clear_origin_violated(&owned_tid);

        // Human pause blocks commands immediately
        control.set_paused(true);
        ws_send_text(&mut ws, &json!({ "id": 9, "method": "Target.getTargets" }).to_string()).await;
        let paused_err = ws_recv_text(&mut ws).await;
        assert!(paused_err["error"]["message"].as_str().unwrap_or("").contains("paused"));

        // Revocation permanently blocks commands
        control.set_paused(false);
        control.set_revoked();
        ws_send_text(&mut ws, &json!({ "id": 10, "method": "Target.getTargets" }).to_string()).await;
        let revoked_err = ws_recv_text(&mut ws).await;
        assert!(revoked_err["error"]["message"].as_str().unwrap_or("").contains("revoked"));

        drop(ws);
        bridge.close().await;
    }
}
