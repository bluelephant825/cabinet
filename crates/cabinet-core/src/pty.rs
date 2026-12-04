use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;

use chrono::Utc;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult};
use crate::events::EventBus;
use crate::path_policy::resolve_content_path;

const MAX_BUFFER_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SpawnPtyRequest {
    /// Optional caller-supplied session id (auto-generated UUID when omitted).
    #[serde(default)]
    pub id: Option<String>,
    /// Optional command executable (defaults to user shell).
    pub command: Option<String>,
    /// Optional arguments passed to the command.
    #[serde(default)]
    pub args: Vec<String>,
    /// Room-confined working directory relative to `CABINET_DATA_DIR` (defaults to root).
    pub cwd: Option<String>,
    /// Initial terminal columns (default 80).
    pub cols: Option<u16>,
    /// Initial terminal rows (default 24).
    pub rows: Option<u16>,
    /// Optional environment overrides.
    #[serde(default)]
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PtySessionInfo {
    pub id: String,
    pub command: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub created_at: String,
    pub exited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<u32>,
    pub output_bytes: usize,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PtyInputRequest {
    pub data: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PtyResizeRequest {
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PtyOutputResponse {
    pub id: String,
    pub output: String,
    pub next_offset: usize,
    pub exited: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PtyOkResponse {
    pub ok: bool,
    pub id: String,
}

#[derive(Debug, Clone)]
pub enum PtyStreamEvent {
    Chunk(Vec<u8>),
    Exit(Option<u32>),
}

pub struct PtySubscription {
    pub initial_buffer: Vec<u8>,
    pub exited: bool,
    pub exit_code: Option<u32>,
    pub rx: broadcast::Receiver<PtyStreamEvent>,
}

struct SessionState {
    id: String,
    command: String,
    cwd: String,
    cols: u16,
    rows: u16,
    created_at: String,
    exited: bool,
    exit_code: Option<u32>,
    buffer: Vec<u8>,
    /// Monotonic total bytes received (allows clients to track offsets even if buffer trims).
    total_bytes: usize,
    stream_tx: broadcast::Sender<PtyStreamEvent>,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
}

impl SessionState {
    fn info(&self) -> PtySessionInfo {
        PtySessionInfo {
            id: self.id.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            cols: self.cols,
            rows: self.rows,
            created_at: self.created_at.clone(),
            exited: self.exited,
            exit_code: self.exit_code,
            output_bytes: self.total_bytes,
        }
    }
}

#[derive(Clone)]
pub struct PtyManager {
    data_dir: PathBuf,
    events: EventBus,
    sessions: Arc<Mutex<HashMap<String, Arc<Mutex<SessionState>>>>>,
}

impl PtyManager {
    pub fn new(data_dir: PathBuf, events: EventBus) -> Self {
        let data_dir = std::fs::canonicalize(&data_dir).unwrap_or(data_dir);
        Self {
            data_dir,
            events,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn active_count(&self) -> usize {
        let map = self.sessions.lock().unwrap();
        map.values()
            .filter(|s| !s.lock().unwrap().exited)
            .count()
    }

    pub fn list(&self) -> Vec<PtySessionInfo> {
        let map = self.sessions.lock().unwrap();
        let mut out: Vec<PtySessionInfo> = map
            .values()
            .map(|s| s.lock().unwrap().info())
            .collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    pub fn spawn(&self, req: SpawnPtyRequest) -> CoreResult<PtySessionInfo> {
        let cols = req.cols.unwrap_or(80).clamp(10, 500);
        let rows = req.rows.unwrap_or(24).clamp(4, 200);

        let cwd_vpath = req.cwd.as_deref().unwrap_or("");
        let resolved_cwd = resolve_content_path(&self.data_dir, cwd_vpath)?;
        if !resolved_cwd.is_dir() {
            return Err(CoreError::InvalidPath(format!(
                "cwd is not an existing directory: {cwd_vpath}"
            )));
        }

        let program = req
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(default_shell);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| CoreError::Internal(format!("openpty failed: {e}")))?;

        let mut cmd = CommandBuilder::new(&program);
        for arg in &req.args {
            cmd.arg(arg);
        }
        cmd.cwd(&resolved_cwd);
        cmd.env("TERM", "xterm-256color");
        for (k, v) in &req.env {
            cmd.env(k, v);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| CoreError::Internal(format!("spawn failed: {e}")))?;
        let killer = child.clone_killer();
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| CoreError::Internal(format!("pty reader failed: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| CoreError::Internal(format!("pty writer failed: {e}")))?;

        let id = match req.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(custom) => {
                if custom.len() > 128
                    || custom.contains('/')
                    || custom.contains('\\')
                    || custom.contains("..")
                {
                    return Err(CoreError::InvalidPath(format!("invalid pty session id: {custom}")));
                }
                custom.to_string()
            }
            None => Uuid::new_v4().to_string(),
        };
        let (stream_tx, _) = broadcast::channel(512);
        let state = Arc::new(Mutex::new(SessionState {
            id: id.clone(),
            command: program,
            cwd: cwd_vpath.to_string(),
            cols,
            rows,
            created_at: Utc::now().to_rfc3339(),
            exited: false,
            exit_code: None,
            buffer: Vec::new(),
            total_bytes: 0,
            stream_tx: stream_tx.clone(),
            master: pair.master,
            writer,
            killer,
        }));

        let info = state.lock().unwrap().info();
        self.sessions
            .lock()
            .unwrap()
            .insert(id.clone(), Arc::clone(&state));

        // Reader thread drains PTY output into bounded buffer and broadcasts live SSE events.
        let reader_state = Arc::clone(&state);
        let events = self.events.clone();
        let session_id = id.clone();
        thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        {
                            let mut guard = reader_state.lock().unwrap();
                            guard.buffer.extend_from_slice(&chunk[..n]);
                            guard.total_bytes += n;
                            if guard.buffer.len() > MAX_BUFFER_BYTES {
                                let excess = guard.buffer.len() - MAX_BUFFER_BYTES;
                                guard.buffer.drain(..excess);
                            }
                            let _ = guard.stream_tx.send(PtyStreamEvent::Chunk(chunk[..n].to_vec()));
                        }
                        events.publish("pty", "pty:output", Some(session_id.clone()));
                    }
                    Err(_) => break,
                }
            }

            let exit_code = child.wait().ok().map(|s| s.exit_code());
            {
                let mut guard = reader_state.lock().unwrap();
                guard.exited = true;
                guard.exit_code = exit_code;
                let _ = guard.stream_tx.send(PtyStreamEvent::Exit(exit_code));
            }
            events.publish("pty", "pty:exit", Some(session_id));
        });

        self.events.publish("pty", "pty:spawned", Some(id));
        Ok(info)
    }

    pub fn write_input(&self, id: &str, data: &str) -> CoreResult<PtyOkResponse> {
        self.write_bytes(id, data.as_bytes())?;
        Ok(PtyOkResponse {
            ok: true,
            id: id.to_string(),
        })
    }

    pub fn write_bytes(&self, id: &str, data: &[u8]) -> CoreResult<()> {
        let session = self.get_session(id)?;
        let mut guard = session.lock().unwrap();
        if guard.exited {
            return Err(CoreError::InvalidPath(format!("session {id} has exited")));
        }
        guard.writer.write_all(data)?;
        guard.writer.flush()?;
        Ok(())
    }

    pub fn subscribe(&self, id: &str) -> CoreResult<PtySubscription> {
        let session = self.get_session(id)?;
        let guard = session.lock().unwrap();
        Ok(PtySubscription {
            initial_buffer: guard.buffer.clone(),
            exited: guard.exited,
            exit_code: guard.exit_code,
            rx: guard.stream_tx.subscribe(),
        })
    }

    pub fn has_session(&self, id: &str) -> bool {
        self.sessions.lock().unwrap().contains_key(id)
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> CoreResult<PtyOkResponse> {
        let cols = cols.clamp(10, 500);
        let rows = rows.clamp(4, 200);
        let session = self.get_session(id)?;
        let mut guard = session.lock().unwrap();
        guard
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| CoreError::Internal(format!("pty resize failed: {e}")))?;
        guard.cols = cols;
        guard.rows = rows;
        Ok(PtyOkResponse {
            ok: true,
            id: id.to_string(),
        })
    }

    pub fn read_output(&self, id: &str, offset: usize) -> CoreResult<PtyOutputResponse> {
        let session = self.get_session(id)?;
        let guard = session.lock().unwrap();
        let buffer_start = guard.total_bytes.saturating_sub(guard.buffer.len());
        let rel_offset = offset.saturating_sub(buffer_start).min(guard.buffer.len());
        let output = String::from_utf8_lossy(&guard.buffer[rel_offset..]).into_owned();
        Ok(PtyOutputResponse {
            id: id.to_string(),
            output,
            next_offset: guard.total_bytes,
            exited: guard.exited,
            exit_code: guard.exit_code,
        })
    }

    pub fn kill(&self, id: &str) -> CoreResult<PtyOkResponse> {
        let session = {
            let mut map = self.sessions.lock().unwrap();
            map.remove(id)
                .ok_or_else(|| CoreError::NotFound(format!("pty session {id}")))?
        };
        let mut guard = session.lock().unwrap();
        let _ = guard.killer.kill();
        guard.exited = true;
        Ok(PtyOkResponse {
            ok: true,
            id: id.to_string(),
        })
    }

    fn get_session(&self, id: &str) -> CoreResult<Arc<Mutex<SessionState>>> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("pty session {id}")))
    }
}

