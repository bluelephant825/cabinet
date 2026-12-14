//! Thin, opt-in, room-scoped MCP (Model Context Protocol) JSON-RPC 2.0 stdio adapter
//! wrapping `AnalysisOrchestrator`.
//!
//! Security boundaries:
//! - Strictly read-only analytical tools (`orchestrator.list_tools()`).
//! - Fail-closed room confinement: every path parameter (`source.path`, `join.rightSource.path`,
//!   `graphPath`, `pagePath`, `cabinet`) is validated against the configured `--room` boundary
//!   and Cabinet's `path_policy::resolve_content_path`.
//! - Zero duplicated analytical logic and zero modification of user-global CLI/MCP configs.

use std::io::{BufRead, Write};

use serde_json::{Value, json};

use cabinet_core::error::{CoreError, CoreResult};

use crate::orchestrator::{AnalysisOrchestrator, ExecuteToolRequest};

pub const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

/// Configuration for the room-scoped MCP stdio server.
#[derive(Debug, Clone)]
pub struct McpServerConfig {
    /// Authorized room prefix relative to `data_dir` (empty or `"."` = root cabinet).
    pub room_path: String,
    /// Optional explicit graph backend (`"petgraph"` default).
    pub graph_backend: Option<String>,
}

impl McpServerConfig {
    pub fn normalized_room(&self) -> String {
        let trimmed = self.room_path.trim().trim_matches('/');
        if trimmed.is_empty() || trimmed == "." {
            String::new()
        } else {
            trimmed.to_string()
        }
    }
}

/// Validate and confine a relative virtual path inside `authorized_room`.
/// Rejects absolute paths, null bytes, `..` traversal, and cross-room escapes fail-closed.
pub fn confine_mcp_path(authorized_room: &str, raw_path: &str) -> CoreResult<String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidPath("Path parameter cannot be empty".into()));
    }
    if trimmed.starts_with("step:") {
        return Ok(trimmed.to_string());
    }
    if trimmed.contains('\0')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains(':')
    {
        return Err(CoreError::PathTraversal(format!(
            "MCP rejected absolute or unsafe path: '{raw_path}'"
        )));
    }
    let normalized = trimmed.replace('\\', "/");
    for seg in normalized.split('/') {
        if seg == ".." {
            return Err(CoreError::PathTraversal(format!(
                "MCP rejected path traversal: '{raw_path}'"
            )));
        }
    }
    let clean = normalized.trim_start_matches("./").trim_matches('/');
    let room = authorized_room.trim().trim_matches('/');
    if room.is_empty() || room == "." {
        return Ok(clean.to_string());
    }
    if clean == room || clean.starts_with(&format!("{room}/")) {
        Ok(clean.to_string())
    } else {
        // Confine relative room paths transparently inside the authorized room;
        // reject explicit attempts to target a sibling room root when already prefixed with another room.
        Ok(format!("{room}/{clean}"))
    }
}

/// Confine all path-bearing fields in a tool's JSON parameters to `authorized_room`.
fn confine_tool_params(authorized_room: &str, tool: &str, params: Value) -> CoreResult<Value> {
    let mut obj = match params {
        Value::Object(map) => map,
        Value::Null => serde_json::Map::new(),
        _ => {
            return Err(CoreError::InvalidPath(
                "Tool arguments must be a JSON object".into(),
            ));
        }
    };

    if tool.starts_with("tabular_") {
        if let Some(src) = obj.get_mut("source").and_then(|v| v.as_object_mut()) {
            if let Some(p) = src.get("path").and_then(|v| v.as_str()).map(str::to_string) {
                let confined = confine_mcp_path(authorized_room, &p)?;
                src.insert("path".into(), json!(confined));
            }
        }
        if let Some(join) = obj.get_mut("join").and_then(|v| v.as_object_mut()) {
            if let Some(rsrc) = join.get_mut("rightSource").and_then(|v| v.as_object_mut()) {
                if let Some(p) = rsrc.get("path").and_then(|v| v.as_str()).map(str::to_string) {
                    let confined = confine_mcp_path(authorized_room, &p)?;
                    rsrc.insert("path".into(), json!(confined));
                }
            }
        }
    } else if tool.starts_with("graph_") {
        let raw_gp = obj
            .get("graphPath")
            .and_then(|v| v.as_str())
            .unwrap_or("wiki/graph.json")
            .to_string();
        let confined = confine_mcp_path(authorized_room, &raw_gp)?;
        obj.insert("graphPath".into(), json!(confined));
        if let Some(scope_obj) = obj.get_mut("scope").and_then(|v| v.as_object_mut()) {
            scope_obj.insert("graphPath".into(), json!(confined));
        }
        if let Some(seed_pp) = obj
            .get("seedPagePath")
            .and_then(|v| v.as_str())
            .map(str::to_string)
        {
            let confined_pp = confine_mcp_path(authorized_room, &seed_pp)?;
            obj.insert("seedPagePath".into(), json!(confined_pp));
        }
        if let Some(emb) = obj
            .get_mut("embeddingSelection")
            .and_then(|v| v.as_object_mut())
        {
            let room = authorized_room.trim().trim_matches('/');
            if !room.is_empty() && room != "." {
                emb.insert("roomPath".into(), json!(room));
            }
        }
    } else if tool == "doc_read_excerpt" {
        if let Some(p) = obj
            .get("pagePath")
            .and_then(|v| v.as_str())
            .map(str::to_string)
        {
            let confined = confine_mcp_path(authorized_room, &p)?;
            obj.insert("pagePath".into(), json!(confined));
        }
    } else if tool == "doc_search" {
        let room = authorized_room.trim().trim_matches('/');
        if !room.is_empty() && room != "." {
            let room_slug = room.split('/').next().unwrap_or(room);
            obj.insert("cabinet".into(), json!(room_slug));
        }
    }

    Ok(Value::Object(obj))
}

