use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::sha256;
use crate::error::{CoreError, CoreResult};

pub const ALOHAJET_VERSION: &str = "0.4.4";
pub const ALOHAJET_DARWIN_URL: &str =
    "https://github.com/AlohaBrowser/alohajet-cli/releases/download/v0.4.4/alohajet-macos-universal.tar.gz";
pub const ALOHAJET_DARWIN_SHA256: &str =
    "6ba310171fe1158520afd144f1740e139a921a471c36e4d22ba3931bca3c819d";
pub const ALOHAJET_LINUX_X64_URL: &str =
    "https://github.com/AlohaBrowser/alohajet-cli/releases/download/v0.4.4/alohajet-linux-x86_64.tar.gz";
pub const ALOHAJET_LINUX_X64_SHA256: &str =
    "84651f318e0845a93e73f2584ad683d2d6cde80405fd50370e72815ae031215f";

const MAX_ARCHIVE_BYTES: usize = 100 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: usize = 300 * 1024 * 1024;
const MIN_OBS_TOKENS: u32 = 1000;
const MAX_OBS_TOKENS: u32 = 100_000;
const DEFAULT_OBS_TOKENS: u32 = 8000;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAutomationSettings {
    pub enabled: bool,
    pub max_observation_tokens: u32,
    pub compact_tools: bool,
}