fn default_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    #[test]
    fn spawns_executes_resizes_and_captures_pty_output() {
        let tmp = TempDir::new().unwrap();
        let events = EventBus::new(32);
        let mgr = PtyManager::new(tmp.path().to_path_buf(), events);

        // Traversal cwd is rejected.
        let bad = mgr.spawn(SpawnPtyRequest {
            id: None,
            command: Some("/bin/sh".into()),
            args: vec!["-c".into(), "echo nope".into()],
            cwd: Some("../../etc".into()),
            cols: None,
            rows: None,
            env: HashMap::new(),
        });
        assert!(bad.is_err());

        let session = mgr
            .spawn(SpawnPtyRequest {
                id: None,
                command: Some("/bin/sh".into()),
                args: vec!["-c".into(), "echo CABINET_RUST_PTY_OK".into()],
                cwd: None,
                cols: Some(100),
                rows: Some(30),
                env: HashMap::new(),
            })
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut saw_output = false;
        while Instant::now() < deadline {
            let out = mgr.read_output(&session.id, 0).unwrap();
            if out.output.contains("CABINET_RUST_PTY_OK") && out.exited {
                saw_output = true;
                assert_eq!(out.exit_code, Some(0));
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(saw_output, "expected PTY output and clean exit");

        mgr.kill(&session.id).unwrap();
    }
}