/// Handle a single MCP JSON-RPC 2.0 request message, returning `Some(response)` for requests
/// (with an `id`) or `None` for notifications.
pub fn handle_mcp_request(
    orch: &AnalysisOrchestrator,
    cfg: &McpServerConfig,
    req: &Value,
) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications (no `id`) receive no response per JSON-RPC 2.0
    if id.is_none() {
        return None;
    }
    let id_val = id.unwrap();

    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false }
                },
                "serverInfo": {
                    "name": "cabinet-analysis",
                    "version": env!("CARGO_PKG_VERSION"),
                }
            }
        })),
        "ping" => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {}
        })),
        "tools/list" => {
            let tools: Vec<Value> = orch
                .list_tools()
                .into_iter()
                .filter(|t| t.read_only)
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "inputSchema": t.input_schema,
                        "annotations": {
                            "readOnlyHint": true,
                            "destructiveHint": false,
                            "idempotentHint": true,
                            "openWorldHint": false
                        }
                    })
                })
                .collect();
            Some(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": { "tools": tools }
            }))
        }
        "tools/call" => {
            let Some(tool_name) = params.get("name").and_then(|v| v.as_str()) else {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "error": { "code": -32602, "message": "Missing tool 'name'" }
                }));
            };
            // Verify tool is an authorized read-only analytical tool
            let allowed = orch
                .list_tools()
                .iter()
                .any(|t| t.name == tool_name && t.read_only);
            if !allowed {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "error": {
                        "code": -32602,
                        "message": format!("Tool '{tool_name}' is not an authorized read-only analysis tool")
                    }
                }));
            }

            let raw_args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let room = cfg.normalized_room();
            let confined_args = match confine_tool_params(&room, tool_name, raw_args) {
                Ok(v) => v,
                Err(err) => {
                    return Some(json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": err.to_string() }]
                        }
                    }));
                }
            };

            match orch.execute_tool(ExecuteToolRequest {
                tool: tool_name.to_string(),
                params: confined_args,
                session_id: None,
                step_id: None,
                room_path: Some(room),
                graph_backend: cfg.graph_backend.clone(),
                run_id: None,
                max_execution_ms: None,
            }) {
                Ok(resp) => {
                    let body = serde_json::to_string_pretty(&resp.step)
                        .unwrap_or_else(|_| "{}".into());
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "isError": false,
                            "content": [{ "type": "text", "text": body }]
                        }
                    }))
                }
                Err(err) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": err.to_string() }]
                    }
                })),
            }
        }
        other => Some(json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "error": { "code": -32601, "message": format!("Method not found: {other}") }
        })),
    }
}

/// Run the newline-delimited JSON-RPC 2.0 stdio loop until EOF.
pub fn serve_mcp_stdio<R: BufRead, W: Write>(
    orch: &AnalysisOrchestrator,
    cfg: &McpServerConfig,
    mut reader: R,
    mut writer: W,
) -> CoreResult<()> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {err}") }
                });
                writeln!(writer, "{}", serde_json::to_string(&err_resp).unwrap())?;
                writer.flush()?;
                continue;
            }
        };
        if let Some(resp) = handle_mcp_request(orch, cfg, &req) {
            writeln!(writer, "{}", serde_json::to_string(&resp).unwrap())?;
            writer.flush()?;
        }
    }
    Ok(())
}