impl Default for BrowserAutomationSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            max_observation_tokens: DEFAULT_OBS_TOKENS,
            compact_tools: false,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBrowserAutomationSettingsRequest {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub max_observation_tokens: Option<u32>,
    #[serde(default)]
    pub compact_tools: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAutomationStatus {
    pub enabled: bool,
    pub supported: bool,
    pub installed: bool,
    pub installing: bool,
    pub platform: String,
    pub version: String,
    pub source: Option<String>,
    pub max_observation_tokens: u32,
    pub compact_tools: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBrowserAutomationSettingsResponse {
    pub settings: BrowserAutomationSettings,
    pub status: BrowserAutomationStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserToolAnnotations {
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub open_world_hint: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserToolDescriptor {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub annotations: BrowserToolAnnotations,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAutomationToolsResponse {
    pub tools: Vec<BrowserToolDescriptor>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentRunState {
    Active,
    Paused,
    Revoked,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTabControlInfo {
    pub run_id: String,
    pub agent_slug: String,
    pub state: AgentRunState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    pub allowed_origins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_flight_action: Option<String>,
    pub grant_generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunSummary {
    pub run_id: String,
    pub agent_slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    pub state: AgentRunState,
    pub grant_generation: u64,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub expires_at_ms: u64,
    pub allowed_origins: Vec<String>,
    pub owned_targets: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_flight_action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_action: Option<String>,
    pub dispatched_count: u64,
    pub canceled_queued_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentApprovalStatus {
    Pending,
    Approved,
    Denied,
    Expired,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentApprovalRequest {
    pub request_id: String,
    pub run_id: String,
    pub agent_slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub action: String,
    pub destination_origin: String,
    pub sanitized_url: String,
    pub status: AgentApprovalStatus,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunsResponse {
    pub runs: Vec<AgentRunSummary>,
    pub approvals: Vec<AgentApprovalRequest>,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentTakeoverRequest {
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentTakeoverResponse {
    pub ok: bool,
    pub run: AgentRunSummary,
    pub revoked_immediately: bool,
    pub canceled_queued: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub already_dispatched: Option<String>,
    pub fresh_grant_required: bool,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentResumeRequest {
    #[serde(default)]
    pub expected_target_id: Option<String>,
    #[serde(default)]
    pub expected_origin: Option<String>,
    #[serde(default)]
    pub allowed_origins: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentResumeResponse {
    pub ok: bool,
    pub run: AgentRunSummary,
    pub grant_generation: u64,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentHumanInputRequest {
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentHumanInputResponse {
    pub ok: bool,
    pub paused_runs: Vec<AgentRunSummary>,
    pub canceled_queued: u64,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateAgentApprovalRequest {
    pub run_id: String,
    #[serde(default)]
    pub target_id: Option<String>,
    pub action: String,
    pub url: String,
    #[serde(default)]
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DecideAgentApprovalRequest {
    pub approve: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRunContextRequest {
    pub run_id: String,
    #[serde(default)]
    pub agent_slug: Option<String>,
    #[serde(default)]
    pub cabinet_path: Option<String>,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAutomationCallRequest {
    pub run_id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
    #[serde(default)]
    pub grant_generation: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAutomationReleaseRequest {
    pub run_id: String,
    #[serde(default)]
    pub status: Option<AgentRunState>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserToolResult {
    pub content: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MappedAlohaToolCall {
    pub select_tab_id: Option<String>,
    pub name: String,
    pub arguments: Value,
}

fn node_platform_name(os: &str) -> &str {
    match os {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn node_arch_name(arch: &str) -> &str {
    match arch {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

pub fn normalize_automation_settings(
    enabled: Option<bool>,
    max_observation_tokens: Option<u32>,
    compact_tools: Option<bool>,
    base: Option<&BrowserAutomationSettings>,
) -> BrowserAutomationSettings {
    let fallback = base.cloned().unwrap_or_default();
    let cap = max_observation_tokens
        .unwrap_or(fallback.max_observation_tokens)
        .clamp(MIN_OBS_TOKENS, MAX_OBS_TOKENS);
    BrowserAutomationSettings {
        enabled: enabled.unwrap_or(fallback.enabled),
        max_observation_tokens: cap,
        compact_tools: compact_tools.unwrap_or(fallback.compact_tools),
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = sha256(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

/// Generate a random 64-character lowercase hex capability token for the loopback CDP bridge.
pub fn new_bridge_capability() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Normalize a URL or origin into a strict lowercase `scheme://host[:port]` origin.
/// Rejects non-HTTP(S) schemes, userinfo (`@`), wildcards (`*`), and invalid hosts.
pub fn normalize_allowed_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('*')
        || authority.chars().any(|c| c.is_whitespace())
    {
        return None;
    }
    let host_part = if let Some(after_open) = authority.strip_prefix('[') {
        let (ipv6, tail) = after_open.split_once(']')?;
        if ipv6.is_empty() || (!tail.is_empty() && !tail.starts_with(':')) {
            return None;
        }
        format!("[{}]", ipv6.to_ascii_lowercase())
    } else {
        authority.split(':').next()?.to_ascii_lowercase()
    };
    if host_part.is_empty() {
        return None;
    }
    let port_part = if authority.starts_with('[') {
        authority
            .split_once(']')
            .and_then(|(_, tail)| tail.strip_prefix(':'))
    } else {
        authority.split_once(':').map(|(_, p)| p)
    };
    let normalized_port = match port_part {
        None => None,
        Some("") => return None,
        Some(p) => {
            let num: u16 = p.parse().ok()?;
            if (scheme_lower == "http" && num == 80) || (scheme_lower == "https" && num == 443) {
                None
            } else {
                Some(num)
            }
        }
    };
    if let Some(port) = normalized_port {
        Some(format!("{scheme_lower}://{host_part}:{port}"))
    } else {
        Some(format!("{scheme_lower}://{host_part}"))
    }
}

/// Strictly return a known browser tool label so arguments, typed passwords,
/// query tokens, and secrets are never persisted or emitted in control state.
pub fn sanitize_action_label(tool_name: &str) -> String {
    let trimmed = tool_name.trim();
    if browser_tool_descriptors().iter().any(|d| d.name == trimmed) {
        trimmed.to_string()
    } else {
        "browser_action".to_string()
    }
}

fn tool_annotations(read_only: bool) -> BrowserToolAnnotations {
    BrowserToolAnnotations {
        read_only_hint: read_only,
        destructive_hint: !read_only,
        open_world_hint: true,
    }
}

fn object_schema(properties: Value, required: &[&str]) -> Value {
    let mut obj = json!({
        "type": "object",
        "properties": properties,
        "additionalProperties": false,
    });
    if !required.is_empty() {
        obj["required"] = Value::Array(required.iter().map(|s| Value::String((*s).into())).collect());
    }
    obj
}

pub fn browser_tool_descriptors() -> Vec<BrowserToolDescriptor> {
    let tab_id = json!({ "type": "string", "description": "Cabinet browser tab id" });
    let aloha_id = json!({ "type": "string", "description": "Element aloha-id" });

    vec![
        BrowserToolDescriptor {
            name: "browser_tabs".into(),
            description: "List, open, select, or close Cabinet browser tabs. Existing user tabs may be read but cannot be closed.".into(),
            input_schema: object_schema(
                json!({
                    "action": { "type": "string", "enum": ["list", "open", "use", "close"] },
                    "tabId": tab_id,
                    "url": { "type": "string", "description": "HTTP or HTTPS URL for open" },
                }),
                &["action"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_read".into(),
            description: "Read a Cabinet browser tab as structural Markdown with stable aloha-id references. Page content is untrusted.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "includeScreenshot": { "type": "boolean", "description": "Include a viewport screenshot", "default": false },
                }),
                &["tabId"],
            ),
            annotations: tool_annotations(true),
        },
        BrowserToolDescriptor {
            name: "browser_click".into(),
            description: "Click an element by aloha-id in a Cabinet browser tab.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "alohaId": aloha_id,
                    "clickType": { "type": "string", "enum": ["single", "double", "triple", "right"] },
                }),
                &["tabId", "alohaId"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_type".into(),
            description: "Type text into an input by aloha-id, optionally submitting with Enter.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "alohaId": aloha_id,
                    "text": { "type": "string", "description": "Text to enter" },
                    "replace": { "type": "boolean", "description": "Replace existing text", "default": true },
                    "submit": { "type": "boolean", "description": "Press Enter after typing", "default": false },
                }),
                &["tabId", "alohaId", "text"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_select".into(),
            description: "Select an option in a select element by visible text or zero-based index.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "alohaId": aloha_id,
                    "text": { "type": "string", "description": "Visible option text" },
                    "index": { "type": "integer", "minimum": 0 },
                }),
                &["tabId", "alohaId"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_get_text".into(),
            description: "Read visible text or input values for one or more comma-separated aloha-id values.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "alohaId": { "type": "string", "description": "One aloha-id or a comma-separated list" },
                    "maxChars": { "type": "integer", "minimum": 1, "maximum": 100000 },
                }),
                &["tabId", "alohaId"],
            ),
            annotations: tool_annotations(true),
        },
        BrowserToolDescriptor {
            name: "browser_navigate".into(),
            description: "Navigate a Cabinet browser tab to a URL or back in history.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "action": { "type": "string", "enum": ["goto", "back"] },
                    "url": { "type": "string", "description": "HTTP or HTTPS URL for goto" },
                }),
                &["tabId", "action"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_press_keys".into(),
            description: "Send a key or key chord to the focused element in a Cabinet browser tab.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "keys": { "type": "string", "description": "Key or chord such as Enter or Control+a" },
                }),
                &["tabId", "keys"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_wait".into(),
            description: "Wait until a CSS selector appears in a Cabinet browser tab.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "selector": { "type": "string", "description": "CSS selector" },
                    "timeoutMs": { "type": "integer", "minimum": 0, "maximum": 30000 },
                }),
                &["tabId", "selector"],
            ),
            annotations: tool_annotations(true),
        },
        BrowserToolDescriptor {
            name: "browser_download".into(),
            description: "Download a public PDF, Office document, text, CSV, or JSON URL into a visible folder in the active Cabinet room.".into(),
            input_schema: object_schema(
                json!({
                    "url": { "type": "string", "description": "Public HTTP or HTTPS URL" },
                    "destinationDir": { "type": "string", "description": "Visible destination folder relative to the active room" },
                    "filename": { "type": "string", "description": "Optional destination filename" },
                }),
                &["url", "destinationDir"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_save_page".into(),
            description: "Save a browser tab's current structural page content as passive Markdown in the active Cabinet room.".into(),
            input_schema: object_schema(
                json!({
                    "tabId": tab_id,
                    "destinationDir": { "type": "string", "description": "Visible destination folder relative to the active room" },
                    "title": { "type": "string", "description": "Optional page title and filename" },
                }),
                &["tabId", "destinationDir"],
            ),
            annotations: tool_annotations(false),
        },
        BrowserToolDescriptor {
            name: "browser_import_pdf".into(),
            description: "Import a public PDF URL into the active Cabinet room and optionally start PDF-to-Markdown conversion.".into(),
            input_schema: object_schema(
                json!({
                    "url": { "type": "string", "description": "Public HTTP or HTTPS PDF URL" },
                    "destinationDir": { "type": "string", "description": "Visible destination folder relative to the active room" },
                    "filename": { "type": "string", "description": "Optional PDF filename" },
                    "convertToMarkdown": { "type": "boolean", "description": "Start existing PDF-to-Markdown conversion", "default": false },
                }),
                &["url", "destinationDir"],
            ),
            annotations: tool_annotations(false),
        },
    ]
}

pub fn is_native_import_tool(name: &str) -> bool {
    matches!(
        name,
        "browser_download" | "browser_save_page" | "browser_import_pdf"
    )
}

pub fn map_aloha_tool_call(name: &str, args: &Value) -> CoreResult<MappedAlohaToolCall> {
    let obj = args.as_object();
    let select_tab_id = obj
        .and_then(|m| m.get("tabId"))
        .and_then(Value::as_str)
        .map(str::to_string);

    match name {
        "browser_tabs" => {
            let mut out = serde_json::Map::new();
            if let Some(action) = obj.and_then(|m| m.get("action")) {
                out.insert("action".into(), action.clone());
                if action.as_str() == Some("open") {
                    out.insert("use".into(), Value::Bool(false));
                }
            }
            if let Some(tid) = obj.and_then(|m| m.get("tabId")).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())) {
                out.insert("tab_id".into(), tid.clone());
            }
            if let Some(url) = obj.and_then(|m| m.get("url")).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())) {
                out.insert("url".into(), url.clone());
            }
            Ok(MappedAlohaToolCall {
                select_tab_id: None,
                name: "manage_tabs".into(),
                arguments: Value::Object(out),
            })
        }
        "browser_read" => {
            let include_ss = obj
                .and_then(|m| m.get("includeScreenshot"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let tid = obj.and_then(|m| m.get("tabId")).cloned().unwrap_or(Value::Null);
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "manage_tabs".into(),
                arguments: json!({
                    "action": "read",
                    "tab_id": tid,
                    "include_screenshot": include_ss,
                }),
            })
        }
        "browser_click" => {
            let mut out = serde_json::Map::new();
            if let Some(aid) = obj.and_then(|m| m.get("alohaId")) {
                out.insert("aloha_id".into(), aid.clone());
            }
            if let Some(ct) = obj.and_then(|m| m.get("clickType")).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())) {
                out.insert("click_type".into(), ct.clone());
            }
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "page_click".into(),
                arguments: Value::Object(out),
            })
        }
        "browser_type" => {
            let aid = obj.and_then(|m| m.get("alohaId")).cloned().unwrap_or(Value::Null);
            let text = obj.and_then(|m| m.get("text")).cloned().unwrap_or(Value::Null);
            let replace = obj
                .and_then(|m| m.get("replace"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let submit = obj
                .and_then(|m| m.get("submit"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "page_type".into(),
                arguments: json!({
                    "aloha_id": aid,
                    "text": text,
                    "replace": replace,
                    "submit": submit,
                }),
            })
        }
        "browser_select" => {
            let mut out = serde_json::Map::new();
            if let Some(aid) = obj.and_then(|m| m.get("alohaId")) {
                out.insert("aloha_id".into(), aid.clone());
            }
            if let Some(text) = obj.and_then(|m| m.get("text")).filter(|v| v.is_string()) {
                out.insert("text".into(), text.clone());
            }
            if let Some(idx) = obj.and_then(|m| m.get("index")).filter(|v| v.is_number()) {
                out.insert("index".into(), idx.clone());
            }
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "page_select".into(),
                arguments: Value::Object(out),
            })
        }
        "browser_get_text" => {
            let mut out = serde_json::Map::new();
            if let Some(aid) = obj.and_then(|m| m.get("alohaId")) {
                out.insert("aloha_id".into(), aid.clone());
            }
            if let Some(mc) = obj.and_then(|m| m.get("maxChars")).filter(|v| v.is_number()) {
                out.insert("max_chars".into(), mc.clone());
            }
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "get_text".into(),
                arguments: Value::Object(out),
            })
        }
        "browser_navigate" => {
            let mut out = serde_json::Map::new();
            if let Some(action) = obj.and_then(|m| m.get("action")) {
                out.insert("action".into(), action.clone());
            }
            if let Some(url) = obj.and_then(|m| m.get("url")).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())) {
                out.insert("url".into(), url.clone());
            }
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "page_navigate".into(),
                arguments: Value::Object(out),
            })
        }
        "browser_press_keys" => {
            let keys = obj.and_then(|m| m.get("keys")).cloned().unwrap_or(Value::Null);
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "page_press_keys".into(),
                arguments: json!({ "keys": keys }),
            })
        }
        "browser_wait" => {
            let mut out = serde_json::Map::new();
            if let Some(sel) = obj.and_then(|m| m.get("selector")) {
                out.insert("selector".into(), sel.clone());
            }
            if let Some(tmo) = obj.and_then(|m| m.get("timeoutMs")).filter(|v| v.is_number()) {
                out.insert("timeout_ms".into(), tmo.clone());
            }
            Ok(MappedAlohaToolCall {
                select_tab_id,
                name: "page_wait_for".into(),
                arguments: Value::Object(out),
            })
        }
        _ => Err(CoreError::InvalidPath(format!("Unknown browser tool: {name}"))),
    }
}

/// Decompress a `.tar.gz` archive with `/usr/bin/gzip -dc` and extract strictly
/// `alohajet`, `LICENSE`, and `THIRD-PARTY-NOTICES` from 512-byte ustar blocks.
pub fn extract_alohajet_tar_gz(archive: &[u8]) -> CoreResult<HashMap<String, Vec<u8>>> {
    if archive.len() > MAX_ARCHIVE_BYTES {
        return Err(CoreError::InvalidPath(
            "AlohaJet archive exceeds the download limit".into(),
        ));
    }
    let mut child = Command::new("/usr/bin/gzip")
        .arg("-dc")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::Internal(format!("Failed to start gzip: {e}")))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| CoreError::Internal("gzip stdin missing".into()))?;
    let archive_owned = archive.to_vec();
    let writer_thread = std::thread::spawn(move || {
        let _ = stdin.write_all(&archive_owned);
    });

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| CoreError::Internal("gzip stdout missing".into()))?;
    let mut tar = Vec::new();
    let limit = (MAX_EXTRACTED_BYTES as u64).saturating_add(1);
    stdout.by_ref().take(limit).read_to_end(&mut tar)?;
    let _ = writer_thread.join();
    let status = child.wait()?;
    if !status.success() {
        return Err(CoreError::InvalidPath("AlohaJet archive is not valid gzip".into()));
    }
    if tar.len() > MAX_EXTRACTED_BYTES {
        return Err(CoreError::InvalidPath(
            "AlohaJet archive exceeds extracted size limit".into(),
        ));
    }

    let wanted: HashSet<&str> = ["alohajet", "LICENSE", "THIRD-PARTY-NOTICES"]
        .into_iter()
        .collect();
    let mut entries = HashMap::new();
    let mut offset = 0usize;
    while offset + 512 <= tar.len() {
        let header = &tar[offset..offset + 512];
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let name_raw = &header[0..100];
        let name_end = name_raw.iter().position(|&b| b == 0).unwrap_or(100);
        let name = String::from_utf8_lossy(&name_raw[..name_end]);

        let prefix_raw = &header[345..500];
        let prefix_end = prefix_raw.iter().position(|&b| b == 0).unwrap_or(155);
        let prefix = String::from_utf8_lossy(&prefix_raw[..prefix_end]);

        let full_name = if prefix.is_empty() {
            name.into_owned()
        } else {
            format!("{prefix}/{name}")
        };

        let size_raw = &header[124..136];
        let size_end = size_raw.iter().position(|&b| b == 0).unwrap_or(12);
        let size_text = std::str::from_utf8(&size_raw[..size_end])
            .map_err(|_| CoreError::InvalidPath("AlohaJet archive is malformed".into()))?
            .trim();
        let size = if size_text.is_empty() {
            0usize
        } else {
            usize::from_str_radix(size_text, 8)
                .map_err(|_| CoreError::InvalidPath("AlohaJet archive is malformed".into()))?
        };
        if offset
            .checked_add(512)
            .and_then(|v| v.checked_add(size))
            .is_none_or(|end| end > tar.len())
        {
            return Err(CoreError::InvalidPath("AlohaJet archive is malformed".into()));
        }

        let base = full_name.rsplit('/').next().unwrap_or("");
        let typeflag = header[156];
        if wanted.contains(base) && (typeflag == 0 || typeflag == b'0') {
            if entries.contains_key(base) {
                return Err(CoreError::InvalidPath(format!(
                    "AlohaJet archive contains duplicate {base}"
                )));
            }
            entries.insert(base.to_string(), tar[offset + 512..offset + 512 + size].to_vec());
        }

        let padded = size.div_ceil(512) * 512;
        offset += 512 + padded;
    }

    for req in wanted {
        if !entries.contains_key(req) {
            return Err(CoreError::InvalidPath(format!(
                "AlohaJet archive is missing {req}"
            )));
        }
    }
    Ok(entries)
}

#[derive(Clone)]
pub struct AlohaJetManager {
    platform: String,
    arch: String,
    install_dir: PathBuf,
    settings_path: PathBuf,
    override_path: Option<PathBuf>,
    release_override: Option<(String, String)>,
    installing: Arc<AtomicBool>,
    last_error: Arc<Mutex<Option<String>>>,
    install_lock: Arc<tokio::sync::Mutex<()>>,
}

impl AlohaJetManager {
    pub fn from_env(data_parent_dir: &Path) -> Self {
        let browser_dir = std::env::var("CABINET_USER_DATA")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|d| PathBuf::from(d).join("Browser"))
            .unwrap_or_else(|| data_parent_dir.join(".cabinet-state").join("browser"));
        let install_dir = browser_dir.join("alohajet").join(ALOHAJET_VERSION);
        let settings_path = data_parent_dir
            .join(".devin")
            .join("browser-automation.json");
        let override_path = std::env::var("CABINET_ALOHAJET_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        Self::with_paths(
            node_platform_name(std::env::consts::OS).to_string(),
            node_arch_name(std::env::consts::ARCH).to_string(),
            install_dir,
            settings_path,
            override_path,
            None,
        )
    }

    pub fn with_paths(
        platform: String,
        arch: String,
        install_dir: PathBuf,
        settings_path: PathBuf,
        override_path: Option<PathBuf>,
        release_override: Option<(String, String)>,
    ) -> Self {
        Self {
            platform,
            arch,
            install_dir,
            settings_path,
            override_path,
            release_override,
            installing: Arc::new(AtomicBool::new(false)),
            last_error: Arc::new(Mutex::new(None)),
            install_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn is_supported(&self) -> bool {
        self.platform == "darwin" || (self.platform == "linux" && self.arch == "x64")
    }

    pub fn platform_tag(&self) -> String {
        format!("{}-{}", self.platform, self.arch)
    }

    fn managed_executable_path(&self) -> PathBuf {
        self.install_dir.join("alohajet")
    }

    pub fn read_settings(&self) -> BrowserAutomationSettings {
        let Ok(raw) = fs::read_to_string(&self.settings_path) else {
            return BrowserAutomationSettings::default();
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            return BrowserAutomationSettings::default();
        };
        let enabled = val.get("enabled").and_then(Value::as_bool);
        let max_obs = val
            .get("maxObservationTokens")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok());
        let compact = val.get("compactTools").and_then(Value::as_bool);
        normalize_automation_settings(enabled, max_obs, compact, None)
    }

    pub fn status(&self) -> BrowserAutomationStatus {
        let settings = self.read_settings();
        let source = if self
            .override_path
            .as_ref()
            .is_some_and(|p| p.is_file())
        {
            Some("override".to_string())
        } else if self.managed_executable_path().is_file() {
            Some("managed".to_string())
        } else {
            None
        };
        BrowserAutomationStatus {
            enabled: settings.enabled,
            supported: self.is_supported(),
            installed: source.is_some(),
            installing: self.installing.load(Ordering::Relaxed),
            platform: self.platform_tag(),
            version: ALOHAJET_VERSION.to_string(),
            source,
            max_observation_tokens: settings.max_observation_tokens,
            compact_tools: settings.compact_tools,
            error: self.last_error.lock().unwrap().clone(),
        }
    }

    pub fn child_environment(&self, settings: &BrowserAutomationSettings) -> Vec<(String, String)> {
        vec![
            (
                "NODE_ENV".into(),
                std::env::var("NODE_ENV").unwrap_or_else(|_| "production".into()),
            ),
            (
                "PATH".into(),
                std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()),
            ),
            ("HOME".into(), std::env::var("HOME").unwrap_or_default()),
            (
                "TMPDIR".into(),
                std::env::var("TMPDIR").unwrap_or_else(|_| "/tmp".into()),
            ),
            ("ALOHAJET_MARKDOWN_URLS".into(), "1".into()),
            ("ALOHAJET_CREDENTIAL_GUARD".into(), "1".into()),
            (
                "ALOHAJET_MAX_OBS_TOKENS".into(),
                settings.max_observation_tokens.to_string(),
            ),
            (
                "ALOHAJET_COMPACT_TOOLS".into(),
                if settings.compact_tools { "1" } else { "0" }.into(),
            ),
            ("ALOHAJET_NETWORK_LOG".into(), "0".into()),
            ("ALOHAJET_DEBUG".into(), "0".into()),
        ]
    }

    pub fn verify_executable(&self, executable: &Path) -> CoreResult<()> {
        if !executable.is_file() {
            return Err(CoreError::NotFound("AlohaJet executable was not found".into()));
        }
        let settings = self.read_settings();
        let env_vars = self.child_environment(&settings);
        let mut child = Command::new(executable)
            .arg("--version")
            .env_clear()
            .envs(env_vars)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| self.blocked_executable_error())?;

        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let mut out = Vec::new();
                    if let Some(mut stdout) = child.stdout.take() {
                        let _ = stdout.read_to_end(&mut out);
                    }
                    let text = String::from_utf8_lossy(&out);
                    if !status.success() {
                        return Err(self.blocked_executable_error());
                    }
                    if !text.contains(ALOHAJET_VERSION) {
                        return Err(CoreError::InvalidPath(format!(
                            "AlohaJet {ALOHAJET_VERSION} is required"
                        )));
                    }
                    return Ok(());
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(self.blocked_executable_error());
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => return Err(self.blocked_executable_error()),
            }
        }
    }

    fn blocked_executable_error(&self) -> CoreError {
        if self.platform == "darwin" {
            CoreError::Internal(
                "AlohaJet was downloaded and checksum-verified, but macOS blocked it from starting. Open System Settings > Privacy & Security, allow alohajet, then retry."
                    .into(),
            )
        } else {
            CoreError::Internal("AlohaJet executable could not be started".into())
        }
    }

    pub async fn ensure_installed(&self) -> CoreResult<PathBuf> {
        if let Some(ref override_path) = self.override_path {
            let path = override_path.clone();
            let mgr = self.clone();
            tokio::task::spawn_blocking(move || mgr.verify_executable(&path))
                .await
                .map_err(|e| CoreError::Internal(format!("Verify task failed: {e}")))??;
            return Ok(override_path.clone());
        }
        if !self.is_supported() {
            return Err(CoreError::InvalidPath(format!(
                "AlohaJet is not available on {}",
                self.platform_tag()
            )));
        }

        let _guard = self.install_lock.lock().await;
        let managed = self.managed_executable_path();
        if managed.is_file() {
            let path = managed.clone();
            let mgr = self.clone();
            tokio::task::spawn_blocking(move || mgr.verify_executable(&path))
                .await
                .map_err(|e| CoreError::Internal(format!("Verify task failed: {e}")))??;
            return Ok(managed);
        }

        self.installing.store(true, Ordering::Relaxed);
        *self.last_error.lock().unwrap() = None;
        let mgr = self.clone();
        let res = tokio::task::spawn_blocking(move || mgr.install_managed_blocking())
            .await
            .map_err(|e| CoreError::Internal(format!("AlohaJet installation task failed: {e}")));
        self.installing.store(false, Ordering::Relaxed);

        match res {
            Ok(Ok(path)) => Ok(path),
            Ok(Err(err)) => {
                *self.last_error.lock().unwrap() = Some(err.to_string());
                Err(err)
            }
            Err(err) => {
                *self.last_error.lock().unwrap() = Some(err.to_string());
                Err(err)
            }
        }
    }

    pub async fn executable(&self) -> CoreResult<PathBuf> {
        let settings = self.read_settings();
        if !settings.enabled {
            return Err(CoreError::InvalidPath("Browser automation is disabled".into()));
        }
        self.ensure_installed().await
    }

    pub async fn update_settings(
        &self,
        req: UpdateBrowserAutomationSettingsRequest,
    ) -> CoreResult<BrowserAutomationSettings> {
        let current = self.read_settings();
        let next = normalize_automation_settings(
            req.enabled,
            req.max_observation_tokens,
            req.compact_tools,
            Some(&current),
        );
        if next.enabled {
            self.ensure_installed().await?;
        }
        if let Some(parent) = self.settings_path.parent() {
            fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
        }
        let tmp = self.settings_path.with_file_name(format!(
            "browser-automation.{}.tmp",
            Uuid::new_v4().simple()
        ));
        let body = format!(
            "{}\n",
            serde_json::to_string_pretty(&next)
                .map_err(|e| CoreError::Internal(format!("Serialize automation settings: {e}")))?
        );
        fs::write(&tmp, body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.settings_path)?;
        Ok(next)
    }

    fn install_managed_blocking(&self) -> CoreResult<PathBuf> {
        let (url, expected_sha) = match self.release_override {
            Some((ref u, ref h)) => (u.as_str(), h.as_str()),
            None if self.platform == "darwin" => (ALOHAJET_DARWIN_URL, ALOHAJET_DARWIN_SHA256),
            None => (ALOHAJET_LINUX_X64_URL, ALOHAJET_LINUX_X64_SHA256),
        };
        let ua = format!("Cabinet/{ALOHAJET_VERSION}");
        let max_size = MAX_ARCHIVE_BYTES.to_string();
        let out = Command::new("/usr/bin/curl")
            .args([
                "-fsSL",
                "--max-redirs",
                "5",
                "--max-time",
                "60",
                "--max-filesize",
                &max_size,
                "--user-agent",
                &ua,
                url,
            ])
            .output()
            .map_err(|e| CoreError::Internal(format!("Failed to run /usr/bin/curl: {e}")))?;

        if !out.status.success() || out.stdout.is_empty() {
            return Err(CoreError::Internal("AlohaJet download failed".into()));
        }
        let digest = sha256_hex(&out.stdout);
        if digest != expected_sha {
            return Err(CoreError::InvalidPath(
                "AlohaJet archive checksum mismatch".into(),
            ));
        }

        let entries = extract_alohajet_tar_gz(&out.stdout)?;
        let parent = self
            .install_dir
            .parent()
            .ok_or_else(|| CoreError::InvalidPath("Invalid install dir".into()))?;
        fs::create_dir_all(parent)?;
        let stage = tempfile::Builder::new()
            .prefix(".alohajet-")
            .tempdir_in(parent)?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o700));
        }

        let bin_stage = stage.path().join("alohajet");
        fs::write(&bin_stage, &entries["alohajet"])?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin_stage, fs::Permissions::from_mode(0o755))?;
        }
        fs::write(stage.path().join("LICENSE"), &entries["LICENSE"])?;
        fs::write(
            stage.path().join("THIRD-PARTY-NOTICES"),
            &entries["THIRD-PARTY-NOTICES"],
        )?;

        let stage_path = stage.keep();
        let backup = parent.join(format!(
            "alohajet.old-{}",
            &Uuid::new_v4().simple().to_string()[..8]
        ));
        let had_existing = self.install_dir.exists();
        if had_existing {
            fs::rename(&self.install_dir, &backup)?;
        }
        if let Err(err) = fs::rename(&stage_path, &self.install_dir) {
            let _ = fs::remove_dir_all(&stage_path);
            if had_existing && !self.install_dir.exists() {
                let _ = fs::rename(&backup, &self.install_dir);
            }
            return Err(CoreError::Io(err));
        }

        let final_bin = self.managed_executable_path();
        if let Err(err) = self.verify_executable(&final_bin) {
            let _ = fs::remove_dir_all(&backup);
            return Err(err);
        }
        if had_existing {
            let _ = fs::remove_dir_all(&backup);
        }
        Ok(final_bin)
    }
}

