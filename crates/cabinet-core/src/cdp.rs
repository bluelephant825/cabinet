use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, oneshot};

use crate::error::{CoreError, CoreResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CdpEventMessage {
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// Encode a CDP command as NUL-terminated UTF-8 JSON for `--remote-debugging-pipe` (fd 3).
pub fn encode_cdp_message(message: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(message).unwrap_or_else(|_| b"{}".to_vec());
    bytes.push(0);
    bytes
}

/// Incremental parser for Chromium's NUL-delimited JSON stream on `--remote-debugging-pipe` (fd 4).
#[derive(Default)]
pub struct CdpPipeParser {
    pending: Vec<u8>,
}

impl CdpPipeParser {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<Value> {
        self.pending.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(nul_idx) = self.pending.iter().position(|&b| b == 0) {
            let frame: Vec<u8> = self.pending.drain(..=nul_idx).collect();
            let payload = &frame[..frame.len() - 1];
            if payload.is_empty() {
                continue;
            }
            if let Ok(parsed) = serde_json::from_slice::<Value>(payload) {
                out.push(parsed);
            }
        }
        out
    }

    pub fn reset(&mut self) {
        self.pending.clear();
    }
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<CoreResult<Value>>>>>;
type IsolatedHandler = Arc<dyn Fn(CdpEventMessage) + Send + Sync>;
type IsolatedMap = Arc<Mutex<HashMap<String, IsolatedHandler>>>;

/// Async CDP client operating over two byte streams (fd 3 write / fd 4 read)
/// with request/response correlation and isolated session routing for AlohaJet.
pub struct CdpPipeClient<W> {
    next_id: AtomicU64,
    writer: Arc<Mutex<W>>,
    pending: PendingMap,
    isolated_sessions: IsolatedMap,
    default_timeout: Duration,
}

impl<W: AsyncWrite + Unpin + Send + 'static> CdpPipeClient<W> {
    pub fn new<R>(writer: W, mut reader: R, on_event: Option<IsolatedHandler>) -> Self
    where
        R: AsyncRead + Unpin + Send + 'static,
    {
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let isolated_sessions: IsolatedMap = Arc::new(Mutex::new(HashMap::new()));

        let pending_bg = Arc::clone(&pending);
        let isolated_bg = Arc::clone(&isolated_sessions);

        tokio::spawn(async move {
            let mut parser = CdpPipeParser::default();
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        for msg in parser.push(&buf[..n]) {
                            dispatch_cdp_message(msg, &pending_bg, &isolated_bg, &on_event).await;
                        }
                    }
                }
            }
            let mut map = pending_bg.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(CoreError::Internal("CDP pipe closed".into())));
            }
        });

        Self {
            next_id: AtomicU64::new(1),
            writer: Arc::new(Mutex::new(writer)),
            pending,
            isolated_sessions,
            default_timeout: Duration::from_secs(15),
        }
    }

    pub async fn send(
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
        self.pending.lock().await.insert(id, tx);

        let encoded = encode_cdp_message(&msg);
        {
            let mut w = self.writer.lock().await;
            if let Err(err) = w.write_all(&encoded).await {
                self.pending.lock().await.remove(&id);
                return Err(CoreError::Io(err));
            }
            let _ = w.flush().await;
        }

        match tokio::time::timeout(self.default_timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(CoreError::Internal("CDP response channel closed".into())),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(CoreError::Internal(format!("CDP request timed out: {method}")))
            }
        }
    }

    /// Claim exclusive ownership of a CDP session (used by the AlohaJet capability bridge).
    pub async fn claim_isolated_session(
        &self,
        session_id: String,
        handler: IsolatedHandler,
    ) -> CoreResult<()> {
        let mut map = self.isolated_sessions.lock().await;
        if map.contains_key(&session_id) {
            return Err(CoreError::InvalidPath("CDP session is already owned".into()));
        }
        map.insert(session_id, handler);
        Ok(())
    }

    pub async fn release_isolated_session(&self, session_id: &str) {
        self.isolated_sessions.lock().await.remove(session_id);
    }
}

async fn dispatch_cdp_message(
    msg: Value,
    pending: &PendingMap,
    isolated: &IsolatedMap,
    on_event: &Option<IsolatedHandler>,
) {
    if let Some(id) = msg.get("id").and_then(Value::as_u64) {
        if let Some(tx) = pending.lock().await.remove(&id) {
            if let Some(err) = msg.get("error") {
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("CDP error")
                    .to_string();
                let _ = tx.send(Err(CoreError::Internal(message)));
            } else {
                let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
            }
        }
        return;
    }

    if let Some(method) = msg.get("method").and_then(Value::as_str) {
        let event = CdpEventMessage {
            method: method.to_string(),
            params: msg.get("params").cloned(),
            session_id: msg
                .get("sessionId")
                .and_then(Value::as_str)
                .map(String::from),
        };
        if let Some(ref sid) = event.session_id {
            if let Some(handler) = isolated.lock().await.get(sid).cloned() {
                handler(event);
                return;
            }
        }
        if let Some(handler) = on_event {
            handler(event);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chunked_nul_delimited_cdp_frames() {
        let mut parser = CdpPipeParser::default();
        let m1 = encode_cdp_message(&json!({"id": 1, "result": {"ok": true}}));
        let m2 = encode_cdp_message(&json!({"method": "Target.targetCreated", "params": {"id": "t1"}}));
        let mut combined = Vec::new();
        combined.extend_from_slice(&m1);
        combined.extend_from_slice(&m2);

        let split = m1.len() / 2;
        assert!(parser.push(&combined[..split]).is_empty());
        let parsed = parser.push(&combined[split..]);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0]["id"], 1);
        assert_eq!(parsed[1]["method"], "Target.targetCreated");
    }

    #[tokio::test]
    async fn cdp_pipe_client_correlates_commands_and_isolated_sessions() {
        let (client_write, mut peer_read) = tokio::io::duplex(4096);
        let (mut peer_write, client_read) = tokio::io::duplex(4096);

        let isolated_hits = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let hits_clone = Arc::clone(&isolated_hits);

        let client = CdpPipeClient::new(client_write, client_read, None);
        client
            .claim_isolated_session(
                "sess-1".into(),
                Arc::new(move |evt| {
                    hits_clone.lock().unwrap().push(evt.method);
                }),
            )
            .await
            .unwrap();

        // Peer responds to command id=1 and sends an isolated session event.
        let peer_task = tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            let n = peer_read.read(&mut buf).await.unwrap();
            let mut p = CdpPipeParser::default();
            let msgs = p.push(&buf[..n]);
            assert_eq!(msgs[0]["method"], "Browser.getVersion");
            let id = msgs[0]["id"].as_u64().unwrap();

            let evt = encode_cdp_message(&json!({
                "method": "Page.loadEventFired",
                "sessionId": "sess-1"
            }));
            peer_write.write_all(&evt).await.unwrap();
            let resp = encode_cdp_message(&json!({
                "id": id,
                "result": {"product": "Chrome/156.0.8078.73"}
            }));
            peer_write.write_all(&resp).await.unwrap();
        });

        let res = client.send("Browser.getVersion", None, None).await.unwrap();
        assert_eq!(res["product"], "Chrome/156.0.8078.73");
        peer_task.await.unwrap();
        assert_eq!(*isolated_hits.lock().unwrap(), vec!["Page.loadEventFired"]);
    }
}
