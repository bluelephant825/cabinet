use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::oneshot;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::agents::{
    AppendTurnRequest, CreateConversationRequest, UpdateConversationRequest,
    append_conversation_turn, create_conversation, update_conversation_meta,
};
use crate::error::{CoreError, CoreResult};
use crate::events::EventBus;
use crate::path_policy::resolve_content_path;

const MAX_CAPTURE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: String,
    pub display_name: String,
    pub command: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ErrorClassification {
    pub kind: String,
    pub hint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_sec: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StartAgentRunRequest {
    /// Provider id: `claude`, `codex`, `gemini`, `opencode`, `cursor`, `copilot`, `pi`, `grok`, or `custom`.
    pub provider: String,
    /// Agent persona slug associated with this run.
    pub agent: String,
    /// User prompt sent to the CLI provider.
    pub prompt: String,
    /// Optional existing conversation ID; when omitted, a new conversation is created automatically.
    #[serde(default)]
    pub conversation_id: Option<String>,
    /// Room/cabinet slug for fail-closed working directory confinement.
    #[serde(default)]
    pub cabinet: Option<String>,
    /// Optional model name forwarded to the provider CLI.
    #[serde(default)]
    pub model: Option<String>,
    /// Optional conversation title when creating a new conversation.
    #[serde(default)]
    pub title: Option<String>,
    /// Optional conversation trigger (`manual`, `job`, `heartbeat`; default `manual`).
    #[serde(default)]
    pub trigger: Option<String>,
    /// Optional custom executable (required when `provider == "custom"`).
    #[serde(default)]
    pub command: Option<String>,
    /// Optional extra CLI arguments (used directly for `custom` or appended for named providers).
    #[serde(default)]
    pub args: Vec<String>,
    /// Optional environment overrides.
    #[serde(default)]
    pub env: HashMap<String, String>,
    /// Run timeout in seconds (default 600, max 3600).
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunInfo {
    pub id: String,
    pub conversation_id: String,
    pub provider: String,
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cabinet: Option<String>,
    pub status: String,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_hint: Option<String>,
    pub stdout: String,
    pub stderr: String,
}

const KNOWN_PROVIDERS: &[(&str, &str, &str)] = &[
    ("claude", "Claude Code", "claude"),
    ("codex", "Codex CLI", "codex"),
    ("antigravity", "Antigravity CLI", "agy"),
    ("gemini", "Gemini CLI", "gemini"),
    ("opencode", "OpenCode", "opencode"),
    ("cursor", "Cursor Agent", "cursor-agent"),
    ("copilot", "GitHub Copilot CLI", "copilot"),
    ("pi", "Pi CLI", "pi"),
    ("grok", "Grok CLI", "grok"),
    ("ollama", "Ollama", "ollama"),
];

pub fn find_executable_on_path(cmd: &str) -> Option<PathBuf> {
    let candidate = Path::new(cmd);
    if candidate.components().count() > 1 {
        return candidate.is_file().then(|| candidate.to_path_buf());
    }
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default();
    #[cfg(not(windows))]
    {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
            let p = PathBuf::from(extra);
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
        if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
            for rel in [".local/bin", ".npm-global/bin", ".bun/bin", ".cargo/bin"] {
                let p = home.join(rel);
                if !dirs.contains(&p) {
                    dirs.push(p);
                }
            }
            // Include NVM-managed Node global bins (newest version first) so
            // Finder-launched desktop apps discover npm-installed CLIs (codex,
            // gemini, opencode, copilot, etc.).
            let nvm_versions = home.join(".nvm").join("versions").join("node");
            if let Ok(entries) = std::fs::read_dir(&nvm_versions) {
                let mut version_bins: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("bin"))
                    .filter(|p| p.is_dir())
                    .collect();
                version_bins.sort();
                version_bins.reverse();
                for bin_dir in version_bins {
                    if !dirs.contains(&bin_dir) {
                        dirs.push(bin_dir);
                    }
                }
            }
        }
    }
    for dir in dirs {
        let full = dir.join(cmd);
        if full.is_file() {
            return Some(full);
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{cmd}.{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

pub fn detect_providers() -> Vec<ProviderInfo> {
    KNOWN_PROVIDERS
        .iter()
        .map(|(id, display_name, command)| {
            let resolved = find_executable_on_path(command);
            ProviderInfo {
                id: (*id).to_string(),
                display_name: (*display_name).to_string(),
                command: (*command).to_string(),
                installed: resolved.is_some(),
                resolved_path: resolved.map(|p| p.to_string_lossy().into_owned()),
            }
        })
        .collect()
}

/// Universal CLI error classifier matching `src/lib/agents/adapters/error-classification.ts`.
pub fn classify_cli_error(
    stderr: &str,
    exit_code: Option<i32>,
    provider_display_name: &str,
    cli_command: &str,
) -> ErrorClassification {
    let tail_start = stderr.len().saturating_sub(8_000);
    let text = &stderr[tail_start..];

    if text.trim().is_empty() && exit_code.is_none() {
        return ErrorClassification {
            kind: "transport".into(),
            hint: format!(
                "The run didn't produce any output. Daemon or child process may have crashed before {cli_command} started."
            ),
            retry_after_sec: None,
        };
    }

    let re = |pat: &str| Regex::new(pat).expect("valid static error regex");

    if re(r"(?i)(?:command not found|no such file or directory|ENOENT|executable file not found)")
        .is_match(text)
    {
        return ErrorClassification {
            kind: "cli_not_found".into(),
            hint: format!(
                "Cabinet couldn't find the {cli_command} binary on your PATH. Run the install step for {provider_display_name} in Settings → Providers."
            ),
            retry_after_sec: None,
        };
    }

    if re(r"(?i)(?:model[_ -]?(?:not[_ -]?found|unavailable)|does not have access to model|unsupported model)")
        .is_match(text)
    {
        return ErrorClassification {
            kind: "model_unavailable".into(),
            hint: format!(
                "{provider_display_name} rejected the requested model. Pick a different model or switch to API-key auth."
            ),
            retry_after_sec: None,
        };
    }

    if re(r"(?i)(?:not (?:logged in|authenticated)|unauthori[sz]ed|\b401\b|missing api key|api[-_ ]?key\s*(?:not\s*(?:set|provided|found)|invalid|expired)|please (?:sign|log) ?in|session.{0,20}expired|token.{0,20}expired|invalid credentials|credentials (?:not found|missing))")
        .is_match(text)
    {
        return ErrorClassification {
            kind: "auth_expired".into(),
            hint: format!(
                "{provider_display_name} needs a fresh login. Finish the authentication step in Settings → Providers."
            ),
            retry_after_sec: None,
        };
    }

    if re(r"(?i)(?:rate[- ]?limit|too many requests|\b429\b|resource.{0,10}exhausted|try again (?:later|in\s*\d))")
        .is_match(text)
    {
        let retry_after_sec = re(r"(?i)retry(?:-| )after[:\s]*(\d+)")
            .captures(text)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<u64>().ok());
        return ErrorClassification {
            kind: "rate_limited".into(),
            hint: format!(
                "{provider_display_name} throttled this run. Wait and retry, or switch to a paid plan / different API key."
            ),
            retry_after_sec,
        };
    }

    if re(r"(?i)(?:no conversation found|session\s*(?:id|not\s*found|expired)|invalid session)")
        .is_match(text)
    {
        return ErrorClassification {
            kind: "session_expired".into(),
            hint: format!(
                "The {provider_display_name} resume handle is no longer valid. Cabinet will retry with the full conversation history on the next turn."
            ),
            retry_after_sec: None,
        };
    }

    if re(r"(?i)(?:context.{0,10}(?:length|window|limit).{0,10}(?:exceeded|too\s*(?:large|long))|prompt.{0,10}too\s*long|maximum context|tokens.{0,10}(?:exceed|limit))")
        .is_match(text)
    {
        return ErrorClassification {
            kind: "context_exceeded".into(),
            hint: "This conversation is too long for the provider's context window. Try compacting the conversation.".into(),
            retry_after_sec: None,
        };
    }

    if re(r"(?i)(?:payment required|subscription required|billing required|\b402\b)").is_match(text)
    {
        return ErrorClassification {
            kind: "auth_expired".into(),
            hint: format!(
                "{provider_display_name} needs an active paid plan before it will answer requests."
            ),
            retry_after_sec: None,
        };
    }

    if re(r"(?i)(?:timed? ?out|deadline exceeded)").is_match(text) {
        return ErrorClassification {
            kind: "timeout".into(),
            hint: format!(
                "{cli_command} exceeded the run timeout. Retry, or raise the job timeout if this is a long-running task."
            ),
            retry_after_sec: None,
        };
    }

    if re(r"(?i)(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|network error|fetch failed|unable to connect)")
        .is_match(text)
    {
        return ErrorClassification {
            kind: "transport".into(),
            hint: format!(
                "Network transport error while talking to {provider_display_name}. Check connectivity and retry."
            ),
            retry_after_sec: None,
        };
    }

    ErrorClassification {
        kind: "unknown".into(),
        hint: format!(
            "{provider_display_name} exited with status {}.",
            exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".into())
        ),
        retry_after_sec: None,
    }
}

fn build_provider_invocation(
    req: &StartAgentRunRequest,
) -> CoreResult<(String, Vec<String>, String)> {
    let provider = req.provider.trim().to_lowercase();
    match provider.as_str() {
        "custom" => {
            let cmd = req
                .command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    CoreError::InvalidPath("custom provider requires `command`".into())
                })?;
            Ok((cmd.to_string(), req.args.clone(), "Custom CLI".into()))
        }
        "claude" => {
            let mut args = vec![
                "-p".into(),
                req.prompt.clone(),
                "--output-format".into(),
                "text".into(),
            ];
            if let Some(ref model) = req.model {
                args.push("--model".into());
                args.push(model.clone());
            }
            args.extend(req.args.clone());
            Ok(("claude".into(), args, "Claude Code".into()))
        }
        "codex" => {
            let mut args = vec!["exec".into()];
            if let Some(ref model) = req.model {
                args.push("--model".into());
                args.push(model.clone());
            }
            args.extend(req.args.clone());
            args.push(req.prompt.clone());
            Ok(("codex".into(), args, "Codex CLI".into()))
        }
        "gemini" => {
            let mut args = vec!["-p".into(), req.prompt.clone()];
            if let Some(ref model) = req.model {
                args.push("-m".into());
                args.push(model.clone());
            }
            args.extend(req.args.clone());
            Ok(("gemini".into(), args, "Gemini CLI".into()))
        }
        "opencode" => {
            let mut args = vec!["run".into()];
            if let Some(ref model) = req.model {
                args.push("-m".into());
                args.push(model.clone());
            }
            args.extend(req.args.clone());
            args.push(req.prompt.clone());
            Ok(("opencode".into(), args, "OpenCode".into()))
        }
        other => Err(CoreError::InvalidPath(format!(
            "unsupported agent runner provider: {other}"
        ))),
    }
}

struct RunEntry {
    info: AgentRunInfo,
    cancel_tx: Option<oneshot::Sender<()>>,
}

#[derive(Clone)]
pub struct AgentRunner {
    data_dir: PathBuf,
    events: EventBus,
    runs: Arc<Mutex<HashMap<String, RunEntry>>>,
}

impl AgentRunner {
    pub fn new(data_dir: PathBuf, events: EventBus) -> Self {
        let data_dir = std::fs::canonicalize(&data_dir).unwrap_or(data_dir);
        Self {
            data_dir,
            events,
            runs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn active_count(&self) -> usize {
        self.runs
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.info.status == "running")
            .count()
    }

    pub fn list(&self) -> Vec<AgentRunInfo> {
        let mut out: Vec<AgentRunInfo> = self
            .runs
            .lock()
            .unwrap()
            .values()
            .map(|r| r.info.clone())
            .collect();
        out.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        out
    }

    pub fn get(&self, id: &str) -> CoreResult<AgentRunInfo> {
        self.runs
            .lock()
            .unwrap()
            .get(id)
            .map(|r| r.info.clone())
            .ok_or_else(|| CoreError::NotFound(format!("agent run {id}")))
    }

    pub fn cancel(&self, id: &str) -> CoreResult<AgentRunInfo> {
        let mut guard = self.runs.lock().unwrap();
        let entry = guard
            .get_mut(id)
            .ok_or_else(|| CoreError::NotFound(format!("agent run {id}")))?;
        if let Some(tx) = entry.cancel_tx.take() {
            let _ = tx.send(());
        }
        if entry.info.status == "running" {
            entry.info.status = "cancelled".into();
            entry.info.completed_at = Some(Utc::now().to_rfc3339());
        }
        Ok(entry.info.clone())
    }

    pub fn start_run(&self, req: StartAgentRunRequest) -> CoreResult<AgentRunInfo> {
        let (program, args, provider_display) = build_provider_invocation(&req)?;

        let cwd_vpath = req.cabinet.as_deref().unwrap_or("");
        let resolved_cwd = resolve_content_path(&self.data_dir, cwd_vpath)?;
        if !resolved_cwd.is_dir() {
            return Err(CoreError::InvalidPath(format!(
                "run cabinet directory does not exist: {cwd_vpath}"
            )));
        }

        let conversation_id = match req.conversation_id.as_deref() {
            Some(existing) if !existing.trim().is_empty() => existing.trim().to_string(),
            _ => {
                let created = create_conversation(
                    &self.data_dir,
                    CreateConversationRequest {
                        id: None,
                        cabinet: req.cabinet.clone(),
                        agent: req.agent.clone(),
                        title: req.title.clone(),
                        prompt: req.prompt.clone(),
                        trigger: Some(
                            req.trigger
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("manual")
                                .to_string(),
                        ),
                        status: Some("running".into()),
                    },
                )?;
                created.id
            }
        };

        let run_id = format!("run-{}", &Uuid::new_v4().simple().to_string()[..12]);
        let started_at = Utc::now().to_rfc3339();
        let info = AgentRunInfo {
            id: run_id.clone(),
            conversation_id: conversation_id.clone(),
            provider: req.provider.clone(),
            agent: req.agent.clone(),
            cabinet: req.cabinet.clone(),
            status: "running".into(),
            started_at,
            completed_at: None,
            exit_code: None,
            error_kind: None,
            error_hint: None,
            stdout: String::new(),
            stderr: String::new(),
        };

        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        self.runs.lock().unwrap().insert(
            run_id.clone(),
            RunEntry {
                info: info.clone(),
                cancel_tx: Some(cancel_tx),
            },
        );
        self.events
            .publish("agents", "run:started", Some(run_id.clone()));

        let runs_map = Arc::clone(&self.runs);
        let events = self.events.clone();
        let data_dir = self.data_dir.clone();
        let cabinet = req.cabinet.clone();
        let env_overrides = req.env.clone();
        let timeout_secs = req.timeout_secs.unwrap_or(600).clamp(1, 3600);
        let run_id_bg = run_id.clone();

        tokio::spawn(async move {
            let mut cmd = Command::new(&program);
            cmd.args(&args)
                .current_dir(&resolved_cwd)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                // Prevent nested-session deadlocks when invoking Claude Code from inside a session.
                .env_remove("CLAUDECODE")
                .env_remove("CLAUDE_CODE_ENTRYPOINT");
            for (k, v) in env_overrides {
                cmd.env(k, v);
            }

            let spawn_res = cmd.spawn();
            let mut child = match spawn_res {
                Ok(c) => c,
                Err(err) => {
                    let stderr_str = format!("spawn {program} failed: {err}");
                    let cls =
                        classify_cli_error(&stderr_str, None, &provider_display, &program);
                    finalize_run_state(
                        &runs_map,
                        &events,
                        &data_dir,
                        &run_id_bg,
                        &conversation_id,
                        cabinet.as_deref(),
                        "failed",
                        None,
                        String::new(),
                        stderr_str,
                        Some(cls.kind),
                        Some(cls.hint),
                    );
                    return;
                }
            };

            let mut stdout_pipe = child.stdout.take();
            let mut stderr_pipe = child.stderr.take();

            let stdout_task = tokio::spawn(async move {
                let mut buf = Vec::new();
                if let Some(mut pipe) = stdout_pipe.take() {
                    let mut tmp = [0u8; 4096];
                    while let Ok(n) = pipe.read(&mut tmp).await {
                        if n == 0 {
                            break;
                        }
                        if buf.len() < MAX_CAPTURE_BYTES {
                            let take = (MAX_CAPTURE_BYTES - buf.len()).min(n);
                            buf.extend_from_slice(&tmp[..take]);
                        }
                    }
                }
                String::from_utf8_lossy(&buf).into_owned()
            });

            let stderr_task = tokio::spawn(async move {
                let mut buf = Vec::new();
                if let Some(mut pipe) = stderr_pipe.take() {
                    let mut tmp = [0u8; 4096];
                    while let Ok(n) = pipe.read(&mut tmp).await {
                        if n == 0 {
                            break;
                        }
                        if buf.len() < MAX_CAPTURE_BYTES {
                            let take = (MAX_CAPTURE_BYTES - buf.len()).min(n);
                            buf.extend_from_slice(&tmp[..take]);
                        }
                    }
                }
                String::from_utf8_lossy(&buf).into_owned()
            });

            let mut cancelled = false;
            let mut timed_out = false;
            let exit_status = tokio::select! {
                res = child.wait() => res.ok(),
                _ = cancel_rx => {
                    cancelled = true;
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    None
                }
                _ = tokio::time::sleep(Duration::from_secs(timeout_secs)) => {
                    timed_out = true;
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    None
                }
            };

            let stdout_text = stdout_task.await.unwrap_or_default();
            let mut stderr_text = stderr_task.await.unwrap_or_default();
            let exit_code = exit_status.and_then(|s| s.code());

            let (status, error_kind, error_hint) = if cancelled {
                ("cancelled", None, None)
            } else if timed_out {
                if stderr_text.is_empty() {
                    stderr_text = format!("timed out after {timeout_secs}s");
                }
                let cls = classify_cli_error(&stderr_text, None, &provider_display, &program);
                ("failed", Some(cls.kind), Some(cls.hint))
            } else if exit_code == Some(0) {
                ("completed", None, None)
            } else {
                let diag = if stderr_text.trim().is_empty() {
                    &stdout_text
                } else {
                    &stderr_text
                };
                let cls = classify_cli_error(diag, exit_code, &provider_display, &program);
                ("failed", Some(cls.kind), Some(cls.hint))
            };

            finalize_run_state(
                &runs_map,
                &events,
                &data_dir,
                &run_id_bg,
                &conversation_id,
                cabinet.as_deref(),
                status,
                exit_code,
                stdout_text,
                stderr_text,
                error_kind,
                error_hint,
            );
        });

        Ok(info)
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_run_state(
    runs_map: &Arc<Mutex<HashMap<String, RunEntry>>>,
    events: &EventBus,
    data_dir: &Path,
    run_id: &str,
    conversation_id: &str,
    cabinet: Option<&str>,
    status: &str,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    error_kind: Option<String>,
    error_hint: Option<String>,
) {
    let completed_at = Utc::now().to_rfc3339();
    let trimmed_out = stdout.trim().to_string();
    let summary = trimmed_out
        .lines()
        .find(|l| !l.trim().is_empty())
        .map(|l| l.trim().chars().take(160).collect::<String>());

    if !trimmed_out.is_empty() {
        let _ = append_conversation_turn(
            data_dir,
            conversation_id,
            AppendTurnRequest {
                cabinet: cabinet.map(String::from),
                role: "agent".into(),
                content: trimmed_out,
                turn: None,
                exit_code,
                error: error_hint.clone(),
                awaiting_input: Some(false),
                pending: None,
                status: Some(status.into()),
                summary: summary.clone(),
            },
        );
    }

    let _ = update_conversation_meta(
        data_dir,
        conversation_id,
        UpdateConversationRequest {
            cabinet: cabinet.map(String::from),
            title: None,
            status: Some(status.into()),
            summary,
            awaiting_input: Some(false),
            error_kind: error_kind.clone(),
            error_hint: error_hint.clone(),
            completed_at: Some(completed_at.clone()),
        },
    );

    if let Some(entry) = runs_map.lock().unwrap().get_mut(run_id) {
        entry.cancel_tx = None;
        entry.info.status = status.into();
        entry.info.completed_at = Some(completed_at);
        entry.info.exit_code = exit_code;
        entry.info.error_kind = error_kind;
        entry.info.error_hint = error_hint;
        entry.info.stdout = stdout;
        entry.info.stderr = stderr;
    }

    let evt_type = match status {
        "completed" => "run:completed",
        "cancelled" => "run:cancelled",
        _ => "run:failed",
    };
    events.publish("agents", evt_type, Some(run_id.to_string()));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::get_conversation;
    use tempfile::TempDir;

    #[test]
    fn classifies_common_cli_errors() {
        let rl = classify_cli_error(
            "HTTP 429 Too Many Requests\nRetry-After: 45",
            Some(1),
            "Claude Code",
            "claude",
        );
        assert_eq!(rl.kind, "rate_limited");
        assert_eq!(rl.retry_after_sec, Some(45));

        let auth = classify_cli_error("Error: 401 Unauthorized", Some(1), "Codex CLI", "codex");
        assert_eq!(auth.kind, "auth_expired");

        let miss = classify_cli_error(
            "spawn claude ENOENT: no such file or directory",
            None,
            "Claude Code",
            "claude",
        );
        assert_eq!(miss.kind, "cli_not_found");
    }

    #[tokio::test]
    async fn runs_custom_cli_and_persists_conversation_turn() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("work")).unwrap();

        let events = EventBus::new(32);
        let runner = AgentRunner::new(root.to_path_buf(), events);

        let run = runner
            .start_run(StartAgentRunRequest {
                provider: "custom".into(),
                agent: "researcher".into(),
                prompt: "Say hello".into(),
                conversation_id: None,
                cabinet: Some("work".into()),
                model: None,
                title: Some("Runner Test".into()),
                trigger: None,
                command: Some("/bin/sh".into()),
                args: vec!["-c".into(), "echo RUST_RUNNER_OUTPUT_OK".into()],
                env: HashMap::new(),
                timeout_secs: Some(10),
            })
            .unwrap();

        let mut final_info = run.clone();
        for _ in 0..100 {
            final_info = runner.get(&run.id).unwrap();
            if final_info.status != "running" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        assert_eq!(final_info.status, "completed");
        assert_eq!(final_info.exit_code, Some(0));
        assert!(final_info.stdout.contains("RUST_RUNNER_OUTPUT_OK"));

        let conv = get_conversation(root, &final_info.conversation_id, Some("work")).unwrap();
        assert_eq!(conv.status.as_deref(), Some("completed"));
        assert!(conv.transcript.as_deref().unwrap_or("").contains("RUST_RUNNER_OUTPUT_OK"));
    }
}