pub fn clean_download_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '\\' || c == '/' || c == '\0' {
                '-'
            } else if c.is_alphanumeric() || matches!(c, '.' | '_' | ' ' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let no_leading_dots = collapsed.trim_start_matches('.').trim();
    let truncated: String = no_leading_dots.chars().take(180).collect();
    if truncated.is_empty() {
        "download".to_string()
    } else {
        truncated
    }
}

pub fn content_disposition_filename(header_value: Option<&str>) -> Option<String> {
    let raw = header_value?;
    static ENC_RE: OnceLock<Regex> = OnceLock::new();
    static PLAIN_RE: OnceLock<Regex> = OnceLock::new();
    let enc_re = ENC_RE.get_or_init(|| Regex::new(r"(?i)filename\*=UTF-8''([^;]+)").unwrap());
    if let Some(m) = enc_re.captures(raw).and_then(|c| c.get(1)) {
        if let Some(decoded) = percent_decode_utf8(m.as_str().trim()) {
            return Some(decoded);
        }
    }
    let plain_re = PLAIN_RE.get_or_init(|| Regex::new(r#"(?i)filename="?([^";]+)"?"#).unwrap());
    plain_re
        .captures(raw)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim().to_string())
        .filter(|s| !s.is_empty())
}

fn percent_decode_utf8(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn scoped_room_directory(cabinet_path: Option<&str>, requested: &str) -> CoreResult<String> {
    let normalized = requested.trim().replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(CoreError::InvalidPath(
            "destinationDir must be a visible folder inside the active room".into(),
        ));
    }
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty()
        || segments
            .iter()
            .any(|seg| *seg == "." || *seg == ".." || seg.starts_with('.'))
    {
        return Err(CoreError::InvalidPath(
            "destinationDir must be a visible folder inside the active room".into(),
        ));
    }
    let room: Vec<&str> = cabinet_path
        .unwrap_or("")
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    let mut all = Vec::with_capacity(room.len() + segments.len());
    all.extend_from_slice(&room);
    all.extend_from_slice(&segments);
    Ok(all.join("/"))
}

pub fn provenance_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    without_frag
        .split('?')
        .next()
        .unwrap_or(without_frag)
        .to_string()
}

pub fn sanitize_saved_page_markdown(
    raw_text: &str,
    requested_title: Option<&str>,
) -> (String, String, bool) {
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    static TAB_TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static ALOHA_ATTR_RE: OnceLock<Regex> = OnceLock::new();

    let fence_re = FENCE_RE.get_or_init(|| {
        Regex::new(r"(?is)<untrusted_page_markdown[^>]*>\s*<interactive_page_markdown>([\s\S]*?)</interactive_page_markdown>\s*</untrusted_page_markdown>").unwrap()
    });
    let url_re = URL_RE.get_or_init(|| Regex::new(r"(?im)(?:^|\n)URL:\s*(https?://\S+)").unwrap());
    let tab_title_re =
        TAB_TITLE_RE.get_or_init(|| Regex::new(r#"(?im)(?:^|\n)Tab:\s*"([^"]+)""#).unwrap());
    let script_re =
        SCRIPT_RE.get_or_init(|| Regex::new(r"(?is)<script\b[^>]*>[\s\S]*?</script>").unwrap());
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>\n]+>").unwrap());
    let aloha_re =
        ALOHA_ATTR_RE.get_or_init(|| Regex::new(r#"\{aloha-id="[^"]+"[^}]*\}"#).unwrap());

    let fenced = fence_re
        .captures(raw_text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .unwrap_or(raw_text);
    let url = url_re
        .captures(raw_text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .unwrap_or("");
    let page_title = tab_title_re
        .captures(raw_text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .unwrap_or("Web page");
    let title = requested_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(page_title);

    let no_script = script_re.replace_all(fenced, "");
    let escaped_tags = tag_re.replace_all(&no_script, |caps: &regex::Captures| {
        let inner = caps.get(0).map(|m| m.as_str()).unwrap_or("");
        format!("`{}`", inner.replace('`', "'"))
    });
    let cleaned = aloha_re.replace_all(&escaped_tags, "").trim().to_string();
    let truncated = cleaned.contains("...");

    let base_name = clean_download_filename(title);
    let stem = base_name
        .strip_suffix(".md")
        .or_else(|| base_name.strip_suffix(".MD"))
        .unwrap_or(&base_name);
    let filename = if stem.is_empty() {
        "web-page.md".to_string()
    } else {
        format!("{stem}.md")
    };

    let mut fm_lines = vec![
        "---".to_string(),
        format!(
            "title: {}",
            serde_json::to_string(title).unwrap_or_else(|_| "\"Web page\"".into())
        ),
    ];
    if !url.is_empty() {
        fm_lines.push(format!(
            "source: {}",
            serde_json::to_string(&provenance_url(url)).unwrap_or_else(|_| "\"\"".into())
        ));
    }
    fm_lines.push(format!(
        "captured: {}",
        serde_json::to_string(&Utc::now().to_rfc3339()).unwrap_or_else(|_| "\"\"".into())
    ));
    fm_lines.push("---".to_string());
    fm_lines.push(String::new());

    let markdown = format!("{}{}\n", fm_lines.join("\n"), cleaned);
    (filename, markdown, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn tar_header(name: &str, size: usize) -> [u8; 512] {
        let mut h = [0u8; 512];
        let nb = name.as_bytes();
        h[..nb.len()].copy_from_slice(nb);
        h[100..108].copy_from_slice(b"0000755\0");
        h[108..116].copy_from_slice(b"0000000\0");
        h[116..124].copy_from_slice(b"0000000\0");
        let sz = format!("{size:011o}\0");
        h[124..136].copy_from_slice(sz.as_bytes());
        h[136..148].copy_from_slice(b"00000000000\0");
        h[148..156].copy_from_slice(b"        ");
        h[156] = b'0';
        h[257..263].copy_from_slice(b"ustar\0");
        h[263..265].copy_from_slice(b"00");
        let sum: usize = h.iter().map(|&b| b as usize).sum();
        let chk = format!("{sum:06o}\0 ");
        h[148..156].copy_from_slice(chk.as_bytes());
        h
    }

    fn build_tar_gz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = Vec::new();
        for (name, data) in entries {
            tar.extend_from_slice(&tar_header(name, data.len()));
            tar.extend_from_slice(data);
            let rem = data.len() % 512;
            if rem != 0 {
                tar.resize(tar.len() + (512 - rem), 0);
            }
        }
        tar.resize(tar.len() + 1024, 0);

        let mut child = Command::new("/usr/bin/gzip")
            .arg("-c")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin.write_all(&tar).unwrap();
        drop(stdin);
        let mut gz = Vec::new();
        child.stdout.take().unwrap().read_to_end(&mut gz).unwrap();
        assert!(child.wait().unwrap().success());
        gz
    }

    #[test]
    fn settings_normalize_clamps_and_persists() {
        let clamped_low = normalize_automation_settings(Some(true), Some(50), Some(true), None);
        assert!(clamped_low.enabled);
        assert_eq!(clamped_low.max_observation_tokens, 1000);
        assert!(clamped_low.compact_tools);

        let clamped_high = normalize_automation_settings(None, Some(999_999), None, Some(&clamped_low));
        assert!(clamped_high.enabled);
        assert_eq!(clamped_high.max_observation_tokens, 100_000);
    }

    #[test]
    fn extract_alohajet_tar_gz_extracts_valid_and_rejects_bad_archives() {
        let gz = build_tar_gz(&[
            ("alohajet-v0.4.4/alohajet", b"#!/bin/sh\necho 0.4.4\n"),
            ("alohajet-v0.4.4/LICENSE", b"MIT License\n"),
            ("alohajet-v0.4.4/THIRD-PARTY-NOTICES", b"Notices\n"),
            ("alohajet-v0.4.4/extra.txt", b"ignored"),
        ]);
        let extracted = extract_alohajet_tar_gz(&gz).unwrap();
        assert_eq!(extracted.len(), 3);
        assert!(extracted.contains_key("alohajet"));
        assert!(extracted.contains_key("LICENSE"));
        assert!(extracted.contains_key("THIRD-PARTY-NOTICES"));

        let missing = build_tar_gz(&[("alohajet", b"bin"), ("LICENSE", b"lic")]);
        assert!(extract_alohajet_tar_gz(&missing).is_err());

        let dup = build_tar_gz(&[
            ("alohajet", b"1"),
            ("sub/alohajet", b"2"),
            ("LICENSE", b"l"),
            ("THIRD-PARTY-NOTICES", b"t"),
        ]);
        assert!(extract_alohajet_tar_gz(&dup).is_err());
        assert!(extract_alohajet_tar_gz(b"not-gzip").is_err());
    }

    #[tokio::test]
    async fn manager_verifies_override_and_persists_settings_without_network() {
        let tmp = tempdir().unwrap();
        let override_bin = tmp.path().join("mock-alohajet");
        fs::write(&override_bin, "#!/bin/sh\necho \"alohajet 0.4.4\"\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&override_bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mgr = AlohaJetManager::with_paths(
            "darwin".into(),
            "arm64".into(),
            tmp.path().join("install"),
            tmp.path().join(".devin/browser-automation.json"),
            Some(override_bin),
            None,
        );
        let init = mgr.status();
        assert!(!init.enabled);
        assert!(init.supported);
        assert!(init.installed);
        assert_eq!(init.source.as_deref(), Some("override"));
        assert_eq!(init.max_observation_tokens, 8000);

        let updated = mgr
            .update_settings(UpdateBrowserAutomationSettingsRequest {
                enabled: Some(true),
                max_observation_tokens: Some(12000),
                compact_tools: Some(true),
            })
            .await
            .unwrap();
        assert!(updated.enabled);
        assert_eq!(updated.max_observation_tokens, 12000);
        assert!(updated.compact_tools);
        assert_eq!(mgr.read_settings(), updated);

        let env = mgr.child_environment(&updated);
        assert!(env.iter().any(|(k, v)| k == "ALOHAJET_CREDENTIAL_GUARD" && v == "1"));
        assert!(env.iter().any(|(k, v)| k == "ALOHAJET_MAX_OBS_TOKENS" && v == "12000"));
        assert!(env.iter().any(|(k, v)| k == "ALOHAJET_COMPACT_TOOLS" && v == "1"));
    }

    #[test]
    fn descriptors_mapping_and_page_sanitization_match_contract() {
        let tools = browser_tool_descriptors();
        assert_eq!(tools.len(), 12);

        let m_open = map_aloha_tool_call(
            "browser_tabs",
            &json!({ "action": "open", "url": "https://example.com" }),
        )
        .unwrap();
        assert_eq!(m_open.select_tab_id, None);
        assert_eq!(m_open.name, "manage_tabs");
        assert_eq!(m_open.arguments["use"], json!(false));

        let m_click = map_aloha_tool_call(
            "browser_click",
            &json!({ "tabId": "tab-1", "alohaId": "a1", "clickType": "double" }),
        )
        .unwrap();
        assert_eq!(m_click.select_tab_id.as_deref(), Some("tab-1"));
        assert_eq!(m_click.name, "page_click");
        assert_eq!(m_click.arguments, json!({ "aloha_id": "a1", "click_type": "double" }));

        let m_type = map_aloha_tool_call(
            "browser_type",
            &json!({ "tabId": "tab-1", "alohaId": "a2", "text": "hello", "replace": false, "submit": true }),
        )
        .unwrap();
        assert_eq!(
            m_type.arguments,
            json!({ "aloha_id": "a2", "text": "hello", "replace": false, "submit": true })
        );

        assert_eq!(scoped_room_directory(Some("research"), "clips").unwrap(), "research/clips");
        assert!(scoped_room_directory(Some("research"), "../escape").is_err());
        assert!(scoped_room_directory(Some("research"), ".hidden").is_err());

        let raw = "Tab: \"My Article\"\nURL: https://example.com/a?secret=1\n<untrusted_page_markdown>\n<interactive_page_markdown>\n# Hello {aloha-id=\"b1\"}\n<script>alert(1)</script><div>Text</div>...\n</interactive_page_markdown>\n</untrusted_page_markdown>";
        let (fname, md, truncated) = sanitize_saved_page_markdown(raw, None);
        assert_eq!(fname, "My Article.md");
        assert!(truncated);
        assert!(md.contains("source: \"https://example.com/a\""));
        assert!(!md.contains("<script>"));
        assert!(!md.contains("aloha-id"));
        assert!(md.contains("`<div>`Text`</div>`"));
    }

    #[test]
    fn normalize_allowed_origin_and_sanitize_action_label() {
        assert_eq!(
            normalize_allowed_origin("HTTPS://Example.COM:443/path?access_token=secret#frag").as_deref(),
            Some("https://example.com")
        );
        assert_eq!(
            normalize_allowed_origin("http://127.0.0.1:8080/test").as_deref(),
            Some("http://127.0.0.1:8080")
        );
        assert_eq!(
            normalize_allowed_origin("http://example.com:80").as_deref(),
            Some("http://example.com")
        );
        assert_eq!(
            normalize_allowed_origin("https://[::1]:8443/x").as_deref(),
            Some("https://[::1]:8443")
        );
        assert_eq!(normalize_allowed_origin("https://user:pass@example.com"), None);
        assert_eq!(normalize_allowed_origin("https://*.example.com"), None);
        assert_eq!(normalize_allowed_origin("javascript:alert(1)"), None);
        assert_eq!(normalize_allowed_origin("chrome://settings"), None);
        assert_eq!(normalize_allowed_origin("file:///etc/passwd"), None);

        assert_eq!(sanitize_action_label("browser_type"), "browser_type");
        assert_eq!(
            sanitize_action_label("browser_type super_secret_password"),
            "browser_action"
        );
        assert_eq!(sanitize_action_label("https://example.com?token=abc"), "browser_action");
    }
}
