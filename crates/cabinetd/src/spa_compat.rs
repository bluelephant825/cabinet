use std::collections::HashMap;
use std::convert::Infallible;
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use futures_util::stream::{self, Stream};
use serde::Deserialize;
use serde_json::{Value as JsonValue, json};
use tokio::sync::broadcast::error::RecvError;

use cabinet_core::agents::{
    CreateConversationRequest, UpdateConversationRequest, create_conversation, delete_conversation,
    get_conversation, list_conversations, list_personas, update_conversation_meta,
};
use cabinet_core::assets::{
    delete_asset, parse_byte_range, read_asset_range, stat_asset, write_asset_atomic,
};
use cabinet_core::auth::AuthVerifyRequest;
use cabinet_core::documents::detect_document_sidecars;
use cabinet_core::error::CoreError;
use cabinet_core::files::{
    create_folder, create_page, delete_page_or_dir, move_page, read_page_data_json, rename_page,
    write_page_with_frontmatter,
};
use cabinet_core::git::{git_commit, git_diff, git_log, git_status};
use cabinet_core::rooms::{
    UpdateRoomRequest, delete_room, list_rooms, list_root_cabinets, patch_home_config,
    read_cabinet_manifest_json, set_active_cabinet, update_room_meta,
};
use cabinet_core::rss::{
    RssCache, RssFeed, RssRule, export_opml, extract_host, matching_rules, new_rss_id,
    parse_opml_import, read_rss_cache, read_rss_config, resolve_room_dir, valid_rss_id,
    write_rss_cache, write_rss_config,
};
use cabinet_core::runner::find_executable_on_path;
use cabinet_core::search::SearchScope;
use cabinet_core::ssrf::validate_public_http_url;

use crate::{
    ApiError, AppState, CabinetHintQuery, ConversationListQuery, SearchQuery, TreeQuery, is_truthy,
    sync_md_vpath,
};

const KB_AUTH_COOKIE: &str = "kb-auth";

fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for pair in raw.split(';') {
        let trimmed = pair.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == name {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

/// Browser-facing `/api/*` auth guard: enforces `kb-auth` cookie when `KB_PASSWORD` is enabled,
/// or allows direct loopback access when auth is disabled (mirroring Next.js middleware).
fn require_browser_auth(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    if !state.auth.status().enabled {
        return Ok(());
    }
    if let Some(auth_hdr) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if state.config.verify_bearer_token(Some(auth_hdr)).is_ok() {
            return Ok(());
        }
    }
    let token = extract_cookie(headers, KB_AUTH_COOKIE).unwrap_or_default();
    let res = state.auth.verify(&AuthVerifyRequest {
        token: Some(token),
        password: None,
    });
    if res.valid {
        Ok(())
    } else {
        Err(CoreError::Unauthorized.into())
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        // Health & static workspace config
        .route("/api/health", get(api_health))
        .route("/api/health/core", get(api_health_core))
        .route("/api/health/daemon", get(api_health_daemon))
        .route("/api/cloud/status", get(api_cloud_status))
        .route("/api/disclaimer", get(api_disclaimer))
        .route(
            "/api/color-palettes",
            get(api_color_palettes_get)
                .put(api_color_palettes_put)
                .post(api_color_palettes_post),
        )
        .route("/api/system/data-dir", get(api_system_data_dir))
        // Auth & Daemon WS bootstrap
        .route("/api/auth/check", get(api_auth_check))
        .route("/api/auth/login", post(api_auth_login))
        .route("/api/daemon/auth", get(api_daemon_auth))
        // Tree & Search
        .route("/api/tree", get(api_tree))
        .route("/api/search", get(api_search))
        // Pages CRUD (`src/lib/api/client.ts` parity)
        .route(
            "/api/pages/{*path}",
            get(api_page_get)
                .put(api_page_put)
                .post(api_page_post)
                .patch(api_page_patch)
                .delete(api_page_delete),
        )
        // Assets (ETag / 304 / Range 206 / binary-doc guard)
        .route(
            "/api/assets/{*path}",
            get(api_asset_get)
                .put(api_asset_put)
                .delete(api_asset_delete)
                .layer(DefaultBodyLimit::max(100 * 1024 * 1024)),
        )
        // Rooms & Cabinets
        .route(
            "/api/rooms",
            get(api_rooms_get)
                .patch(api_rooms_patch)
                .delete(api_rooms_delete),
        )
        .route("/api/rooms/active", post(api_rooms_active))
        .route(
            "/api/cabinets",
            get(api_cabinets_get).patch(api_cabinets_patch),
        )
        .route("/api/cabinets/classify", get(api_cabinets_classify))
        .route("/api/cabinets/overview", get(api_cabinets_overview))
        // Git
        .route("/api/git/commit", get(api_git_status).post(api_git_commit))
        .route("/api/git/pull", post(api_git_pull))
        .route("/api/git/log/{*path}", get(api_git_log_path))
        .route("/api/git/diff/{hash}", get(api_git_diff_hash))
        // Agents, Providers, Conversations & SSE Events
        .route(
            "/api/agents/config",
            get(api_agents_config_get).post(api_agents_config_post),
        )
        .route(
            "/api/agents/config/mcp-catalog",
            get(api_agents_mcp_catalog),
        )
        .route(
            "/api/agents/config/cabinet-env",
            get(api_agents_cabinet_env_get),
        )
        .route(
            "/api/agents/providers",
            get(api_agents_providers_get).put(api_agents_providers_put),
        )
        .route("/api/agents/providers/status", get(api_agents_providers_status))
        .route("/api/agents/providers/{id}/models", get(api_agents_provider_models))
        .route("/api/agents/providers/{id}/verify", post(api_agents_provider_verify))
        .route("/api/agents/personas", get(api_agents_personas))
        .route("/api/agents/library", get(api_agents_library))
        .route("/api/agents/channels", get(api_agents_channels))
        .route("/api/agents/tasks", get(api_agents_tasks))
        .route(
            "/api/agents/conversations",
            get(api_agents_conversations_list).post(api_agents_conversations_create),
        )
        .route(
            "/api/agents/conversations/events",
            get(api_agents_events_sse),
        )
        .route(
            "/api/agents/conversations/{id}/events",
            get(api_agents_conversation_events_sse),
        )
        .route(
            "/api/agents/conversations/{id}",
            get(api_agents_conversation_get)
                .patch(api_agents_conversation_patch)
                .delete(api_agents_conversation_delete),
        )
        .route("/api/agents/events", get(api_agents_events_sse))
        // Browser Bookmarks & native Chromium tab controls
        .route(
            "/api/browser/bookmarks",
            get(api_browser_bookmarks_get)
                .post(api_browser_bookmarks_post)
                .patch(api_browser_bookmarks_patch)
                .delete(api_browser_bookmarks_delete),
        )
        .route("/api/browser/frame-check", get(api_browser_frame_check))
        .route("/api/browser/launch", post(api_browser_launch))
        .route(
            "/api/browser/tabs",
            get(api_browser_tabs_get).post(api_browser_tabs_open),
        )
        .route(
            "/api/browser/tabs/{id}/activate",
            post(api_browser_tabs_activate),
        )
        .route("/api/browser/tabs/{id}/close", post(api_browser_tabs_close))
        .route(
            "/api/browser/tabs/{id}/navigate",
            post(api_browser_tabs_navigate),
        )
        .route("/api/browser/tabs/{id}/back", post(api_browser_tabs_back))
        .route(
            "/api/browser/tabs/{id}/forward",
            post(api_browser_tabs_forward),
        )
        .route(
            "/api/browser/tabs/{id}/reload",
            post(api_browser_tabs_reload),
        )
        .route(
            "/api/browser/tabs/{id}/fit-width",
            post(api_browser_tabs_fit_width),
        )
        .route("/api/browser/window/bounds", post(api_browser_window_noop))
        .route("/api/browser/window/focus", post(api_browser_window_noop))
        // Phase 9 workspace utilities: documents status, uploads, canvas, user profile, skills, history, public pages, telemetry
        .route("/api/documents/status", get(api_documents_status))
        .route("/api/documents/events", get(api_documents_events_sse))
        .route("/api/documents/open", post(api_documents_open))
        .route("/api/documents/close", post(api_documents_close))
        .route(
            "/api/documents/revision",
            get(api_documents_revision_get).post(api_documents_revision_post),
        )
        .route("/api/documents/asset", get(api_documents_asset))
        .route(
            "/api/documents/save",
            axum::routing::put(api_documents_save)
                .layer(DefaultBodyLimit::max(100 * 1024 * 1024)),
        )
        .route("/api/documents/save-copy", post(api_documents_save_copy))
        .route("/api/documents/recovery", get(api_documents_recovery))
        .route(
            "/api/documents/draft",
            axum::routing::put(api_documents_draft_put)
                .delete(api_documents_draft_delete)
                .layer(DefaultBodyLimit::max(50 * 1024 * 1024)),
        )
        .route("/api/documents/fonts/list", post(api_documents_fonts_list))
        .route(
            "/api/documents/pdf-composition/status",
            get(api_documents_pdf_composition_status),
        )
        .route(
            "/api/documents/pdf-composition/catalog",
            get(api_documents_pdf_composition_catalog),
        )
        .route(
            "/api/documents/pdf-composition/source",
            post(api_documents_pdf_composition_source),
        )
        .route(
            "/api/documents/pdf-composition/render",
            post(api_documents_pdf_composition_render),
        )
        .route(
            "/api/documents/pdf-composition/fonts/{filename}",
            get(api_documents_pdf_composition_font),
        )
        .route(
            "/api/documents/ocr/capabilities",
            get(api_documents_ocr_capabilities),
        )
        .route(
            "/api/documents/charts/resolve-batch",
            post(api_documents_charts_resolve_batch),
        )
        .route(
            "/api/documents/charts/schema",
            get(api_documents_charts_schema),
        )
        .route(
            "/api/documents/charts/catalog",
            get(api_documents_charts_schema),
        )
        .route("/api/llm-wiki/reader", get(api_llm_wiki_reader))
        .route("/api/llm-wiki/graph", get(api_llm_wiki_graph))
        .route(
            "/api/llm-wiki/workflow",
            get(api_llm_wiki_workflow_get).post(api_llm_wiki_workflow_post),
        )
        .route(
            "/api/upload/{*path}",
            post(api_upload_post).layer(DefaultBodyLimit::max(300 * 1024 * 1024)),
        )
        .route("/api/canvas", get(api_canvas_get).put(api_canvas_put))
        .route(
            "/api/user/profile",
            get(api_user_profile_get).put(api_user_profile_put),
        )
        .route("/api/agents/skills", get(api_agents_skills))
        .route("/api/agents/skills/scan", get(api_agents_skills_scan))
        .route("/api/history/activity", get(api_history_activity))
        .route("/api/history/file", get(api_history_file))
        .route(
            "/api/history/config",
            get(api_history_config_get).patch(api_history_config_patch),
        )
        .route("/api/pages/public", get(api_pages_public))
        .route("/api/pages/links", get(api_pages_links))
        .route("/api/browser/status", get(api_browser_status))
        .route("/api/browser/extensions", get(api_browser_extensions))
        .route(
            "/api/browser/automation/status",
            get(api_browser_automation_status),
        )
        .route("/api/data-locations", get(api_data_locations))
        .route(
            "/api/ingestion/inbox",
            get(api_ingestion_inbox_get).post(api_ingestion_inbox_post),
        )
        .route("/api/rss/state", get(api_rss_state))
        .route("/api/rss/articles", get(api_rss_articles))
        .route("/api/rss/export", get(api_rss_export))
        .route("/api/rss/action", post(api_rss_action))
        .route("/api/system/client-log", post(api_telemetry_noop))
        .route("/api/kb/pages/meta", post(api_kb_pages_meta))
        .route("/api/registry", get(api_registry))
        .route("/api/google-drive/mounts", get(api_google_drive_mounts))
        .route("/api/google-drive/tree", get(api_google_drive_tree))
        .route("/api/github/repo", get(api_github_repo))
        .route("/api/system/cabinet-manifest", get(api_system_cabinet_manifest))
        .route(
            "/api/system/diagnostics",
            get(api_system_diagnostics_get)
                .patch(api_system_diagnostics_patch)
                .delete(api_system_diagnostics_delete),
        )
        .route("/api/system/update", get(api_system_update))
        .route(
            "/api/telemetry/settings",
            get(api_telemetry_settings_get).post(api_telemetry_settings_post),
        )
        .route("/api/telemetry", post(api_telemetry_noop))
        .route("/api/{*rest}", axum::routing::any(api_not_found_json))
}

async fn api_health(State(state): State<AppState>) -> Json<JsonValue> {
    let install_kind = if cfg!(target_os = "windows") {
        "chromium-windows"
    } else {
        "chromium-macos"
    };
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "core": "rust",
        "installKind": install_kind,
        "dataDir": state.config.data_dir.to_string_lossy(),
    }))
}

async fn api_health_core(State(state): State<AppState>) -> Result<Json<JsonValue>, ApiError> {
    let indexed_pages = state.search.indexed_page_count()?;
    let db_status = state.db.status()?;
    Ok(Json(json!({
        "enabled": true,
        "healthy": true,
        "health": {
            "status": "ok",
            "version": env!("CARGO_PKG_VERSION"),
            "indexReady": state.search.is_ready(),
            "indexedPages": indexed_pages,
            "dbSchemaVersion": db_status.schema_version,
            "ptySessions": state.pty.active_count(),
            "scheduledJobs": state.scheduler.job_count(),
            "watcher": state.watcher.status(),
        },
        "info": {
            "version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "pid": std::process::id(),
            "uptimeSeconds": state.started_at.elapsed().as_secs(),
            "staticSpaEnabled": state.config.static_dir.is_some(),
        }
    })))
}

async fn api_health_daemon() -> Json<JsonValue> {
    Json(json!({
        "running": true,
        "status": "ok",
        "core": "rust",
    }))
}

async fn api_cloud_status() -> Json<JsonValue> {
    Json(json!({
        "cloud": false,
        "isCloud": false,
        "tier": "local",
    }))
}

async fn api_disclaimer() -> Json<JsonValue> {
    Json(json!({ "accepted": true }))
}

const COLOR_PALETTES_SEED_JSON: &str =
    include_str!("../../../src/components/settings/color-palettes.json");
const PASTEL_COLOR_PALETTES_SEED_JSON: &str =
    include_str!("../../../src/components/settings/pastel-color-palettes.json");

fn is_valid_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7
        && bytes[0] == b'#'
        && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

fn validate_and_sort_color_palettes(
    value: &JsonValue,
) -> Option<serde_json::Map<String, JsonValue>> {
    let obj = value.as_object()?;
    let mut entries: Vec<(String, Vec<JsonValue>)> = Vec::with_capacity(obj.len());
    for (name, colors_val) in obj {
        if name.trim().is_empty() {
            return None;
        }
        let arr = colors_val.as_array()?;
        if arr.len() != 6 {
            return None;
        }
        let mut normalized = Vec::with_capacity(6);
        for item in arr {
            let s = item.as_str()?;
            if !is_valid_hex_color(s) {
                return None;
            }
            normalized.push(JsonValue::String(s.to_ascii_uppercase()));
        }
        entries.push((name.clone(), normalized));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = serde_json::Map::new();
    for (name, colors) in entries {
        out.insert(name, JsonValue::Array(colors));
    }
    Some(out)
}

fn color_palettes_user_path(state: &AppState) -> std::path::PathBuf {
    state
        .config
        .data_dir
        .join(".agents")
        .join(".config")
        .join("color-palettes.json")
}

fn read_user_color_palettes(state: &AppState) -> Option<JsonValue> {
    let primary = color_palettes_user_path(state);
    let candidates = [
        primary,
        state
            .config
            .data_parent_dir
            .join(".agents")
            .join(".config")
            .join("color-palettes.json"),
    ];
    for candidate in candidates {
        if let Some(parsed) = read_json_file(&candidate) {
            if validate_and_sort_color_palettes(&parsed).is_some() {
                return Some(parsed);
            }
        }
    }
    None
}

fn write_user_color_palettes(
    state: &AppState,
    palettes: &serde_json::Map<String, JsonValue>,
) -> Result<(), ApiError> {
    let target = color_palettes_user_path(state);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(CoreError::Io)?;
    }
    let mut serialized = serde_json::to_string_pretty(&JsonValue::Object(palettes.clone()))
        .map_err(|e| CoreError::Internal(format!("color palettes json failed: {e}")))?;
    serialized.push('\n');
    let tmp = target.with_extension(format!("json.tmp-{}", std::process::id()));
    fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp, &target).map_err(CoreError::Io)?;
    Ok(())
}

async fn api_color_palettes_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let palettes = read_user_color_palettes(&state).unwrap_or_else(|| {
        serde_json::from_str::<JsonValue>(COLOR_PALETTES_SEED_JSON)
            .unwrap_or_else(|_| json!({}))
    });
    Ok(Json(json!({ "palettes": palettes })))
}

async fn api_color_palettes_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let ordered = payload
        .get("palettes")
        .and_then(validate_and_sort_color_palettes)
        .ok_or_else(|| CoreError::InvalidPath("Invalid palettes payload".into()))?;
    write_user_color_palettes(&state, &ordered)?;
    Ok(Json(json!({
        "ok": true,
        "palettes": JsonValue::Object(ordered),
    })))
}

async fn api_color_palettes_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    if payload.get("action").and_then(|v| v.as_str()) != Some("reset") {
        return Err(CoreError::InvalidPath("Invalid action".into()).into());
    }
    let seed = serde_json::from_str::<JsonValue>(PASTEL_COLOR_PALETTES_SEED_JSON)
        .map_err(|e| CoreError::Internal(format!("invalid pastel seed: {e}")))?;
    let ordered = validate_and_sort_color_palettes(&seed)
        .ok_or_else(|| CoreError::Internal("Invalid pastel color palettes file".into()))?;
    write_user_color_palettes(&state, &ordered)?;
    Ok(Json(json!({
        "ok": true,
        "palettes": JsonValue::Object(ordered),
    })))
}

async fn api_system_data_dir(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "dataDir": state.config.data_dir.to_string_lossy(),
        "dataParentDir": state.config.data_parent_dir.to_string_lossy(),
    })))
}

async fn api_auth_check(State(state): State<AppState>, headers: HeaderMap) -> Json<JsonValue> {
    if !state.auth.status().enabled {
        return Json(json!({ "authenticated": true, "authEnabled": false }));
    }
    let token = extract_cookie(&headers, KB_AUTH_COOKIE).unwrap_or_default();
    let res = state.auth.verify(&AuthVerifyRequest {
        token: Some(token),
        password: None,
    });
    Json(json!({ "authenticated": res.valid, "authEnabled": res.enabled }))
}

#[derive(Debug, Deserialize)]
struct LoginBody {
    password: Option<String>,
}

async fn api_auth_login(
    State(state): State<AppState>,
    Json(body): Json<LoginBody>,
) -> Response {
    if !state.auth.status().enabled {
        return (StatusCode::OK, Json(json!({ "ok": true }))).into_response();
    }
    let password = body.password.unwrap_or_default();
    let verified = state.auth.verify(&AuthVerifyRequest {
        token: None,
        password: Some(password.clone()),
    });
    if !verified.valid {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Invalid password" })),
        )
            .into_response();
    }
    let salt = std::env::var("CABINET_AUTH_SALT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "cabinet-kb-auth-v1".into());
    let iters = state.auth.status().pbkdf2_iterations;
    let cookie_val = cabinet_core::auth::derive_kb_auth_token(&password, &salt, iters);
    let mut headers = HeaderMap::new();
    let cookie_hdr = format!(
        "{KB_AUTH_COOKIE}={cookie_val}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        60 * 60 * 24 * 30
    );
    if let Ok(val) = HeaderValue::from_str(&cookie_hdr) {
        headers.insert(header::SET_COOKIE, val);
    }
    (StatusCode::OK, headers, Json(json!({ "ok": true }))).into_response()
}

async fn api_daemon_auth(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(String::from)
        .unwrap_or_else(|| format!("{}:{}", state.config.host, state.config.port));
    Ok(Json(json!({
        "token": state.config.bearer_token.clone().unwrap_or_default(),
        "wsOrigin": format!("ws://{host}"),
    })))
}

async fn api_tree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<TreeQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let show_hidden = is_truthy(params.show_hidden.as_deref());
    let fresh = is_truthy(params.fresh.as_deref());
    let nodes = state.tree.get_tree(show_hidden, fresh)?;
    Ok(Json(serde_json::to_value(nodes).unwrap_or_else(|_| json!([]))))
}

async fn api_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<SearchQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let scope = SearchScope::parse(params.scope.as_deref());
    let limit = params.limit.unwrap_or(50);
    let include_other_rooms = is_truthy(params.include_other_rooms.as_deref());
    let res = state.search.search(
        &params.q,
        scope,
        limit,
        params.cabinet.as_deref(),
        include_other_rooms,
    )?;
    Ok(Json(serde_json::to_value(res).unwrap_or_else(|_| json!({}))))
}

async fn api_page_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(vpath): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(read_page_data_json(&state.config.data_dir, &vpath)?))
}

#[derive(Debug, Deserialize)]
struct PagePutBody {
    content: Option<String>,
    frontmatter: Option<serde_json::Map<String, JsonValue>>,
}

async fn api_page_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(vpath): AxumPath<String>,
    Json(body): Json<PagePutBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = write_page_with_frontmatter(
        &state.config.data_dir,
        &vpath,
        body.content.as_deref().unwrap_or(""),
        body.frontmatter.as_ref(),
    )?;
    sync_md_vpath(&state, &res.path);
    state.tree.invalidate();
    state.events.publish("files", "file:written", Some(res.path));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
struct PagePostBody {
    kind: Option<String>,
    title: Option<String>,
}

async fn api_page_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(vpath): AxumPath<String>,
    Json(body): Json<PagePostBody>,
) -> Result<(StatusCode, Json<JsonValue>), ApiError> {
    require_browser_auth(&state, &headers)?;
    if body.kind.as_deref() == Some("folder") {
        let created = create_folder(&state.config.data_dir, &vpath)?;
        state.tree.invalidate();
        state.events.publish("files", "folder:created", Some(created));
        state.events.publish("tree", "tree:invalidated", None);
    } else {
        let res = create_page(&state.config.data_dir, &vpath, body.title.as_deref())?;
        sync_md_vpath(&state, &res.path);
        state.tree.invalidate();
        state.events.publish("files", "file:written", Some(res.path));
        state.events.publish("tree", "tree:invalidated", None);
    }
    Ok((StatusCode::CREATED, Json(json!({ "ok": true }))))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PagePatchBody {
    rename: Option<String>,
    to_parent: Option<String>,
}

async fn api_page_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(vpath): AxumPath<String>,
    Json(body): Json<PagePatchBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    if let Some(new_name) = body.rename {
        let old_name = vpath.rsplit('/').next().unwrap_or(&vpath).to_string();
        let new_path = rename_page(&state.config.data_dir, &vpath, &new_name)?;
        let _ = state.search.remove_page(&vpath);
        sync_md_vpath(&state, &new_path);
        state.tree.invalidate();
        state.events.publish("tree", "tree:invalidated", None);
        return Ok(Json(json!({
            "ok": true,
            "newPath": new_path,
            "references": {
                "linkCount": 0,
                "pageCount": 0,
                "undoToken": null,
                "oldName": old_name,
                "newName": new_name,
                "changedPages": [],
            }
        })));
    }
    let leaf = vpath.rsplit('/').next().unwrap_or(&vpath);
    let to_parent = body.to_parent.as_deref().unwrap_or("").trim_matches('/');
    let to_path = if to_parent.is_empty() {
        leaf.to_string()
    } else {
        format!("{to_parent}/{leaf}")
    };
    let moved = move_page(&state.config.data_dir, &vpath, &to_path)?;
    let _ = state.search.remove_page(&moved.from_path);
    sync_md_vpath(&state, &moved.to_path);
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "ok": true, "newPath": moved.to_path })))
}

async fn api_page_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(vpath): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = delete_page_or_dir(&state.config.data_dir, &vpath)?;
    let _ = state.search.remove_page(&res.path);
    state.tree.invalidate();
    state.events.publish("files", "file:deleted", Some(res.path));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "ok": true })))
}

async fn api_asset_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(asset_path): AxumPath<String>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let (fs_path, meta) = stat_asset(&state.config.data_dir, &asset_path)?;

    if let (Some(etag), Some(if_none_match)) = (
        meta.etag.as_deref(),
        headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()),
    ) {
        if if_none_match.trim() == etag {
            let mut resp_headers = HeaderMap::new();
            if let Ok(val) = HeaderValue::from_str(etag) {
                resp_headers.insert(header::ETAG, val);
            }
            resp_headers.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static(meta.cache_control),
            );
            return Ok((StatusCode::NOT_MODIFIED, resp_headers).into_response());
        }
    }

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(meta.content_type));
    resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(meta.cache_control));
    resp_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(ref etag) = meta.etag {
        if let Ok(val) = HeaderValue::from_str(etag) {
            resp_headers.insert(header::ETAG, val);
        }
    }

    if let Some(range_raw) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        match parse_byte_range(range_raw, meta.total_size) {
            Ok(Some(range)) => {
                let slice = read_asset_range(&fs_path, range)?;
                if let Ok(cr) = HeaderValue::from_str(&format!(
                    "bytes {}-{}/{}",
                    range.start, range.end, meta.total_size
                )) {
                    resp_headers.insert(header::CONTENT_RANGE, cr);
                }
                if let Ok(cl) = HeaderValue::from_str(&slice.len().to_string()) {
                    resp_headers.insert(header::CONTENT_LENGTH, cl);
                }
                return Ok((StatusCode::PARTIAL_CONTENT, resp_headers, slice).into_response());
            }
            Err(()) => {
                if let Ok(cr) = HeaderValue::from_str(&format!("bytes */{}", meta.total_size)) {
                    resp_headers.insert(header::CONTENT_RANGE, cr);
                }
                return Ok((StatusCode::RANGE_NOT_SATISFIABLE, resp_headers).into_response());
            }
            Ok(None) => {}
        }
    }

    let bytes = fs::read(&fs_path).map_err(CoreError::Io)?;
    if let Ok(cl) = HeaderValue::from_str(&bytes.len().to_string()) {
        resp_headers.insert(header::CONTENT_LENGTH, cl);
    }
    Ok((StatusCode::OK, resp_headers, bytes).into_response())
}

async fn api_asset_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(asset_path): AxumPath<String>,
    body: Bytes,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = write_asset_atomic(&state.config.data_dir, &asset_path, &body)?;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "ok": true, "path": res.path, "bytesWritten": res.bytes_written })))
}

async fn api_asset_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(asset_path): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = delete_asset(&state.config.data_dir, &asset_path)?;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "ok": true, "path": res.path })))
}

async fn api_rooms_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = list_rooms(&state.config.data_dir, &state.config.data_parent_dir)?;
    let reopen_room = res
        .home
        .last_active_room
        .clone()
        .or_else(|| res.default_room.clone());
    Ok(Json(json!({
        "rooms": res.rooms,
        "defaultRoom": res.default_room,
        "reopen": {
            "room": reopen_room,
            "path": res.home.last_active_path,
        }
    })))
}

async fn api_rooms_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<UpdateRoomRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let room = update_room_meta(&state.config.data_dir, payload)?;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "room": room })))
}

#[derive(Debug, Deserialize)]
struct DeleteRoomCompatQuery {
    path: Option<String>,
}

async fn api_rooms_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<DeleteRoomCompatQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let target = query
        .path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| CoreError::InvalidPath("path is required".into()))?;
    let res = delete_room(&state.config.data_dir, target)?;
    let _ = state.search.rebuild_index();
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({
        "ok": res.ok,
        "trashPath": res.trashed_to,
        "homeConfigUpdated": false,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveRoomBody {
    room: Option<String>,
    path: Option<String>,
    default_room: Option<String>,
}

async fn api_rooms_active(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ActiveRoomBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let home = patch_home_config(
        &state.config.data_parent_dir,
        body.room.as_deref(),
        body.path.as_deref().map(Some),
        body.default_room.as_deref(),
    )?;
    Ok(Json(json!({ "ok": true, "home": home })))
}

async fn api_cabinets_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let (cabinets, active_cabinet) =
        list_root_cabinets(&state.config.data_parent_dir, &state.config.data_dir);
    Ok(Json(json!({
        "cabinets": cabinets,
        "activeCabinet": active_cabinet,
    })))
}

#[derive(Debug, Deserialize)]
struct SwitchCabinetBody {
    name: Option<String>,
}

async fn api_cabinets_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SwitchCabinetBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let name = body
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CoreError::InvalidPath("name is required".into()))?;
    let active = set_active_cabinet(&state.config.data_parent_dir, name)?;
    Ok(Json(json!({
        "activeCabinet": active,
        "requiresRestart": true,
    })))
}

async fn api_git_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let status = git_status(&state.config.data_dir)?;
    Ok(Json(serde_json::to_value(status).unwrap_or_else(|_| json!({}))))
}

#[derive(Debug, Deserialize)]
struct ApiGitCommitBody {
    message: Option<String>,
}

async fn api_git_commit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ApiGitCommitBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let msg = body
        .message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Manual commit from KB");
    let res = git_commit(&state.config.data_dir, msg, &[])?;
    Ok(Json(json!({ "ok": true, "committed": !res.nothing_to_commit })))
}

#[derive(Debug, Deserialize)]
struct LimitQuery {
    limit: Option<usize>,
}

async fn api_git_log_path(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(vpath): AxumPath<String>,
    Query(q): Query<LimitQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let commits = git_log(
        &state.config.data_dir,
        Some(&vpath),
        q.limit.unwrap_or(50),
    )?;
    Ok(Json(json!({ "commits": commits })))
}

#[derive(Debug, Deserialize)]
struct DiffFileQuery {
    file: Option<String>,
}

async fn api_git_diff_hash(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(hash): AxumPath<String>,
    Query(q): Query<DiffFileQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = git_diff(&state.config.data_dir, &hash, q.file.as_deref())?;
    Ok(Json(json!({ "diff": res.diff })))
}

struct ProviderSpec {
    id: &'static str,
    name: &'static str,
    icon: &'static str,
    icon_asset: Option<&'static str>,
    commands: &'static [&'static str],
    default_adapter_type: &'static str,
    supports_terminal_resume: bool,
    install_message: &'static str,
    install_cmd: &'static str,
    verify_cmd: &'static str,
}

const PROVIDER_SPECS: &[ProviderSpec] = &[
    ProviderSpec {
        id: "claude-code",
        name: "Claude Code",
        icon: "sparkles",
        icon_asset: Some("/providers/claude.svg"),
        commands: &["claude"],
        default_adapter_type: "claude_local",
        supports_terminal_resume: true,
        install_message: "Claude CLI not found. Install with: npm install -g @anthropic-ai/claude-code",
        install_cmd: "npm install -g @anthropic-ai/claude-code",
        verify_cmd: "claude --version",
    },
    ProviderSpec {
        id: "codex-cli",
        name: "Codex CLI",
        icon: "bot",
        icon_asset: Some("/providers/openai.png"),
        commands: &["codex"],
        default_adapter_type: "codex_local",
        supports_terminal_resume: true,
        install_message: "Codex CLI not found. Install with: npm i -g @openai/codex",
        install_cmd: "npm i -g @openai/codex",
        verify_cmd: "codex --version",
    },
    ProviderSpec {
        id: "antigravity-cli",
        name: "Antigravity CLI",
        icon: "antigravity",
        icon_asset: Some("/providers/antigravity.svg"),
        commands: &["agy"],
        default_adapter_type: "antigravity_local",
        supports_terminal_resume: false,
        install_message: "Antigravity CLI not found. Install with: curl -fsSL https://antigravity.google/cli/install.sh | bash",
        install_cmd: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        verify_cmd: "agy --version",
    },
    ProviderSpec {
        id: "gemini-cli",
        name: "Gemini CLI (API key / enterprise)",
        icon: "gemini",
        icon_asset: Some("/providers/gemini.svg"),
        commands: &["gemini"],
        default_adapter_type: "gemini_local",
        supports_terminal_resume: true,
        install_message: "Gemini CLI not found. Install with: npm i -g @google/gemini-cli@latest",
        install_cmd: "npm i -g @google/gemini-cli@latest",
        verify_cmd: "gemini --version",
    },
    ProviderSpec {
        id: "cursor-cli",
        name: "Cursor CLI",
        icon: "cursor",
        icon_asset: Some("/providers/cursor.svg"),
        commands: &["agent", "cursor-agent"],
        default_adapter_type: "cursor_local",
        supports_terminal_resume: false,
        install_message: "Cursor CLI not found. Install with: curl https://cursor.com/install -fsSL | bash",
        install_cmd: "curl https://cursor.com/install -fsSL | bash",
        verify_cmd: "cursor-agent --version",
    },
    ProviderSpec {
        id: "opencode",
        name: "OpenCode",
        icon: "opencode",
        icon_asset: Some("/providers/opencode.svg"),
        commands: &["opencode"],
        default_adapter_type: "opencode_local",
        supports_terminal_resume: false,
        install_message: "OpenCode not found. Install with: npm i -g opencode-ai",
        install_cmd: "npm i -g opencode-ai",
        verify_cmd: "opencode --version",
    },
    ProviderSpec {
        id: "pi",
        name: "Pi",
        icon: "pi",
        icon_asset: Some("/providers/pi.svg"),
        commands: &["pi"],
        default_adapter_type: "pi_local",
        supports_terminal_resume: false,
        install_message: "Pi CLI not found. Install with: npm i -g @pi/cli",
        install_cmd: "npm i -g @pi/cli",
        verify_cmd: "pi --version",
    },
    ProviderSpec {
        id: "grok-cli",
        name: "Grok CLI",
        icon: "grok",
        icon_asset: Some("/providers/grok.svg"),
        commands: &["grok"],
        default_adapter_type: "grok_local",
        supports_terminal_resume: false,
        install_message: "Grok CLI not found. Install with: curl -fsSL https://x.ai/cli/install.sh | bash",
        install_cmd: "curl -fsSL https://x.ai/cli/install.sh | bash",
        verify_cmd: "grok --version",
    },
    ProviderSpec {
        id: "copilot-cli",
        name: "GitHub Copilot CLI",
        icon: "copilot",
        icon_asset: Some("/providers/copilot.svg"),
        commands: &["copilot"],
        default_adapter_type: "copilot_local",
        supports_terminal_resume: false,
        install_message: "GitHub Copilot CLI not found. Install with: npm install -g @github/copilot",
        install_cmd: "npm install -g @github/copilot",
        verify_cmd: "copilot --version",
    },
    ProviderSpec {
        id: "ollama",
        name: "Ollama",
        icon: "ollama",
        icon_asset: None,
        commands: &["ollama"],
        default_adapter_type: "ollama_local",
        supports_terminal_resume: false,
        install_message: "Ollama not found. Install from https://ollama.com",
        install_cmd: "ollama pull llama3",
        verify_cmd: "ollama --version",
    },
];

fn claude_effort_levels() -> JsonValue {
    json!([
        { "id": "low", "name": "Low", "description": "Quick, minimal reasoning" },
        { "id": "medium", "name": "Medium", "description": "Balanced depth" },
        { "id": "high", "name": "High", "description": "Thorough reasoning" },
        { "id": "xhigh", "name": "Extra High", "description": "Recommended for hardest tasks" },
        { "id": "max", "name": "Max", "description": "Deepest reasoning, no token cap" },
    ])
}

fn codex_effort_levels() -> JsonValue {
    json!([
        { "id": "none", "name": "None", "description": "Skip extra reasoning tokens" },
        { "id": "low", "name": "Low", "description": "Faster, lighter reasoning" },
        { "id": "medium", "name": "Medium", "description": "Balanced depth" },
        { "id": "high", "name": "High", "description": "More deliberate reasoning" },
        { "id": "xhigh", "name": "Extra High", "description": "Deepest reasoning" },
    ])
}

fn static_models_for_provider(id: &str) -> JsonValue {
    match id {
        "claude-code" => {
            let eff = claude_effort_levels();
            json!([
                { "id": "fable", "name": "Claude Fable 5", "description": "Most powerful model", "effortLevels": eff },
                { "id": "opus", "name": "Claude Opus 4.8", "description": "Most intelligent Opus", "effortLevels": eff },
                { "id": "opus[1m]", "name": "Claude Opus 4.8 (1M context)", "effortLevels": eff },
                { "id": "sonnet", "name": "Claude Sonnet 5", "description": "Fast and capable", "effortLevels": eff },
                { "id": "sonnet[1m]", "name": "Claude Sonnet 5 (1M context)", "effortLevels": eff },
                { "id": "opusplan", "name": "Opus + Sonnet (opusplan)", "effortLevels": eff },
                { "id": "haiku", "name": "Claude Haiku 4.5", "description": "Fastest responses", "effortLevels": [] },
            ])
        }
        "codex-cli" => {
            let eff = codex_effort_levels();
            json!([
                { "id": "gpt-5.5", "name": "GPT-5.5", "effortLevels": eff },
                { "id": "gpt-5.4", "name": "GPT-5.4", "effortLevels": eff },
                { "id": "gpt-5.4-mini", "name": "GPT-5.4 Mini", "effortLevels": eff },
                { "id": "gpt-5.3-codex", "name": "GPT-5.3 Codex", "effortLevels": eff },
                { "id": "gpt-5.2", "name": "GPT-5.2", "effortLevels": eff },
                { "id": "o3", "name": "o3", "requires": "api_key" },
                { "id": "o4-mini", "name": "o4-mini", "requires": "api_key" },
            ])
        }
        "antigravity-cli" => json!([
            { "id": "gemini-3.8-flash-high", "name": "Gemini 3.8 Flash (High)" },
            { "id": "gemini-3.8-flash-medium", "name": "Gemini 3.8 Flash (Medium)" },
            { "id": "gemini-3.8-flash-low", "name": "Gemini 3.8 Flash (Low)" },
            { "id": "gemini-3.7-flash-high", "name": "Gemini 3.7 Flash (High)" },
            { "id": "gemini-3.7-flash-medium", "name": "Gemini 3.7 Flash (Medium)" },
            { "id": "gemini-3.7-flash-low", "name": "Gemini 3.7 Flash (Low)" },
            { "id": "gemini-3.6-flash-high", "name": "Gemini 3.6 Flash (High)" },
            { "id": "gemini-3.1-pro-high", "name": "Gemini 3.1 Pro (High)" },
            { "id": "gemini-3.1-pro-low", "name": "Gemini 3.1 Pro (Low)" },
            { "id": "claude-sonnet-4-6", "name": "Claude Sonnet 4.6 (Thinking)" },
            { "id": "claude-opus-4-6-thinking", "name": "Claude Opus 4.6 (Thinking)" },
            { "id": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)" },
        ]),
        "gemini-cli" => json!([
            { "id": "auto", "name": "Auto (recommended)" },
            { "id": "gemini-2.5-pro", "name": "Gemini 2.5 Pro" },
            { "id": "gemini-2.5-flash", "name": "Gemini 2.5 Flash" },
        ]),
        "copilot-cli" => json!([
            { "id": "auto", "name": "Auto (recommended)" },
            { "id": "gpt-5.4", "name": "GPT-5.4" },
            { "id": "claude-sonnet-4.6", "name": "Claude Sonnet 4.6" },
            { "id": "gemini-3.1-pro", "name": "Gemini 3.1 Pro" },
        ]),
        "cursor-cli" => json!([
            { "id": "auto", "name": "Auto" },
        ]),
        "grok-cli" => json!([
            { "id": "grok-4.5", "name": "Grok 4.5" },
        ]),
        _ => json!([]),
    }
}

fn effort_levels_for_provider(id: &str) -> JsonValue {
    match id {
        "claude-code" => claude_effort_levels(),
        "codex-cli" => codex_effort_levels(),
        _ => json!([]),
    }
}

fn read_providers_settings_file(data_dir: &std::path::Path) -> JsonValue {
    let path = data_dir.join(".agents").join(".config").join("providers.json");
    read_json_file(&path).unwrap_or_else(|| json!({}))
}

fn resolve_provider_binary(spec: &ProviderSpec) -> Option<String> {
    for cmd in spec.commands {
        if let Some(p) = find_executable_on_path(cmd) {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

async fn api_agents_providers_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let settings = read_providers_settings_file(&state.config.data_dir);
    let disabled_ids: Vec<String> = settings
        .get("disabledProviderIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let mut providers = Vec::with_capacity(PROVIDER_SPECS.len());
    let mut first_available_enabled: Option<String> = None;

    for spec in PROVIDER_SPECS {
        let resolved = resolve_provider_binary(spec);
        let available = resolved.is_some();
        let enabled = !disabled_ids.iter().any(|d| d == spec.id);
        if available && enabled && first_available_enabled.is_none() {
            first_available_enabled = Some(spec.id.to_string());
        }
        providers.push(json!({
            "id": spec.id,
            "name": spec.name,
            "type": "cli",
            "icon": spec.icon,
            "iconAsset": spec.icon_asset,
            "installMessage": spec.install_message,
            "installSteps": [
                {
                    "title": format!("Install {}", spec.name),
                    "detail": "Run in your terminal:",
                    "command": spec.install_cmd,
                },
                {
                    "title": "Verify setup",
                    "detail": "Confirm the CLI responds:",
                    "command": spec.verify_cmd,
                },
            ],
            "models": static_models_for_provider(spec.id),
            "effortLevels": effort_levels_for_provider(spec.id),
            "dynamicModels": spec.id == "antigravity-cli" || spec.id == "ollama",
            "defaultAdapterType": spec.default_adapter_type,
            "adapters": [
                {
                    "type": spec.default_adapter_type,
                    "name": spec.name,
                    "description": format!("Run {} locally", spec.name),
                    "experimental": false,
                    "executionEngine": "structured",
                    "supportsDetachedRuns": true,
                    "supportsSessionResume": spec.supports_terminal_resume,
                }
            ],
            "supportsTerminalResume": spec.supports_terminal_resume,
            "enabled": enabled,
            "usage": {
                "agentSlugs": [],
                "jobs": [],
                "agentCount": 0,
                "jobCount": 0,
                "totalCount": 0,
            },
            "available": available,
            "installed": available,
            "authenticated": available,
            "binaryPath": resolved,
        }));
    }

    let default_provider = settings
        .get("defaultProvider")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .or(first_available_enabled)
        .unwrap_or_else(|| "claude-code".to_string());
    let default_model = settings
        .get("defaultModel")
        .and_then(|v| v.as_str())
        .map(|s| json!(s))
        .unwrap_or(JsonValue::Null);
    let default_effort = settings
        .get("defaultEffort")
        .and_then(|v| v.as_str())
        .map(|s| json!(s))
        .unwrap_or(JsonValue::Null);

    Ok(Json(json!({
        "providers": providers,
        "defaultProvider": default_provider,
        "defaultModel": default_model,
        "defaultEffort": default_effort,
    })))
}

async fn api_agents_providers_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let config_dir = state.config.data_dir.join(".agents").join(".config");
    fs::create_dir_all(&config_dir).map_err(CoreError::Io)?;
    let target = config_dir.join("providers.json");

    let mut next = serde_json::Map::new();
    if let Some(dp) = body.get("defaultProvider").and_then(|v| v.as_str()) {
        next.insert("defaultProvider".into(), json!(dp));
    }
    if let Some(dm) = body.get("defaultModel").and_then(|v| v.as_str()) {
        if !dm.trim().is_empty() {
            next.insert("defaultModel".into(), json!(dm));
        }
    }
    if let Some(de) = body.get("defaultEffort").and_then(|v| v.as_str()) {
        if !de.trim().is_empty() {
            next.insert("defaultEffort".into(), json!(de));
        }
    }
    let disabled: Vec<String> = body
        .get("disabledProviderIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if !disabled.is_empty() {
        next.insert("disabledProviderIds".into(), json!(disabled));
    }

    let settings_val = JsonValue::Object(next);
    let serialized = serde_json::to_string_pretty(&settings_val)
        .map_err(|e| CoreError::Internal(format!("providers.json serialize failed: {e}")))?;
    let tmp = config_dir.join(format!("providers.json.tmp-{}", std::process::id()));
    fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp, &target).map_err(CoreError::Io)?;

    Ok(Json(json!({
        "ok": true,
        "settings": settings_val,
        "usage": {},
        "migrationsApplied": 0,
    })))
}

async fn api_agents_providers_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let mut results = Vec::with_capacity(PROVIDER_SPECS.len());
    let mut any_ready = false;
    for spec in PROVIDER_SPECS {
        let available = resolve_provider_binary(spec).is_some();
        if available {
            any_ready = true;
        }
        results.push(json!({
            "id": spec.id,
            "name": spec.name,
            "available": available,
            "authenticated": available,
        }));
    }
    Ok(Json(json!({
        "providers": results,
        "anyReady": any_ready,
    })))
}

async fn api_agents_provider_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let Some(spec) = PROVIDER_SPECS.iter().find(|s| s.id == id) else {
        return Err(CoreError::NotFound(format!("provider: {id}")).into());
    };
    let models = static_models_for_provider(spec.id);
    Ok(Json(json!({
        "providerId": spec.id,
        "models": models,
        "cached": false,
        "dynamic": false,
        "ttlMs": 60_000,
    })))
}

async fn api_agents_provider_verify(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let Some(spec) = PROVIDER_SPECS.iter().find(|s| s.id == id) else {
        return Err(CoreError::NotFound(format!("provider: {id}")).into());
    };
    let started = std::time::Instant::now();
    let Some(bin_path) = resolve_provider_binary(spec) else {
        return Ok(Json(json!({
            "status": "not_installed",
            "failedStepTitle": format!("Install {}", spec.name),
            "command": spec.verify_cmd,
            "exitCode": JsonValue::Null,
            "signal": JsonValue::Null,
            "output": "",
            "stderr": format!("{} binary not found on PATH", spec.name),
            "durationMs": started.elapsed().as_millis() as u64,
            "hint": spec.install_message,
        })));
    };
    let out = std::process::Command::new(&bin_path)
        .arg("--version")
        .output();
    let duration_ms = started.elapsed().as_millis() as u64;
    match out {
        Ok(o) => {
            let stdout = String::from_utf8_lossy(&o.stdout).to_string();
            let stderr = String::from_utf8_lossy(&o.stderr).to_string();
            let pass = o.status.success();
            Ok(Json(json!({
                "status": if pass { "pass" } else { "other_error" },
                "failedStepTitle": if pass { "" } else { "Verify setup" },
                "command": spec.verify_cmd,
                "exitCode": o.status.code(),
                "signal": JsonValue::Null,
                "output": stdout,
                "stderr": stderr,
                "durationMs": duration_ms,
                "hint": if pass { JsonValue::Null } else { json!("Verify command exited non-zero.") },
            })))
        }
        Err(err) => Ok(Json(json!({
            "status": "other_error",
            "failedStepTitle": "Verify setup",
            "command": spec.verify_cmd,
            "exitCode": JsonValue::Null,
            "signal": JsonValue::Null,
            "output": "",
            "stderr": err.to_string(),
            "durationMs": duration_ms,
            "hint": err.to_string(),
        }))),
    }
}

async fn api_telemetry_settings_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let path = state
        .config
        .data_parent_dir
        .join(".cabinet-state")
        .join("telemetry-settings.json");
    let enabled = read_json_file(&path)
        .and_then(|v| v.get("enabled").and_then(|b| b.as_bool()))
        .unwrap_or(false);
    let env_disabled = std::env::var("CABINET_TELEMETRY_DISABLED").as_deref() == Ok("1");
    Ok(Json(json!({
        "enabled": enabled && !env_disabled,
        "envDisabled": env_disabled,
    })))
}

async fn api_telemetry_settings_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let state_dir = state.config.data_parent_dir.join(".cabinet-state");
    fs::create_dir_all(&state_dir).map_err(CoreError::Io)?;
    let target = state_dir.join("telemetry-settings.json");
    let _ = fs::write(&target, serde_json::to_string_pretty(&json!({ "enabled": enabled })).unwrap_or_default());
    Ok(Json(json!({ "enabled": enabled })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompatAgentQuery {
    cabinet: Option<String>,
    cabinet_path: Option<String>,
    include_other_rooms: Option<String>,
}

fn persona_to_frontend_json(p: &cabinet_core::agents::PersonaSummary) -> JsonValue {
    let cab = p.cabinet.clone().unwrap_or_else(|| ".".into());
    json!({
        "slug": p.slug,
        "name": p.title,
        "title": p.title,
        "emoji": "",
        "role": p.role.clone().unwrap_or_default(),
        "active": true,
        "department": p.department,
        "provider": p.provider,
        "tags": p.tags,
        "cabinet": p.cabinet,
        "cabinetPath": cab,
    })
}

fn conversation_summary_to_frontend_json(c: &cabinet_core::agents::ConversationSummary) -> JsonValue {
    let agent_slug = c
        .agent
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("assistant");
    let started_at = c
        .created_at
        .clone()
        .or_else(|| c.updated_at.clone())
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    let cab = c.cabinet.clone().unwrap_or_else(|| ".".into());
    json!({
        "id": c.id,
        "agentSlug": agent_slug,
        "agent": agent_slug,
        "cabinetPath": cab,
        "cabinet": c.cabinet,
        "title": c.title.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| "Untitled task".into()),
        "trigger": "manual",
        "status": c.status.clone().unwrap_or_else(|| "completed".into()),
        "startedAt": started_at,
        "createdAt": c.created_at,
        "updatedAt": c.updated_at,
        "promptPath": "",
        "transcriptPath": "",
        "mentionedPaths": [],
        "turnCount": c.turn_count,
    })
}

fn conversation_detail_to_frontend_json(d: &cabinet_core::agents::ConversationDetail) -> JsonValue {
    let mut val = serde_json::to_value(d).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        let agent_slug = d
            .agent
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("assistant");
        obj.insert("agentSlug".into(), json!(agent_slug));
        obj.insert(
            "cabinetPath".into(),
            json!(d.cabinet.clone().unwrap_or_else(|| ".".into())),
        );
        obj.insert(
            "startedAt".into(),
            json!(
                d.created_at
                    .clone()
                    .or_else(|| d.updated_at.clone())
                    .unwrap_or_else(|| Utc::now().to_rfc3339())
            ),
        );
        obj.entry("trigger".to_string())
            .or_insert_with(|| json!("manual"));
        obj.entry("status".to_string())
            .or_insert_with(|| json!("completed"));
        obj.entry("promptPath".to_string())
            .or_insert_with(|| json!(""));
        obj.entry("transcriptPath".to_string())
            .or_insert_with(|| json!(""));
        obj.entry("mentionedPaths".to_string())
            .or_insert_with(|| json!([]));
    }
    val
}

async fn api_agents_personas(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CompatAgentQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let cab = q.cabinet.as_deref().or(q.cabinet_path.as_deref());
    let include_other = is_truthy(q.include_other_rooms.as_deref()) || cab.is_none();
    let personas = list_personas(&state.config.data_dir, cab, include_other)?;
    let mapped: Vec<JsonValue> = personas.iter().map(persona_to_frontend_json).collect();
    Ok(Json(json!({ "personas": mapped })))
}

async fn api_agents_conversations_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ConversationListQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let include_other = is_truthy(q.include_other_rooms.as_deref()) || q.cabinet.is_none();
    let conversations = list_conversations(
        &state.config.data_dir,
        q.cabinet.as_deref(),
        include_other,
        q.limit.unwrap_or(200),
    )?;
    let mapped: Vec<JsonValue> = conversations
        .iter()
        .map(conversation_summary_to_frontend_json)
        .collect();
    Ok(Json(json!({ "conversations": mapped })))
}

async fn api_agents_conversations_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateConversationRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let detail = create_conversation(&state.config.data_dir, payload)?;
    state
        .events
        .publish("agents", "conversation:created", Some(detail.id.clone()));
    Ok(Json(json!({ "conversation": conversation_detail_to_frontend_json(&detail) })))
}

async fn api_agents_conversation_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<CabinetHintQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let detail = get_conversation(&state.config.data_dir, &id, q.cabinet.as_deref())?;
    Ok(Json(conversation_detail_to_frontend_json(&detail)))
}

async fn api_agents_conversation_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<UpdateConversationRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let detail = update_conversation_meta(&state.config.data_dir, &id, payload)?;
    state
        .events
        .publish("agents", "conversation:updated", Some(detail.id.clone()));
    Ok(Json(conversation_detail_to_frontend_json(&detail)))
}

async fn api_agents_conversation_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<CabinetHintQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = delete_conversation(&state.config.data_dir, &id, q.cabinet.as_deref())?;
    state
        .events
        .publish("agents", "conversation:deleted", Some(res.id));
    Ok(Json(json!({ "ok": true })))
}

async fn api_agents_events_sse(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let rx = state.events.subscribe();
    let stream = stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(evt) if evt.channel == "agents" || evt.channel == "scheduler" => {
                    if let Ok(json_str) = serde_json::to_string(&evt) {
                        let sse_evt = Event::default().event(&evt.event_type).data(json_str);
                        return Some((Ok(sse_evt), rx));
                    }
                }
                Ok(_) | Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => return None,
            }
        }
    });
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(20))
            .text("ping"),
    ))
}

const CHROME_EPOCH_OFFSET_US: u128 = 11_644_473_600_000_000;

fn chrome_now_string() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    (ms.saturating_mul(1000).saturating_add(CHROME_EPOCH_OFFSET_US)).to_string()
}

fn normalize_bookmark_tags(value: Option<&JsonValue>) -> Vec<String> {
    value
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn normalize_bookmark_url(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return "about:blank".to_string();
    }
    let has_scheme = trimmed.find(':').is_some_and(|idx| {
        idx > 0
            && trimmed[..idx]
                .chars()
                .enumerate()
                .all(|(i, c)| {
                    if i == 0 {
                        c.is_ascii_alphabetic()
                    } else {
                        c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')
                    }
                })
    });
    if has_scheme || trimmed.starts_with("//") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    }
}

fn sanitize_bookmark_node(input: &JsonValue) -> Option<JsonValue> {
    let obj = input.as_object()?;
    let node_type = obj.get("type")?.as_str()?;
    let id = obj.get("id")?.as_str()?.to_string();
    let name = obj.get("name")?.as_str()?.to_string();
    let now = chrome_now_string();
    match node_type {
        "url" => {
            let url = obj.get("url")?.as_str()?.to_string();
            let date_added = obj
                .get("date_added")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or(now);
            let date_last_used = obj
                .get("date_last_used")
                .and_then(|v| v.as_str())
                .unwrap_or("0")
                .to_string();
            let tags = normalize_bookmark_tags(obj.get("tags"));
            let mut out = json!({
                "id": id,
                "name": name,
                "type": "url",
                "url": if url.is_empty() { "about:blank".to_string() } else { url },
                "date_added": date_added,
                "date_last_used": date_last_used,
                "tags": tags,
            });
            if let Some(meta) = obj.get("meta_info").filter(|v| v.is_object()) {
                out["meta_info"] = meta.clone();
            }
            Some(out)
        }
        "folder" => {
            let children: Vec<JsonValue> = obj
                .get("children")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(sanitize_bookmark_node).collect())
                .unwrap_or_default();
            let date_added = obj
                .get("date_added")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| now.clone());
            let date_modified = obj
                .get("date_modified")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or(now);
            Some(json!({
                "id": id,
                "name": name,
                "type": "folder",
                "date_added": date_added,
                "date_modified": date_modified,
                "children": children,
            }))
        }
        _ => None,
    }
}

fn sanitize_bookmark_root(input: Option<&JsonValue>, fallback_name: &str, fallback_id: &str) -> JsonValue {
    if let Some(node) = input.and_then(sanitize_bookmark_node) {
        if node.get("type").and_then(|v| v.as_str()) == Some("folder") {
            return node;
        }
    }
    let now = chrome_now_string();
    json!({
        "id": fallback_id,
        "name": fallback_name,
        "type": "folder",
        "date_added": now,
        "date_modified": now,
        "children": [],
    })
}

fn compute_bookmarks_checksum(roots: &JsonValue) -> String {
    let payload = json!({ "roots": roots, "version": 1 });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    sha256_hex(&bytes)[..40].to_string()
}

fn sanitize_bookmark_file(raw: Option<&JsonValue>) -> JsonValue {
    let roots_obj = raw.and_then(|v| v.get("roots"));
    let roots = json!({
        "bookmark_bar": sanitize_bookmark_root(
            roots_obj.and_then(|r| r.get("bookmark_bar")),
            "Bookmarks bar",
            "1",
        ),
        "other": sanitize_bookmark_root(
            roots_obj.and_then(|r| r.get("other")),
            "Other bookmarks",
            "2",
        ),
    });
    let checksum = compute_bookmarks_checksum(&roots);
    json!({
        "checksum": checksum,
        "roots": roots,
        "version": 1,
    })
}

fn bookmarks_file_path(state: &AppState) -> std::path::PathBuf {
    state.config.data_parent_dir.join("bookmarks.json")
}

fn read_bookmarks_file(state: &AppState) -> JsonValue {
    let primary = bookmarks_file_path(state);
    if let Some(raw) = read_json_file(&primary) {
        return sanitize_bookmark_file(Some(&raw));
    }
    sanitize_bookmark_file(None)
}

fn write_bookmarks_file(state: &AppState, bookmarks: &mut JsonValue) -> Result<(), ApiError> {
    if let Some(roots) = bookmarks.get("roots").cloned() {
        bookmarks["checksum"] = json!(compute_bookmarks_checksum(&roots));
        bookmarks["version"] = json!(1);
    }
    let target = bookmarks_file_path(state);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(CoreError::Io)?;
    }
    let mut serialized = serde_json::to_string_pretty(bookmarks)
        .map_err(|e| CoreError::Internal(format!("bookmarks json failed: {e}")))?;
    serialized.push('\n');
    let tmp = target.with_extension(format!("json.tmp-{}", std::process::id()));
    fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp, &target).map_err(CoreError::Io)?;
    Ok(())
}

fn collect_max_bookmark_id(node: &JsonValue, max_id: &mut u64) {
    if let Some(id_num) = node
        .get("id")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<u64>().ok())
    {
        if id_num > *max_id {
            *max_id = id_num;
        }
    }
    if let Some(children) = node.get("children").and_then(|v| v.as_array()) {
        for child in children {
            collect_max_bookmark_id(child, max_id);
        }
    }
}

fn next_bookmark_id(bookmarks: &JsonValue) -> String {
    let mut max_id = 0u64;
    if let Some(bar) = bookmarks.pointer("/roots/bookmark_bar") {
        collect_max_bookmark_id(bar, &mut max_id);
    }
    if let Some(other) = bookmarks.pointer("/roots/other") {
        collect_max_bookmark_id(other, &mut max_id);
    }
    (max_id + 1).to_string()
}

fn find_folder_mut<'a>(folder: &'a mut JsonValue, folder_id: &str) -> Option<&'a mut JsonValue> {
    if folder.get("type").and_then(|v| v.as_str()) != Some("folder") {
        return None;
    }
    if folder.get("id").and_then(|v| v.as_str()) == Some(folder_id) {
        return Some(folder);
    }
    if let Some(children) = folder.get_mut("children").and_then(|v| v.as_array_mut()) {
        for child in children.iter_mut() {
            if let Some(found) = find_folder_mut(child, folder_id) {
                return Some(found);
            }
        }
    }
    None
}

fn push_into_bookmark_folder(
    bookmarks: &mut JsonValue,
    parent_id: Option<&str>,
    node: JsonValue,
    now: &str,
) {
    if let Some(pid) = parent_id {
        if let Some(bar) = bookmarks.pointer_mut("/roots/bookmark_bar") {
            if let Some(folder) = find_folder_mut(bar, pid) {
                if let Some(arr) = folder.get_mut("children").and_then(|v| v.as_array_mut()) {
                    arr.push(node);
                    folder["date_modified"] = json!(now);
                    return;
                }
            }
        }
        if let Some(other) = bookmarks.pointer_mut("/roots/other") {
            if let Some(folder) = find_folder_mut(other, pid) {
                if let Some(arr) = folder.get_mut("children").and_then(|v| v.as_array_mut()) {
                    arr.push(node);
                    folder["date_modified"] = json!(now);
                    return;
                }
            }
        }
    }
    if let Some(bar) = bookmarks.pointer_mut("/roots/bookmark_bar") {
        if let Some(arr) = bar.get_mut("children").and_then(|v| v.as_array_mut()) {
            arr.push(node);
            bar["date_modified"] = json!(now);
        }
    }
}

fn remove_bookmark_node(folder: &mut JsonValue, node_id: &str, now: &str) -> Option<(JsonValue, String)> {
    let folder_id = folder
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let children = folder.get_mut("children")?.as_array_mut()?;
    if let Some(idx) = children
        .iter()
        .position(|c| c.get("id").and_then(|v| v.as_str()) == Some(node_id))
    {
        let removed = children.remove(idx);
        folder["date_modified"] = json!(now);
        return Some((removed, folder_id));
    }
    for child in children.iter_mut() {
        if child.get("type").and_then(|v| v.as_str()) == Some("folder") {
            if let Some(res) = remove_bookmark_node(child, node_id, now) {
                return Some(res);
            }
        }
    }
    None
}

fn mark_bookmark_used(folder: &mut JsonValue, node_id: &str, now: &str) -> bool {
    let Some(children) = folder.get_mut("children").and_then(|v| v.as_array_mut()) else {
        return false;
    };
    for child in children.iter_mut() {
        if child.get("id").and_then(|v| v.as_str()) == Some(node_id)
            && child.get("type").and_then(|v| v.as_str()) == Some("url")
        {
            child["date_last_used"] = json!(now);
            folder["date_modified"] = json!(now);
            return true;
        }
        if child.get("type").and_then(|v| v.as_str()) == Some("folder")
            && mark_bookmark_used(child, node_id, now)
        {
            return true;
        }
    }
    false
}

fn patch_bookmark_in_place(
    folder: &mut JsonValue,
    node_id: &str,
    name: Option<&str>,
    url: Option<&str>,
    tags: Option<Vec<String>>,
    now: &str,
) -> bool {
    let Some(children) = folder.get_mut("children").and_then(|v| v.as_array_mut()) else {
        return false;
    };
    for child in children.iter_mut() {
        if child.get("id").and_then(|v| v.as_str()) == Some(node_id) {
            if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
                child["name"] = json!(n);
            }
            if child.get("type").and_then(|v| v.as_str()) == Some("url") {
                if let Some(u) = url {
                    child["url"] = json!(normalize_bookmark_url(u));
                }
                if let Some(t) = tags {
                    child["tags"] = json!(t);
                }
            }
            folder["date_modified"] = json!(now);
            return true;
        }
        if child.get("type").and_then(|v| v.as_str()) == Some("folder")
            && patch_bookmark_in_place(child, node_id, name, url, tags.clone(), now)
        {
            return true;
        }
    }
    false
}

async fn api_browser_bookmarks_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(read_bookmarks_file(&state)))
}

async fn api_browser_bookmarks_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let action = payload.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let now = chrome_now_string();
    let mut bookmarks = read_bookmarks_file(&state);

    match action {
        "addBookmark" => {
            let raw_url = payload.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let next_url = normalize_bookmark_url(raw_url);
            let next_name = payload
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&next_url)
                .to_string();
            let node = json!({
                "id": next_bookmark_id(&bookmarks),
                "name": next_name,
                "type": "url",
                "url": next_url,
                "date_added": now,
                "date_last_used": "0",
                "tags": normalize_bookmark_tags(payload.get("tags")),
            });
            let parent_id = payload.get("parentId").and_then(|v| v.as_str());
            push_into_bookmark_folder(&mut bookmarks, parent_id, node.clone(), &now);
            write_bookmarks_file(&state, &mut bookmarks)?;
            Ok(Json(json!({ "ok": true, "bookmarks": bookmarks, "node": node })))
        }
        "createFolder" => {
            let folder_name = payload
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("New Folder")
                .to_string();
            let folder = json!({
                "id": next_bookmark_id(&bookmarks),
                "name": folder_name,
                "type": "folder",
                "date_added": now,
                "date_modified": now,
                "children": [],
            });
            let parent_id = payload.get("parentId").and_then(|v| v.as_str());
            push_into_bookmark_folder(&mut bookmarks, parent_id, folder.clone(), &now);
            write_bookmarks_file(&state, &mut bookmarks)?;
            Ok(Json(json!({ "ok": true, "bookmarks": bookmarks, "node": folder })))
        }
        "markUsed" => {
            let id = payload.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let updated = bookmarks
                .pointer_mut("/roots/bookmark_bar")
                .is_some_and(|r| mark_bookmark_used(r, id, &now))
                || bookmarks
                    .pointer_mut("/roots/other")
                    .is_some_and(|r| mark_bookmark_used(r, id, &now));
            if updated {
                write_bookmarks_file(&state, &mut bookmarks)?;
            }
            Ok(Json(json!({ "ok": true, "bookmarks": bookmarks })))
        }
        "resolveTitle" => {
            Ok(Json(json!({ "ok": true, "title": JsonValue::Null })))
        }
        _ => Err(CoreError::InvalidPath("Unsupported bookmark action".into()).into()),
    }
}

async fn api_browser_bookmarks_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let id = payload
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CoreError::InvalidPath("id is required".into()))?;
    let name = payload.get("name").and_then(|v| v.as_str());
    let url = payload.get("url").and_then(|v| v.as_str());
    let tags = payload
        .get("tags")
        .map(|v| normalize_bookmark_tags(Some(v)));
    let parent_id = payload.get("parentId").and_then(|v| v.as_str());
    let now = chrome_now_string();
    let mut bookmarks = read_bookmarks_file(&state);

    let updated = bookmarks
        .pointer_mut("/roots/bookmark_bar")
        .is_some_and(|r| patch_bookmark_in_place(r, id, name, url, tags.clone(), &now))
        || bookmarks
            .pointer_mut("/roots/other")
            .is_some_and(|r| patch_bookmark_in_place(r, id, name, url, tags, &now));
    if !updated {
        return Err(CoreError::NotFound("Node not found".into()).into());
    }

    if let Some(target_parent) = parent_id {
        let removed = bookmarks
            .pointer_mut("/roots/bookmark_bar")
            .and_then(|r| remove_bookmark_node(r, id, &now))
            .or_else(|| {
                bookmarks
                    .pointer_mut("/roots/other")
                    .and_then(|r| remove_bookmark_node(r, id, &now))
            });
        if let Some((node, _old_parent)) = removed {
            push_into_bookmark_folder(&mut bookmarks, Some(target_parent), node, &now);
        }
    }

    write_bookmarks_file(&state, &mut bookmarks)?;
    Ok(Json(json!({ "ok": true, "bookmarks": bookmarks })))
}

async fn api_browser_bookmarks_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let id = payload
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CoreError::InvalidPath("id is required".into()))?;
    let now = chrome_now_string();
    let mut bookmarks = read_bookmarks_file(&state);
    let removed = bookmarks
        .pointer_mut("/roots/bookmark_bar")
        .and_then(|r| remove_bookmark_node(r, id, &now))
        .or_else(|| {
            bookmarks
                .pointer_mut("/roots/other")
                .and_then(|r| remove_bookmark_node(r, id, &now))
        });
    if removed.is_none() {
        return Err(CoreError::NotFound("Node not found".into()).into());
    }
    write_bookmarks_file(&state, &mut bookmarks)?;
    Ok(Json(json!({ "ok": true, "bookmarks": bookmarks })))
}

async fn api_browser_frame_check(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let raw_url = query.get("url").map(String::as_str).unwrap_or("").trim();
    if !raw_url.starts_with("http://") && !raw_url.starts_with("https://") {
        return Err(CoreError::InvalidPath("invalid-protocol".into()).into());
    }
    Ok(Json(json!({
        "ok": true,
        "blocked": false,
        "unreachable": false,
    })))
}

async fn api_documents_events_sse(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let wanted_channel = query
        .get("channel")
        .map(String::as_str)
        .unwrap_or("*")
        .to_string();
    let rx = state.events.subscribe();
    let stream = stream::unfold((rx, wanted_channel), |(mut rx, wanted)| async move {
        loop {
            match rx.recv().await {
                Ok(evt) if wanted == "*" || evt.channel == wanted => {
                    let payload = json!({
                        "channel": evt.channel,
                        "type": evt.event_type,
                        "path": evt.path,
                        "timestamp": evt.timestamp,
                    });
                    if let Ok(json_str) = serde_json::to_string(&payload) {
                        let sse_evt = Event::default().data(json_str);
                        return Some((Ok(sse_evt), (rx, wanted)));
                    }
                }
                Ok(_) | Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => return None,
            }
        }
    });
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(20))
            .text("ping"),
    ))
}

async fn api_browser_launch(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let status = state
        .chromium
        .launch(cabinet_core::browser::LaunchChromiumRequest::default())?;
    state.events.publish("browser", "browser:status", None);
    Ok(Json(json!({
        "ok": true,
        "status": if status.running { "running" } else { "stopped" },
    })))
}

async fn api_browser_tabs_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let tabs = match state.chromium.list_tabs().await {
        Ok(list) => list,
        Err(_) => Vec::new(),
    };
    Ok(Json(json!({ "tabs": tabs })))
}

async fn api_browser_tabs_open(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let url = payload
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CoreError::InvalidPath("url is required".into()))?;
    let tab = state.chromium.open_tab(url).await?;
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(json!({ "tab": tab })))
}

async fn api_browser_tabs_activate(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let tab = state.chromium.activate_tab(&id).await?;
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(json!({ "tab": tab })))
}

async fn api_browser_tabs_close(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    state.chromium.close_tab(&id).await?;
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(json!({ "ok": true })))
}

async fn api_browser_tabs_navigate(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let url = payload
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CoreError::InvalidPath("url is required".into()))?;
    let tab = state.chromium.navigate_tab(&id, url).await?;
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(json!({ "tab": tab })))
}

async fn api_browser_tabs_back(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let skipped = state.chromium.navigate_history(&id, -1).await?;
    Ok(Json(json!({ "ok": true, "skipped": skipped })))
}

async fn api_browser_tabs_forward(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let skipped = state.chromium.navigate_history(&id, 1).await?;
    Ok(Json(json!({ "ok": true, "skipped": skipped })))
}

async fn api_browser_tabs_reload(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    state.chromium.reload_tab(&id).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_browser_tabs_fit_width(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(_id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "ok": true, "applied": false })))
}

async fn api_browser_window_noop(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_documents_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let status = detect_document_sidecars();
    Ok(Json(serde_json::to_value(status).unwrap_or_else(|_| json!({}))))
}

async fn api_upload_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(asset_path): AxumPath<String>,
    body: Bytes,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let res = write_asset_atomic(&state.config.data_dir, &asset_path, &body)?;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({
        "ok": true,
        "path": res.path,
        "bytesWritten": res.bytes_written,
    })))
}

#[derive(Debug, Deserialize)]
struct CanvasQuery {
    path: String,
}

async fn api_canvas_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CanvasQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let fs_path = cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, &q.path)?;
    if !fs_path.is_file() {
        return Err(CoreError::NotFound(q.path).into());
    }
    let raw = fs::read_to_string(&fs_path).map_err(CoreError::Io)?;
    let parsed: JsonValue = serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "nodes": [], "edges": [] }));
    Ok(Json(parsed))
}

async fn api_canvas_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CanvasQuery>,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let serialized = serde_json::to_string_pretty(&payload)
        .map_err(|e| CoreError::Internal(format!("canvas json error: {e}")))?;
    let res = write_asset_atomic(&state.config.data_dir, &q.path, serialized.as_bytes())?;
    state.tree.invalidate();
    Ok(Json(json!({ "ok": true, "path": res.path })))
}

fn read_json_file(path: &std::path::Path) -> Option<JsonValue> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<JsonValue>(&raw).ok())
}

async fn api_user_profile_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let config_dir = state.config.data_dir.join(".agents").join(".config");
    let user_file = config_dir.join("user.json");
    let workspace_file = config_dir.join("workspace.json");
    let company_file = config_dir.join("company.json");
    let state_file = state
        .config
        .data_parent_dir
        .join(".cabinet-state")
        .join("user-profile.json");

    let workspace_json = read_json_file(&workspace_file);
    let company_json = read_json_file(&company_file);
    let workspace_fields = json!({
        "workspaceName": workspace_json
            .as_ref()
            .and_then(|w| w.pointer("/cabinet/name"))
            .and_then(|v| v.as_str())
            .or_else(|| company_json.as_ref().and_then(|c| c.pointer("/company/name")).and_then(|v| v.as_str()))
            .unwrap_or(""),
        "description": workspace_json
            .as_ref()
            .and_then(|w| w.pointer("/cabinet/description"))
            .and_then(|v| v.as_str())
            .or_else(|| company_json.as_ref().and_then(|c| c.pointer("/company/description")).and_then(|v| v.as_str()))
            .unwrap_or(""),
        "teamSize": workspace_json
            .as_ref()
            .and_then(|w| w.pointer("/cabinet/size"))
            .and_then(|v| v.as_str())
            .or_else(|| company_json.as_ref().and_then(|c| c.pointer("/company/teamSize")).and_then(|v| v.as_str()))
            .unwrap_or(""),
        "homeName": workspace_json
            .as_ref()
            .and_then(|w| w.pointer("/home/name"))
            .and_then(|v| v.as_str())
            .unwrap_or(""),
    });

    let profile = if let Some(u) = read_json_file(&user_file).filter(|v| v.is_object()) {
        u
    } else if let Some(stored) = read_json_file(&state_file) {
        if let Some(p) = stored.get("profile").filter(|v| v.is_object()) {
            p.clone()
        } else if stored.is_object() {
            stored
        } else {
            json!({ "name": "You", "displayName": "", "role": "", "avatar": "" })
        }
    } else {
        let inferred = workspace_json
            .as_ref()
            .and_then(|w| w.pointer("/home/name"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().trim_end_matches("'s Home").trim_end_matches("’s Home").trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("You");
        json!({
            "name": inferred,
            "displayName": "",
            "role": "",
            "avatar": "",
        })
    };

    Ok(Json(json!({
        "profile": profile,
        "workspace": workspace_fields,
    })))
}

async fn api_user_profile_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let config_dir = state.config.data_dir.join(".agents").join(".config");
    fs::create_dir_all(&config_dir).map_err(CoreError::Io)?;
    let user_file = config_dir.join("user.json");
    let existing_profile = read_json_file(&user_file)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let mut profile = existing_profile;
    if let Some(p_patch) = payload.get("profile").and_then(|v| v.as_object()) {
        for (k, v) in p_patch {
            profile.insert(k.clone(), v.clone());
        }
    } else if payload.get("workspace").is_none() {
        if let Some(obj) = payload.as_object() {
            for (k, v) in obj {
                profile.insert(k.clone(), v.clone());
            }
        }
    }

    let profile_val = JsonValue::Object(profile);
    let serialized = serde_json::to_string_pretty(&profile_val)
        .map_err(|e| CoreError::Internal(format!("user profile json failed: {e}")))?;
    let tmp = config_dir.join(format!("user.json.tmp-{}", std::process::id()));
    fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp, &user_file).map_err(CoreError::Io)?;

    if let Some(w_patch) = payload.get("workspace").and_then(|v| v.as_object()) {
        let workspace_file = config_dir.join("workspace.json");
        let mut ws = read_json_file(&workspace_file)
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        ws.insert("exists".into(), json!(true));
        if let Some(home_name) = w_patch.get("homeName") {
            let mut home = ws
                .get("home")
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            home.insert("name".into(), home_name.clone());
            ws.insert("home".into(), JsonValue::Object(home));
        }
        let mut cab = ws
            .get("cabinet")
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        if let Some(v) = w_patch.get("workspaceName") {
            cab.insert("name".into(), v.clone());
        }
        if let Some(v) = w_patch.get("description") {
            cab.insert("description".into(), v.clone());
        }
        if let Some(v) = w_patch.get("teamSize") {
            cab.insert("size".into(), v.clone());
        }
        ws.insert("cabinet".into(), JsonValue::Object(cab));
        let ws_ser = serde_json::to_string_pretty(&JsonValue::Object(ws))
            .map_err(|e| CoreError::Internal(format!("workspace json failed: {e}")))?;
        let ws_tmp = config_dir.join(format!("workspace.json.tmp-{}", std::process::id()));
        fs::write(&ws_tmp, ws_ser.as_bytes()).map_err(CoreError::Io)?;
        fs::rename(&ws_tmp, &workspace_file).map_err(CoreError::Io)?;
    }

    api_user_profile_get(State(state), headers).await
}

async fn api_agents_skills(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let mut skills = Vec::new();
    let mut scan_roots = vec![state.config.data_dir.join(".agents").join("skills")];
    if let Ok(cwd) = std::env::current_dir() {
        scan_roots.push(cwd.join("skills"));
    }
    for root in scan_roots {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && p.join("SKILL.md").is_file() {
                let key = entry.file_name().to_string_lossy().to_string();
                skills.push(json!({
                    "key": key,
                    "path": p.join("SKILL.md").to_string_lossy(),
                }));
            }
        }
    }
    Ok(Json(json!({ "skills": skills })))
}

async fn api_history_activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<LimitQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let commits = git_log(&state.config.data_dir, None, q.limit.unwrap_or(50))?;
    Ok(Json(json!({ "entries": commits })))
}

fn collect_public_pages(nodes: &[cabinet_core::tree::TreeNode], out: &mut Vec<JsonValue>) {
    for n in nodes {
        if n.frontmatter.as_ref().and_then(|f| f.public) == Some(true) {
            out.push(json!({
                "path": n.path,
                "name": n.name,
                "title": n.frontmatter.as_ref().and_then(|f| f.title.clone()),
            }));
        }
        if let Some(ref children) = n.children {
            collect_public_pages(children, out);
        }
    }
}

async fn api_pages_public(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let tree = state.tree.get_tree(false, false)?;
    let mut pages = Vec::new();
    collect_public_pages(&tree, &mut pages);
    Ok(Json(json!({ "pages": pages })))
}

async fn api_agents_conversation_events_sse(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(_id): AxumPath<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    api_agents_events_sse(State(state), headers).await
}

async fn api_agents_config_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let config_dir = state.config.data_dir.join(".agents").join(".config");
    let workspace_file = config_dir.join("workspace.json");
    if let Some(JsonValue::Object(mut obj)) = read_json_file(&workspace_file) {
        obj.insert("exists".into(), json!(true));
        return Ok(Json(JsonValue::Object(obj)));
    }
    let company_file = config_dir.join("company.json");
    if let Some(company) = read_json_file(&company_file) {
        let company_data = company
            .get("company")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let name = company_data
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("My Cabinet");
        let desc = company_data
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let size = company_data
            .get("teamSize")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return Ok(Json(json!({
            "exists": true,
            "version": 1,
            "home": { "name": "Home" },
            "room": { "id": "office-01", "type": "office", "name": "The Office" },
            "cabinet": {
                "name": name,
                "description": desc,
                "size": size,
            },
            "setupDate": company.get("setupDate").cloned().unwrap_or(JsonValue::Null),
            "company": company_data,
        })));
    }
    Ok(Json(json!({ "exists": false })))
}

async fn api_agents_config_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<JsonValue>,
) -> Result<(StatusCode, Json<JsonValue>), ApiError> {
    require_browser_auth(&state, &headers)?;
    let config_dir = state.config.data_dir.join(".agents").join(".config");
    fs::create_dir_all(&config_dir).map_err(CoreError::Io)?;
    let company_file = config_dir.join("company.json");
    let serialized = serde_json::to_string_pretty(&body)
        .map_err(|e| CoreError::Internal(format!("company config json failed: {e}")))?;
    fs::write(&company_file, serialized.as_bytes()).map_err(CoreError::Io)?;
    Ok((StatusCode::CREATED, Json(json!({ "ok": true }))))
}

async fn api_agents_mcp_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "deploymentMode": "local",
        "providers": [],
        "selectedEnvironments": [],
        "defaultProvider": null,
        "approved": [],
        "builtins": [],
    })))
}

async fn api_agents_library(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "templates": [] })))
}

#[derive(Debug, Deserialize)]
struct ChannelsQuery {
    channels: Option<String>,
}

async fn api_agents_channels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ChannelsQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    if is_truthy(q.channels.as_deref()) {
        return Ok(Json(json!({
            "channels": ["general", "marketing", "alerts"],
        })));
    }
    Ok(Json(json!({ "messages": [] })))
}

async fn api_agents_tasks(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "tasks": [] })))
}

#[derive(Debug, Deserialize)]
struct PageMetaRequest {
    paths: Option<Vec<String>>,
}

fn infer_page_type(vpath: &str) -> &'static str {
    let lower = vpath.to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        "pdf"
    } else if lower.ends_with(".xlsx") || lower.ends_with(".xls") || lower.ends_with(".csv") {
        "spreadsheet"
    } else if lower.ends_with(".docx") || lower.ends_with(".doc") {
        "document"
    } else if lower.ends_with(".pptx") || lower.ends_with(".ppt") {
        "presentation"
    } else if lower.ends_with(".canvas") {
        "canvas"
    } else {
        "markdown"
    }
}

fn page_basename(vpath: &str) -> String {
    let cleaned = vpath
        .trim_end_matches("/index.md")
        .trim_end_matches(".md");
    cleaned
        .rsplit('/')
        .find(|s| !s.is_empty())
        .unwrap_or(vpath)
        .to_string()
}

async fn api_kb_pages_meta(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PageMetaRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let mut entries = Vec::new();
    for p in body.paths.unwrap_or_default() {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            continue;
        }
        let title = read_page_data_json(&state.config.data_dir, trimmed)
            .ok()
            .and_then(|page| {
                page.pointer("/frontmatter/title")
                    .and_then(|v| v.as_str())
                    .map(String::from)
            })
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| page_basename(trimmed));
        entries.push(json!({
            "path": trimmed,
            "title": title,
            "type": infer_page_type(trimmed),
        }));
    }
    Ok(Json(json!({ "entries": entries })))
}

async fn api_registry(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "templates": [] })))
}

#[derive(Debug, Deserialize)]
struct CabinetOverviewQuery {
    path: Option<String>,
    visibility: Option<String>,
}

async fn api_cabinets_overview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CabinetOverviewQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let raw_path = q.path.as_deref().unwrap_or(".").trim();
    let cabinet_path = if raw_path.is_empty() { "." } else { raw_path };
    let visibility = q.visibility.as_deref().unwrap_or("own");
    let rooms_resp = list_rooms(&state.config.data_dir, &state.config.data_parent_dir)?;

    let cabinet_name = if cabinet_path == "." {
        rooms_resp
            .rooms
            .iter()
            .find(|r| r.path == ".")
            .map(|r| r.name.clone())
            .or_else(|| {
                state
                    .config
                    .data_dir
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(String::from)
            })
            .unwrap_or_else(|| "Home".to_string())
    } else {
        rooms_resp
            .rooms
            .iter()
            .find(|r| r.path == cabinet_path)
            .map(|r| r.name.clone())
            .unwrap_or_else(|| cabinet_path.rsplit('/').next().unwrap_or(cabinet_path).to_string())
    };

    let children: Vec<JsonValue> = if cabinet_path == "." {
        rooms_resp
            .rooms
            .iter()
            .filter(|r| r.path != ".")
            .map(|r| {
                json!({
                    "id": r.path,
                    "name": r.name,
                    "kind": "room",
                    "path": r.path,
                    "cabinetDepth": 1,
                })
            })
            .collect()
    } else {
        Vec::new()
    };

    let self_ref = json!({
        "name": cabinet_name,
        "path": cabinet_path,
        "cabinetDepth": 0,
    });
    let mut visible_cabinets = vec![self_ref];
    if visibility != "own" {
        visible_cabinets.extend(children.iter().cloned());
    }

    let cab_filter = if cabinet_path == "." {
        None
    } else {
        Some(cabinet_path)
    };
    let include_other = visibility != "own" || cab_filter.is_none();
    let personas = list_personas(&state.config.data_dir, cab_filter, include_other)?;
    let agents: Vec<JsonValue> = personas
        .iter()
        .map(|p| {
            let p_cab = p.cabinet.clone().unwrap_or_else(|| cabinet_path.to_string());
            let p_cab_name = rooms_resp
                .rooms
                .iter()
                .find(|r| r.path == p_cab)
                .map(|r| r.name.clone())
                .unwrap_or_else(|| cabinet_name.clone());
            let inherited = p_cab != cabinet_path;
            json!({
                "scopedId": format!("{p_cab}::{}", p.slug),
                "name": p.title,
                "slug": p.slug,
                "emoji": "",
                "role": p.role.clone().unwrap_or_default(),
                "active": true,
                "department": p.department,
                "jobCount": 0,
                "taskCount": 0,
                "runningCount": 0,
                "cabinetPath": p_cab,
                "cabinetName": p_cab_name,
                "cabinetDepth": if inherited { 1 } else { 0 },
                "inherited": inherited,
                "scope": "cabinet",
            })
        })
        .collect();

    let jobs: Vec<JsonValue> = state
        .scheduler
        .list()
        .into_iter()
        .map(|j| {
            let j_cab = j.cabinet.clone().unwrap_or_else(|| cabinet_path.to_string());
            json!({
                "scopedId": format!("{j_cab}::{}", j.id),
                "id": j.id,
                "name": j.id,
                "ownerAgent": j.agent,
                "enabled": j.enabled,
                "schedule": j.cron,
                "prompt": j.prompt,
                "cabinetPath": j_cab,
                "cabinetName": cabinet_name,
                "cabinetDepth": 0,
                "inherited": j_cab != cabinet_path,
            })
        })
        .collect();

    Ok(Json(json!({
        "cabinet": {
            "name": cabinet_name,
            "path": cabinet_path,
            "kind": "cabinet",
        },
        "parent": JsonValue::Null,
        "children": children,
        "visibleCabinets": visible_cabinets,
        "visibilityMode": visibility,
        "agents": agents,
        "jobs": jobs,
    })))
}

async fn api_git_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "pulled": false,
        "summary": "Local workspace",
    })))
}

async fn api_google_drive_mounts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "mounts": [] })))
}

async fn api_google_drive_tree(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "sections": [] })))
}

async fn api_system_cabinet_manifest(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    if let Some(manifest) = read_cabinet_manifest_json(&state.config.data_dir) {
        return Ok(Json(json!({
            "exists": true,
            "manifest": manifest,
        })));
    }
    Ok(Json(json!({ "exists": false })))
}

async fn api_system_diagnostics_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "ok": true,
        "logLevel": "info",
        "crashMarker": JsonValue::Null,
        "files": [],
        "sizes": {
            "logsBytes": 0,
            "gitBytes": 0,
        }
    })))
}

async fn api_system_diagnostics_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "ok": true, "logLevel": "info" })))
}

async fn api_system_diagnostics_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_github_repo() -> Json<JsonValue> {
    Json(json!({
        "stars": null,
        "url": "https://github.com/bluelephant825/cabinet",
    }))
}

async fn api_system_update(State(state): State<AppState>) -> Json<JsonValue> {
    let version = env!("CARGO_PKG_VERSION");
    let tag = format!("v{version}");
    let install_kind = if cfg!(target_os = "windows") {
        "chromium-windows"
    } else {
        "chromium-macos"
    };
    let release_notes_url = format!("https://github.com/bluelephant825/cabinet/releases/tag/{tag}");
    let manifest = json!({
        "manifestVersion": 1,
        "version": version,
        "channel": "stable",
        "releaseDate": "2026-12-05T00:00:00Z",
        "gitTag": tag,
        "repositoryUrl": "https://github.com/bluelephant825/cabinet",
        "releaseNotesUrl": release_notes_url,
        "sourceTarballUrl": format!("https://github.com/bluelephant825/cabinet/archive/refs/tags/{tag}.tar.gz"),
    });
    let backup_root = state.config.data_parent_dir.join("backups");
    Json(json!({
        "current": manifest,
        "latest": manifest,
        "manifestUrl": "",
        "installKind": install_kind,
        "managed": false,
        "updateAvailable": false,
        "canApplyUpdate": false,
        "dirtyAppFiles": [],
        "dataDir": state.config.data_dir.to_string_lossy(),
        "projectRoot": state.config.data_parent_dir.to_string_lossy(),
        "backupRoot": backup_root.to_string_lossy(),
        "instructions": ["You already have the latest Cabinet release this install can see."],
        "latestReleaseNotesUrl": release_notes_url,
        "updateStatus": {
            "state": "idle",
            "currentVersion": version,
            "installKind": install_kind,
        }
    }))
}

static DOC_SESSIONS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
static DOC_SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

fn doc_sessions() -> &'static Mutex<HashMap<String, String>> {
    DOC_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = cabinet_core::auth::sha256(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn detect_doc_format(vpath: &str) -> Option<&'static str> {
    let lower = vpath.to_ascii_lowercase();
    if lower.ends_with(".docx") {
        Some("docx")
    } else if lower.ends_with(".pdf") {
        Some("pdf")
    } else if lower.ends_with(".xlsx") {
        Some("xlsx")
    } else if lower.ends_with(".pptx") {
        Some("pptx")
    } else {
        None
    }
}

fn mime_for_doc_format(fmt: &str) -> &'static str {
    match fmt {
        "pdf" => "application/pdf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

fn read_doc_with_revision(
    data_dir: &std::path::Path,
    vpath: &str,
) -> Result<(Vec<u8>, String, std::path::PathBuf), ApiError> {
    let trimmed = vpath.trim().trim_start_matches('/');
    let fs_path = cabinet_core::path_policy::resolve_content_path(data_dir, trimmed)?;
    if !fs_path.is_file() {
        return Err(CoreError::NotFound(trimmed.to_string()).into());
    }
    let bytes = fs::read(&fs_path).map_err(CoreError::Io)?;
    let rev = sha256_hex(&bytes);
    Ok((bytes, rev, fs_path))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocOpenBody {
    virtual_path: Option<String>,
    path: Option<String>,
}

async fn api_documents_open(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DocOpenBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let raw_path = body
        .virtual_path
        .as_deref()
        .or(body.path.as_deref())
        .unwrap_or("")
        .trim()
        .trim_start_matches('/');
    if raw_path.is_empty() {
        return Err(CoreError::InvalidPath("virtualPath is required".into()).into());
    }
    let fmt = detect_doc_format(raw_path)
        .ok_or_else(|| CoreError::InvalidPath(format!("unsupported document format: {raw_path}")))?;
    let (_bytes, revision, _fs_path) = read_doc_with_revision(&state.config.data_dir, raw_path)?;
    let seq = DOC_SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let session_id = format!("doc-{ts:x}-{seq:x}");
    if let Ok(mut guard) = doc_sessions().lock() {
        guard.insert(session_id.clone(), raw_path.to_string());
    }
    let editable = fmt == "docx" || fmt == "pdf";
    Ok(Json(json!({
        "sessionId": session_id,
        "virtualPath": raw_path,
        "revision": revision,
        "format": fmt,
        "engine": "browser",
        "capabilities": {
            "edit": editable,
            "convert": false,
        },
        "readOnlyReason": if editable { JsonValue::Null } else { json!("Read-only preview") },
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DocCloseBody {
    session_id: Option<String>,
}

async fn api_documents_close(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DocCloseBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    if let Some(sid) = body.session_id.as_deref() {
        if let Ok(mut guard) = doc_sessions().lock() {
            guard.remove(sid);
        }
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
struct DocPathQuery {
    path: Option<String>,
    revision: Option<String>,
    #[serde(rename = "baseRevision")]
    base_revision: Option<String>,
}

async fn api_documents_revision_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = q.path.as_deref().unwrap_or("").trim();
    let (bytes, rev, _) = read_doc_with_revision(&state.config.data_dir, vpath)?;
    Ok(Json(json!({ "revision": rev, "size": bytes.len() })))
}

async fn api_documents_revision_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DocOpenBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = body
        .virtual_path
        .as_deref()
        .or(body.path.as_deref())
        .unwrap_or("")
        .trim();
    let (bytes, rev, _) = read_doc_with_revision(&state.config.data_dir, vpath)?;
    Ok(Json(json!({ "revision": rev, "size": bytes.len() })))
}

async fn api_documents_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = q.path.as_deref().unwrap_or("").trim().trim_start_matches('/');
    let (bytes, rev, _) = read_doc_with_revision(&state.config.data_dir, vpath)?;
    if let Some(expected) = q.revision.as_deref().filter(|s| !s.is_empty()) {
        if expected != rev {
            return Ok((
                StatusCode::CONFLICT,
                Json(json!({
                    "error": "Revision changed",
                    "code": "conflict",
                    "currentRevision": rev,
                })),
            )
                .into_response());
        }
    }
    let etag = format!("\"{rev}\"");
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        == Some(etag.as_str())
    {
        let mut resp_headers = HeaderMap::new();
        if let Ok(v) = HeaderValue::from_str(&etag) {
            resp_headers.insert(header::ETAG, v);
        }
        return Ok((StatusCode::NOT_MODIFIED, resp_headers).into_response());
    }
    let mime = detect_doc_format(vpath)
        .map(mime_for_doc_format)
        .unwrap_or("application/octet-stream");
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    if let Ok(v) = HeaderValue::from_str(&etag) {
        resp_headers.insert(header::ETAG, v);
    }
    Ok((StatusCode::OK, resp_headers, bytes).into_response())
}

async fn api_documents_save(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
    body: Bytes,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = q.path.as_deref().unwrap_or("").trim().trim_start_matches('/');
    if vpath.is_empty() {
        return Err(CoreError::InvalidPath("path is required".into()).into());
    }
    if let Some(base) = q.base_revision.as_deref().filter(|s| !s.is_empty()) {
        if let Ok((_existing, current_rev, _)) =
            read_doc_with_revision(&state.config.data_dir, vpath)
        {
            if current_rev != base {
                return Ok((
                    StatusCode::CONFLICT,
                    Json(json!({
                        "error": "Document changed on disk",
                        "code": "conflict",
                        "currentRevision": current_rev,
                    })),
                )
                    .into_response());
            }
        }
    }
    let new_rev = sha256_hex(&body);
    let res = write_asset_atomic(&state.config.data_dir, vpath, &body)?;
    state.tree.invalidate();
    state
        .events
        .publish("files", "file:written", Some(res.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok((
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "virtualPath": res.path,
            "revision": new_rev,
            "size": body.len(),
        })),
    )
        .into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveCopyBody {
    virtual_path: Option<String>,
}

async fn api_documents_save_copy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SaveCopyBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let src = body
        .virtual_path
        .as_deref()
        .unwrap_or("")
        .trim()
        .trim_start_matches('/');
    let (bytes, rev, _) = read_doc_with_revision(&state.config.data_dir, src)?;
    let (stem, ext) = match src.rsplit_once('.') {
        Some((s, e)) => (s, format!(".{e}")),
        None => (src, String::new()),
    };
    let mut candidate = format!("{stem}-copy{ext}");
    for i in 2..100 {
        let p = cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, &candidate)?;
        if !p.exists() {
            break;
        }
        candidate = format!("{stem}-copy-{i}{ext}");
    }
    let res = write_asset_atomic(&state.config.data_dir, &candidate, &bytes)?;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "virtualPath": res.path, "revision": rev })))
}

fn draft_file_for_path(state: &AppState, vpath: &str) -> std::path::PathBuf {
    let key = sha256_hex(vpath.as_bytes());
    state
        .config
        .data_parent_dir
        .join(".cabinet-state")
        .join("document-drafts")
        .join(format!("{key}.draft"))
}

async fn api_documents_recovery(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let _ = q.path;
    Ok(Json(json!({ "hasDraft": false, "draft": JsonValue::Null })))
}

async fn api_documents_draft_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
    body: Bytes,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = q.path.as_deref().unwrap_or("").trim();
    if !vpath.is_empty() {
        let target = draft_file_for_path(&state, vpath);
        if let Some(parent) = target.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(&target, &body);
    }
    Ok(Json(json!({ "ok": true })))
}

async fn api_documents_draft_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = q.path.as_deref().unwrap_or("").trim();
    if !vpath.is_empty() {
        let _ = fs::remove_file(draft_file_for_path(&state, vpath));
    }
    Ok(Json(json!({ "ok": true })))
}

async fn api_documents_fonts_list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "docxFamilies": [
            "Arial",
            "Calibri",
            "Cambria",
            "Courier New",
            "Georgia",
            "Helvetica",
            "Helvetica Neue",
            "Inter",
            "Times New Roman",
            "Verdana"
        ],
        "pdfFamilies": [],
    })))
}

#[derive(Debug, Deserialize)]
struct PdfCompositionQuery {
    path: Option<String>,
    output: Option<String>,
}

async fn api_cabinets_classify(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let raw = q.path.as_deref().unwrap_or("").trim().trim_matches('/');
    if raw.is_empty() {
        return Ok(Json(json!({ "isCabinet": false })));
    }
    let is_cabinet = if raw == "." {
        state.config.data_dir.join(".cabinet").is_file()
    } else {
        cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, raw)
            .map(|p| p.join(".cabinet").is_file())
            .unwrap_or(false)
    };
    Ok(Json(json!({ "isCabinet": is_cabinet })))
}

async fn api_documents_pdf_composition_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PdfCompositionQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let mut source_vpath: Option<String> = None;
    let mut source_revision: Option<String> = None;
    if let Some(output) = q.output.as_deref().filter(|s| !s.trim().is_empty()) {
        let candidate = format!("{output}.source.json");
        if let Ok(p) =
            cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, &candidate)
        {
            if p.is_file() {
                source_vpath = Some(candidate);
                if let Ok(bytes) = fs::read(&p) {
                    source_revision = Some(sha256_hex(&bytes));
                }
            }
        }
    } else if let Some(path) = q.path.as_deref().filter(|s| !s.trim().is_empty()) {
        source_vpath = Some(path.to_string());
        if let Ok(p) =
            cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, path)
        {
            if let Ok(bytes) = fs::read(&p) {
                source_revision = Some(sha256_hex(&bytes));
            }
        }
    }
    Ok(Json(json!({
        "sourceVirtualPath": source_vpath,
        "sourceRevision": source_revision,
        "status": "idle",
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PdfCompositionSourceBody {
    virtual_path: Option<String>,
    composition: Option<JsonValue>,
}

async fn api_documents_pdf_composition_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PdfCompositionSourceBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = body
        .virtual_path
        .as_deref()
        .unwrap_or("")
        .trim()
        .trim_start_matches('/');
    if vpath.is_empty() {
        return Err(CoreError::InvalidPath("virtualPath is required".into()).into());
    }
    let payload = body.composition.unwrap_or_else(|| json!({}));
    let serialized = serde_json::to_string_pretty(&payload)
        .map_err(|e| CoreError::Internal(format!("pdf composition json failed: {e}")))?;
    let rev = sha256_hex(serialized.as_bytes());
    let _ = write_asset_atomic(&state.config.data_dir, vpath, serialized.as_bytes())?;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(json!({ "ok": true, "revision": rev })))
}

async fn api_documents_pdf_composition_render(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "engine": "browser" })))
}

async fn api_documents_pdf_composition_font(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(filename): AxumPath<String>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let name = filename.trim();
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name.ends_with(".ttf")
    {
        return Err(CoreError::InvalidPath(format!("invalid font name: {filename}")).into());
    }
    let mut candidates = Vec::new();
    if let Ok(dir) = std::env::var("CABINET_DOC_RESOURCES_DIR") {
        if !dir.trim().is_empty() {
            candidates.push(std::path::PathBuf::from(dir).join("pdf-fonts").join(name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(macos_dir) = exe.parent() {
            if let Some(contents_dir) = macos_dir.parent() {
                candidates.push(
                    contents_dir
                        .join("Resources")
                        .join("documents")
                        .join("pdf-fonts")
                        .join(name),
                );
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("resources").join("documents").join("pdf-fonts").join(name));
    }
    for candidate in candidates {
        if candidate.is_file() {
            let bytes = fs::read(&candidate).map_err(CoreError::Io)?;
            let mut resp_headers = HeaderMap::new();
            resp_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("font/ttf"));
            resp_headers.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=86400"),
            );
            return Ok((StatusCode::OK, resp_headers, bytes).into_response());
        }
    }
    Err(CoreError::NotFound(format!("pdf font: {name}")).into())
}

async fn api_documents_pdf_composition_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "themes": [], "components": [] })))
}

async fn api_documents_ocr_capabilities(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let sidecars = detect_document_sidecars();
    Ok(Json(json!({
        "available": sidecars.ocr_available,
        "provider": if sidecars.ocr_available { json!("vision-ocr") } else { JsonValue::Null },
    })))
}

async fn api_documents_charts_resolve_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "results": {} })))
}

async fn api_documents_charts_schema(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "charts": [] })))
}

async fn api_pages_links(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "incoming": [], "outgoing": [] })))
}

async fn api_history_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DocPathQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let vpath = q.path.as_deref().unwrap_or("").trim().trim_matches('/');
    if vpath.is_empty() {
        return Err(CoreError::InvalidPath("path is required".into()).into());
    }
    let commits = git_log(&state.config.data_dir, Some(vpath), 50).unwrap_or_default();
    let mut stat_json = JsonValue::Null;
    for candidate in [
        format!("{vpath}/index.md"),
        format!("{vpath}.md"),
        vpath.to_string(),
    ] {
        if let Ok(abs) =
            cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, &candidate)
        {
            if let Ok(meta) = fs::metadata(&abs) {
                let to_iso = |t: std::io::Result<SystemTime>| -> String {
                    t.ok()
                        .map(|st| chrono::DateTime::<Utc>::from(st).to_rfc3339())
                        .unwrap_or_else(|| Utc::now().to_rfc3339())
                };
                stat_json = json!({
                    "createdAt": to_iso(meta.created()),
                    "modifiedAt": to_iso(meta.modified()),
                    "sizeBytes": meta.len(),
                });
                break;
            }
        }
    }
    Ok(Json(json!({
        "ok": true,
        "commits": commits,
        "events": [],
        "stat": stat_json,
    })))
}

async fn api_history_config_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "ok": true,
        "config": {
            "binaryThresholdMB": 2,
            "journalOnly": false,
        }
    })))
}

async fn api_history_config_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "ok": true,
        "config": {
            "binaryThresholdMB": body.get("binaryThresholdMB").and_then(|v| v.as_u64()).unwrap_or(2),
            "journalOnly": body.get("journalOnly").and_then(|v| v.as_bool()).unwrap_or(false),
        }
    })))
}

async fn api_agents_cabinet_env_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let mut entries = Vec::new();
    let mut env_paths = vec![state.config.data_parent_dir.join(".cabinet.env")];
    if let Ok(ud) = std::env::var("CABINET_USER_DATA") {
        if !ud.trim().is_empty() {
            env_paths.push(std::path::PathBuf::from(ud).join(".cabinet.env"));
        }
    }
    let mut seen = std::collections::HashSet::new();
    for p in env_paths {
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                let key = k.trim().to_string();
                let val = v.trim().trim_matches('"').trim_matches('\'');
                if !key.is_empty() && seen.insert(key.clone()) {
                    let last_four: String = val
                        .chars()
                        .rev()
                        .take(4)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect();
                    entries.push(json!({
                        "key": key,
                        "hasValue": !val.is_empty(),
                        "lastFour": last_four,
                    }));
                }
            }
        }
    }
    Ok(Json(json!({ "entries": entries })))
}

async fn api_browser_extensions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "extensions": [] })))
}

async fn api_browser_automation_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "enabled": false,
        "supported": true,
        "installed": false,
        "installing": false,
        "platform": std::env::consts::OS,
        "version": "0.4.4",
        "source": JsonValue::Null,
        "maxObservationTokens": 8000,
        "compactTools": false,
    })))
}

async fn api_data_locations(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({
        "locations": [
            {
                "id": "data-parent",
                "label": "Cabinet data folder",
                "description": "Shared folder holding your cabinets and state.",
                "path": state.config.data_parent_dir.to_string_lossy(),
                "exists": state.config.data_parent_dir.exists(),
                "category": "workspace",
            },
            {
                "id": "active-cabinet",
                "label": "Active cabinet",
                "description": "Content root for the active cabinet.",
                "path": state.config.data_dir.to_string_lossy(),
                "exists": state.config.data_dir.exists(),
                "category": "workspace",
            }
        ]
    })))
}

fn build_inbox_status(state: &AppState) -> JsonValue {
    let manifest = read_cabinet_manifest_json(&state.config.data_dir);
    let enabled = manifest
        .as_ref()
        .and_then(|m| m.pointer("/llmWiki/enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let auto_ingest = manifest
        .as_ref()
        .and_then(|m| m.pointer("/llmWiki/autoIngestInbox"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let inbox_rel = manifest
        .as_ref()
        .and_then(|m| m.pointer("/llmWiki/paths/inbox"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Inbox");
    let mut items = Vec::new();
    let inbox_dir = state.config.data_dir.join(inbox_rel);
    if let Ok(entries) = fs::read_dir(&inbox_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || !entry.path().is_file() {
                continue;
            }
            items.push(json!({
                "path": format!("{inbox_rel}/{name}"),
                "status": "awaiting",
            }));
        }
    }
    json!({
        "enabled": enabled,
        "autoIngestInbox": auto_ingest,
        "watching": false,
        "pending": items.len(),
        "queued": 0,
        "failed": 0,
        "error": JsonValue::Null,
        "items": items,
    })
}

async fn api_ingestion_inbox_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(build_inbox_status(&state)))
}

async fn api_ingestion_inbox_post(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(build_inbox_status(&state)))
}

async fn api_browser_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let status = state.chromium.status();
    let origin = headers
        .get("x-cabinet-client-origin")
        .or_else(|| headers.get(axum::http::header::ORIGIN))
        .and_then(|v| v.to_str().ok());
    let loopback = cabinet_core::browser::is_loopback_origin(origin);
    let available = loopback && status.running;
    let eligible = loopback && (status.running || status.chromium_path.is_some());
    Ok(Json(json!({
        "status": if status.running { "running" } else { "stopped" },
        "available": available,
        "eligible": eligible,
        "running": status.running,
        "hostMode": status.host_mode,
        "version": "cabinet-chromium",
        "executablePath": status.chromium_path,
        "pid": status.pid,
    })))
}

async fn api_agents_skills_scan(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(json!({ "count": 0, "results": [] })))
}

#[derive(Debug, Deserialize)]
struct RssRoomQuery {
    room: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RssArticlesQuery {
    room: Option<String>,
    feed_id: Option<String>,
    id: Option<String>,
    unread: Option<String>,
    excluded: Option<String>,
    offset: Option<String>,
    limit: Option<String>,
}

fn rss_json_response(status: StatusCode, body: JsonValue) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn rss_error_response(status: StatusCode, message: &str) -> Response {
    rss_json_response(status, json!({ "error": message }))
}

fn rss_room_key(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or(".").trim();
    if trimmed.is_empty() {
        ".".to_string()
    } else {
        trimmed.to_string()
    }
}

async fn api_rss_state(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RssRoomQuery>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let room = rss_room_key(q.room.as_deref());
    match state.rss.build_state(&room) {
        Ok(val) => Ok(rss_json_response(StatusCode::OK, val)),
        Err(CoreError::NotFound(msg)) => Ok(rss_error_response(StatusCode::NOT_FOUND, &msg)),
        Err(CoreError::InvalidPath(msg)) => Ok(rss_error_response(StatusCode::BAD_REQUEST, &msg)),
        Err(e) => Err(e.into()),
    }
}

async fn api_rss_articles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RssArticlesQuery>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let room = rss_room_key(q.room.as_deref());
    let room_dir = match resolve_room_dir(&state.config.data_dir, &room) {
        Ok(d) => d,
        Err(CoreError::NotFound(msg)) => return Ok(rss_error_response(StatusCode::NOT_FOUND, &msg)),
        Err(CoreError::InvalidPath(msg)) => {
            return Ok(rss_error_response(StatusCode::BAD_REQUEST, &msg));
        }
        Err(e) => return Err(e.into()),
    };

    let config = read_rss_config(&room_dir);
    let feed_filter = q
        .feed_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(fid) = feed_filter {
        if !config.feeds.iter().any(|f| f.id == fid) {
            return Ok(rss_error_response(
                StatusCode::NOT_FOUND,
                "Feed not found in this room",
            ));
        }
    }

    let id_filter = q.id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let unread_only = q.unread.as_deref() == Some("1");
    let include_excluded = q.excluded.as_deref() == Some("1");
    let offset = q
        .offset
        .as_deref()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let limit = q
        .limit
        .as_deref()
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|&n| n > 0)
        .map(|n| n.min(100))
        .unwrap_or(50);

    let now_ms = Utc::now().timestamp_millis();
    let mut matched: Vec<(String, String, JsonValue)> = Vec::new();

    for feed in config
        .feeds
        .iter()
        .filter(|f| feed_filter.is_none_or(|fid| f.id == fid))
    {
        let cache = read_rss_cache(&room_dir, &feed.id);
        for article in cache.articles {
            if let Some(target_id) = id_filter {
                if article.id != target_id {
                    continue;
                }
            }
            if unread_only && article.read {
                continue;
            }
            let excluded_by = matching_rules(&article, &config.rules, &feed.folder, now_ms);
            if !include_excluded && !excluded_by.is_empty() {
                continue;
            }

            let sort_ts = article
                .published_at
                .clone()
                .unwrap_or_else(|| article.first_seen_at.clone());
            let sort_id = article.id.clone();

            let (html_out, text_out) = if id_filter.is_some() {
                (article.html, article.text)
            } else {
                (String::new(), article.text.chars().take(300).collect())
            };

            let item = json!({
                "id": article.id,
                "feedId": article.feed_id,
                "title": article.title,
                "url": article.url,
                "html": html_out,
                "text": text_out,
                "authors": article.authors,
                "categories": article.categories,
                "language": article.language,
                "publishedAt": article.published_at,
                "firstSeenAt": article.first_seen_at,
                "read": article.read,
                "excludedBy": excluded_by,
                "feedName": feed.name,
            });
            matched.push((sort_ts, sort_id, item));
        }
    }

    matched.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    if id_filter.is_some() && matched.is_empty() {
        return Ok(rss_error_response(
            StatusCode::NOT_FOUND,
            "Article not found in this room",
        ));
    }

    let total = matched.len();
    let page: Vec<JsonValue> = matched
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(_, _, item)| item)
        .collect();

    Ok(rss_json_response(
        StatusCode::OK,
        json!({
            "total": total,
            "articles": page,
        }),
    ))
}

async fn api_rss_export(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RssRoomQuery>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let room = rss_room_key(q.room.as_deref());
    let room_dir = match resolve_room_dir(&state.config.data_dir, &room) {
        Ok(d) => d,
        Err(CoreError::NotFound(msg)) => return Ok(rss_error_response(StatusCode::NOT_FOUND, &msg)),
        Err(CoreError::InvalidPath(msg)) => {
            return Ok(rss_error_response(StatusCode::BAD_REQUEST, &msg));
        }
        Err(e) => return Err(e.into()),
    };
    let config = read_rss_config(&room_dir);
    let opml = export_opml(&config.feeds);
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/x-opml; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"cabinet-feeds.opml\"",
            ),
            (header::CACHE_CONTROL, "no-store"),
        ],
        opml,
    )
        .into_response())
}

async fn api_rss_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<JsonValue>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let room = rss_room_key(body.get("room").and_then(|v| v.as_str()));
    let room_dir = match resolve_room_dir(&state.config.data_dir, &room) {
        Ok(d) => d,
        Err(CoreError::NotFound(msg)) => return Ok(rss_error_response(StatusCode::NOT_FOUND, &msg)),
        Err(CoreError::InvalidPath(msg)) => {
            return Ok(rss_error_response(StatusCode::BAD_REQUEST, &msg));
        }
        Err(e) => return Err(e.into()),
    };

    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let feed_id_opt = body
        .get("feedId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut config = read_rss_config(&room_dir);
    if let Some(fid) = feed_id_opt {
        if !config.feeds.iter().any(|f| f.id == fid) {
            return Ok(rss_error_response(
                StatusCode::NOT_FOUND,
                "Feed not found in this room",
            ));
        }
    }

    match action {
        "refresh" => {
            for feed in config
                .feeds
                .iter()
                .filter(|f| f.enabled && feed_id_opt.is_none_or(|fid| f.id == fid))
                .cloned()
            {
                state.rss.queue_refresh(&room, feed);
            }
            let snapshot = state.rss.build_state(&room)?;
            return Ok(rss_json_response(StatusCode::OK, snapshot));
        }
        "opml-preview" => {
            let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let (added, duplicates, invalid) = parse_opml_import(content, &config.feeds);
            return Ok(rss_json_response(
                StatusCode::OK,
                json!({
                    "added": added,
                    "duplicates": duplicates,
                    "invalid": invalid,
                }),
            ));
        }
        "rule-preview" => {
            let Some(rule_val) = body.get("rule") else {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid exclusion rule",
                ));
            };
            let rule: RssRule = match serde_json::from_value(rule_val.clone()) {
                Ok(r) => r,
                Err(_) => {
                    return Ok(rss_error_response(
                        StatusCode::BAD_REQUEST,
                        "Invalid exclusion rule",
                    ));
                }
            };
            let now_ms = Utc::now().timestamp_millis();
            let mut matches = Vec::new();
            for feed in &config.feeds {
                let cache = read_rss_cache(&room_dir, &feed.id);
                for article in &cache.articles {
                    if !matching_rules(article, std::slice::from_ref(&rule), &feed.folder, now_ms)
                        .is_empty()
                    {
                        matches.push(json!({
                            "title": article.title,
                            "feedName": feed.name,
                        }));
                    }
                }
            }
            let count = matches.len();
            matches.truncate(20);
            return Ok(rss_json_response(
                StatusCode::OK,
                json!({ "count": count, "matches": matches }),
            ));
        }
        "read" => {
            let Some(read_flag) = body.get("read").and_then(|v| v.as_bool()) else {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid reading state",
                ));
            };
            let target_id = body
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let now_ms = Utc::now().timestamp_millis();
            let mut found_target = target_id.is_none();

            for feed in config
                .feeds
                .iter()
                .filter(|f| feed_id_opt.is_none_or(|fid| f.id == fid))
            {
                let mut cache = read_rss_cache(&room_dir, &feed.id);
                let mut changed = false;
                for article in &mut cache.articles {
                    let should_update = if let Some(id) = target_id {
                        if article.id == id {
                            found_target = true;
                            true
                        } else {
                            false
                        }
                    } else {
                        matching_rules(article, &config.rules, &feed.folder, now_ms).is_empty()
                    };
                    if should_update && article.read != read_flag {
                        article.read = read_flag;
                        changed = true;
                    }
                }
                if changed {
                    write_rss_cache(&room_dir, &feed.id, &cache)?;
                }
            }

            if !found_target {
                return Ok(rss_error_response(
                    StatusCode::NOT_FOUND,
                    "Article not found in this room",
                ));
            }
            let snapshot = state.rss.build_state(&room)?;
            return Ok(rss_json_response(StatusCode::OK, snapshot));
        }
        "article-delete" => {
            let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !valid_rss_id(id) {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS identifier",
                ));
            }
            let mut deleted = false;
            for feed in config
                .feeds
                .iter()
                .filter(|f| feed_id_opt.is_none_or(|fid| f.id == fid))
            {
                let mut cache = read_rss_cache(&room_dir, &feed.id);
                if let Some(idx) = cache.articles.iter().position(|a| a.id == id) {
                    cache.articles.remove(idx);
                    let mut del = cache.deleted.unwrap_or_default();
                    if !del.iter().any(|x| x == id) {
                        del.push(id.to_string());
                    }
                    cache.deleted = Some(del);
                    write_rss_cache(&room_dir, &feed.id, &cache)?;
                    deleted = true;
                    break;
                }
            }
            if !deleted {
                return Ok(rss_error_response(
                    StatusCode::NOT_FOUND,
                    "Article not found in this room",
                ));
            }
            let snapshot = state.rss.build_state(&room)?;
            return Ok(rss_json_response(StatusCode::OK, snapshot));
        }
        _ => {}
    }

    // Config-mutating actions: verify optimistic revision when supplied.
    if let Some(rev) = body.get("revision").and_then(|v| v.as_u64()) {
        if rev != config.revision {
            return Ok(rss_error_response(
                StatusCode::CONFLICT,
                "Settings changed in another window. Refresh and try again",
            ));
        }
    }

    let mut queued_feeds: Vec<RssFeed> = Vec::new();
    let mut report: Option<JsonValue> = None;

    match action {
        "settings" => {
            let Some(automatic) = body.get("automatic").and_then(|v| v.as_bool()) else {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS settings",
                ));
            };
            let Some(interval_minutes) = body.get("intervalMinutes").and_then(|v| v.as_u64())
            else {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS settings",
                ));
            };
            let Some(retention) = body.get("retention").and_then(|v| v.as_u64()) else {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS settings",
                ));
            };
            if !(5..=1440).contains(&interval_minutes) || !(10..=2000).contains(&retention) {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS settings",
                ));
            }
            config.automatic = automatic;
            config.interval_minutes = interval_minutes;
            config.retention = retention as usize;
        }
        "feed-save" => {
            let raw_url = body
                .get("url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if validate_public_http_url(raw_url).is_err() {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Use a public HTTP or HTTPS feed URL without credentials",
                ));
            }
            let raw_name = body
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let folder = body
                .get("folder")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let enabled = body
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let req_id = body
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let id = if let Some(existing_id) = req_id {
                if !valid_rss_id(existing_id) {
                    return Ok(rss_error_response(
                        StatusCode::BAD_REQUEST,
                        "Invalid RSS identifier",
                    ));
                }
                existing_id.to_string()
            } else {
                new_rss_id()
            };

            let existing = config.feeds.iter().find(|f| f.id == id).cloned();
            if req_id.is_some() && existing.is_none() {
                return Ok(rss_error_response(StatusCode::NOT_FOUND, "Feed not found"));
            }
            if config
                .feeds
                .iter()
                .any(|f| f.id != id && f.url == raw_url)
            {
                return Ok(rss_error_response(
                    StatusCode::CONFLICT,
                    "This feed is already subscribed in this room",
                ));
            }

            let name = if raw_name.is_empty() {
                extract_host(raw_url).unwrap_or_else(|| raw_url.to_string())
            } else {
                raw_name.to_string()
            };
            let added_at = existing
                .as_ref()
                .map(|f| f.added_at.clone())
                .unwrap_or_else(|| Utc::now().to_rfc3339());
            let feed = RssFeed {
                id: id.clone(),
                url: raw_url.to_string(),
                name,
                folder,
                enabled,
                added_at,
            };

            let url_changed = existing.as_ref().is_none_or(|f| f.url != feed.url);
            if let Some(slot) = config.feeds.iter_mut().find(|f| f.id == id) {
                *slot = feed.clone();
            } else {
                config.feeds.push(feed.clone());
            }
            if url_changed {
                write_rss_cache(&room_dir, &id, &RssCache::default())?;
                queued_feeds.push(feed);
            }
        }
        "feed-remove" => {
            let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !valid_rss_id(id) {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS identifier",
                ));
            }
            config.feeds.retain(|f| f.id != id);
            for rule in &mut config.rules {
                if rule.feed_ids.iter().any(|x| x == id) {
                    rule.feed_ids.retain(|x| x != id);
                    if rule.feed_ids.is_empty() && rule.folders.is_empty() {
                        rule.enabled = false;
                        rule.needs_selection = Some(true);
                    }
                }
            }
            for brief in &mut config.briefs {
                if let Some(obj) = brief.as_object_mut() {
                    let folders_empty = obj
                        .get("folders")
                        .and_then(|v| v.as_array())
                        .is_none_or(|a| a.is_empty());
                    let became_empty = obj
                        .get_mut("feedIds")
                        .and_then(|v| v.as_array_mut())
                        .is_some_and(|arr| {
                            let before = arr.len();
                            arr.retain(|v| v.as_str() != Some(id));
                            arr.len() != before && arr.is_empty()
                        });
                    if became_empty && folders_empty {
                        obj.insert("enabled".into(), json!(false));
                        obj.insert("needsSelection".into(), json!(true));
                    }
                }
            }
            let _ = write_rss_cache(&room_dir, id, &RssCache::default());
        }
        "opml-import" => {
            let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let (added, duplicates, invalid) = parse_opml_import(content, &config.feeds);
            let imported = added.len();
            config.feeds.extend(added.clone());
            queued_feeds = added;
            report = Some(json!({
                "imported": imported,
                "duplicates": duplicates,
                "invalid": invalid,
            }));
        }
        "rule-save" => {
            let Some(rule_val) = body.get("rule") else {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid exclusion rule",
                ));
            };
            let rule: RssRule = match serde_json::from_value(rule_val.clone()) {
                Ok(r) => r,
                Err(_) => {
                    return Ok(rss_error_response(
                        StatusCode::BAD_REQUEST,
                        "Invalid exclusion rule",
                    ));
                }
            };
            if !valid_rss_id(&rule.id) || rule.name.trim().is_empty() || rule.conditions.is_empty()
            {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid exclusion rule",
                ));
            }
            config.rules.retain(|r| r.id != rule.id);
            config.rules.push(rule);
        }
        "rule-remove" => {
            let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !valid_rss_id(id) {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS identifier",
                ));
            }
            config.rules.retain(|r| r.id != id);
        }
        "brief-save" => {
            let Some(brief_val) = body.get("brief").filter(|v| v.is_object()) else {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid AI brief configuration",
                ));
            };
            let id = brief_val.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !valid_rss_id(id) {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid AI brief configuration",
                ));
            }
            config
                .briefs
                .retain(|b| b.get("id").and_then(|v| v.as_str()) != Some(id));
            config.briefs.push(brief_val.clone());
        }
        "brief-remove" => {
            let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !valid_rss_id(id) {
                return Ok(rss_error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid RSS identifier",
                ));
            }
            config
                .briefs
                .retain(|b| b.get("id").and_then(|v| v.as_str()) != Some(id));
        }
        _ => {
            return Ok(rss_error_response(
                StatusCode::BAD_REQUEST,
                "Unknown RSS action",
            ));
        }
    }

    config.revision = config.revision.saturating_add(1);
    write_rss_config(&room_dir, &config)?;

    for feed in queued_feeds.into_iter().filter(|f| f.enabled) {
        state.rss.queue_refresh(&room, feed);
    }

    let mut snapshot = state.rss.build_state(&room)?;
    if let (Some(rep), Some(obj)) = (report, snapshot.as_object_mut()) {
        obj.insert("report".into(), rep);
    }
    Ok(rss_json_response(StatusCode::OK, snapshot))
}

#[derive(Debug, Deserialize)]
struct LlmWikiReaderQuery {
    path: Option<String>,
    writable: Option<String>,
}

async fn api_llm_wiki_reader(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<LlmWikiReaderQuery>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    if q.writable.is_some() {
        return Ok((
            StatusCode::OK,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({ "writable": true })),
        )
            .into_response());
    }

    let req_path = q.path.unwrap_or_default();
    let trimmed = req_path.trim().trim_matches('/');

    // Return `{ kind: "ordinary" }` for all regular KB pages, folders, PDFs,
    // notes, wiki pages, etc. so `<RawSourceBoundary>` renders the normal viewer/editor.
    // For the `raw` root itself, if there are no managed captured sources, still
    // treat as ordinary so users can browse raw files directly.
    let _ = trimmed;
    Ok((
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "kind": "ordinary" })),
    )
        .into_response())
}

#[derive(Debug, Deserialize)]
struct LlmWikiGraphQuery {
    path: Option<String>,
    diagnostics: Option<String>,
}

async fn api_llm_wiki_graph(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<LlmWikiGraphQuery>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let manifest = read_cabinet_manifest_json(&state.config.data_dir);
    let wiki_dir = manifest
        .as_ref()
        .and_then(|m| m.pointer("/llmWiki/paths/wiki"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("wiki");
    let expected_graph_path = format!("{}/graph.json", wiki_dir.trim_matches('/'));
    let requested = q
        .path
        .as_deref()
        .unwrap_or("")
        .trim()
        .trim_matches('/');
    if !requested.is_empty() && requested != expected_graph_path {
        return Ok((
            StatusCode::NOT_FOUND,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({ "error": "Not a Wiki graph" })),
        )
            .into_response());
    }
    let fs_path = cabinet_core::path_policy::resolve_content_path(
        &state.config.data_dir,
        &expected_graph_path,
    )?;
    let Ok(raw) = fs::read_to_string(&fs_path) else {
        return Ok((
            StatusCode::NOT_FOUND,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({ "error": "No knowledge graph yet" })),
        )
            .into_response());
    };
    let graph: JsonValue = serde_json::from_str(&raw)
        .map_err(|e| CoreError::Internal(format!("invalid wiki graph.json: {e}")))?;
    if q.diagnostics.as_deref() == Some("1") {
        return Ok((
            StatusCode::OK,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({
                "kind": "cabinet-wiki-graph-diagnostics",
                "generatedAt": graph.get("generatedAt").cloned().unwrap_or(JsonValue::Null),
                "stats": graph.get("stats").cloned().unwrap_or_else(|| json!({})),
                "warnings": graph.get("warnings").cloned().unwrap_or_else(|| json!([])),
                "diagnostics": {},
            })),
        )
            .into_response());
    }
    Ok((
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(graph),
    )
        .into_response())
}

fn build_llm_wiki_status(state: &AppState) -> JsonValue {
    let data_dir = &state.config.data_dir;
    let manifest = read_cabinet_manifest_json(data_dir);
    let cabinet_name = manifest
        .as_ref()
        .and_then(|m| m.get("name"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .or_else(|| {
            data_dir
                .file_name()
                .and_then(|s| s.to_str())
                .map(String::from)
        })
        .unwrap_or_else(|| "Cabinet".to_string());
    let enabled = manifest
        .as_ref()
        .and_then(|m| m.pointer("/llmWiki/enabled"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let wiki_path = manifest
        .as_ref()
        .and_then(|m| m.pointer("/llmWiki/paths/wiki"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("wiki")
        .to_string();

    let workflow_path = data_dir
        .join(".cabinet-state")
        .join("llm-wiki")
        .join("workflow.json");
    let workflow = read_json_file(&workflow_path).unwrap_or_else(|| json!({}));
    let folders: Vec<String> = workflow
        .get("folders")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let running = workflow
        .get("running")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let selected_agent = workflow
        .get("agentSlug")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from);
    let agent_model = workflow
        .get("agentModel")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from);

    let prov_settings = read_providers_settings_file(data_dir);
    let default_provider = prov_settings
        .get("defaultProvider")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("claude-code");
    let default_model = prov_settings
        .get("defaultModel")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from);
    let matched_spec = PROVIDER_SPECS
        .iter()
        .find(|s| s.id == default_provider)
        .or_else(|| PROVIDER_SPECS.first());
    let prov_available = matched_spec
        .map(|s| resolve_provider_binary(s).is_some())
        .unwrap_or(false);
    let prov_name = matched_spec.map(|s| s.name).unwrap_or(default_provider);

    // Collect agents from cabinet personas + .global-agents
    let mut agents: Vec<JsonValue> = Vec::new();
    let mut seen_slugs = std::collections::HashSet::new();
    if let Ok(personas) = list_personas(data_dir, None, true) {
        for p in personas {
            if seen_slugs.insert(p.slug.clone()) {
                agents.push(json!({
                    "slug": p.slug,
                    "name": p.title,
                    "provider": p.provider.unwrap_or_else(|| default_provider.to_string()),
                    "model": default_model,
                    "active": true,
                }));
            }
        }
    }
    let global_agents_dir = data_dir.join(".global-agents");
    if let Ok(entries) = fs::read_dir(&global_agents_dir) {
        for entry in entries.flatten() {
            let slug = entry.file_name().to_string_lossy().to_string();
            if slug.starts_with('.') || !entry.path().is_dir() {
                continue;
            }
            if seen_slugs.insert(slug.clone()) {
                let display = slug
                    .split(['-', '_'])
                    .filter(|s| !s.is_empty())
                    .map(|w| {
                        let mut c = w.chars();
                        match c.next() {
                            Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
                            None => String::new(),
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                agents.push(json!({
                    "slug": slug,
                    "name": if display.is_empty() { slug.clone() } else { display },
                    "provider": default_provider,
                    "model": default_model,
                    "active": true,
                }));
            }
        }
    }
    if let Some(ref sel) = selected_agent {
        if seen_slugs.insert(sel.clone()) {
            agents.push(json!({
                "slug": sel,
                "name": sel,
                "provider": default_provider,
                "model": default_model,
                "active": true,
            }));
        }
    }

    // Read graph metadata if wiki/graph.json exists
    let graph_path = data_dir.join(&wiki_path).join("graph.json");
    let graph = read_json_file(&graph_path).map(|g| {
        let nodes_count = g
            .pointer("/stats/nodes")
            .and_then(|v| v.as_u64())
            .or_else(|| g.get("nodes").and_then(|v| v.as_array()).map(|a| a.len() as u64))
            .unwrap_or(0);
        let edges_count = g
            .pointer("/stats/edges")
            .and_then(|v| v.as_u64())
            .or_else(|| g.get("edges").and_then(|v| v.as_array()).map(|a| a.len() as u64))
            .unwrap_or(0);
        json!({
            "generatedAt": g.get("generatedAt").cloned().unwrap_or_else(|| json!(Utc::now().to_rfc3339())),
            "jobId": g.get("jobId").cloned().unwrap_or_else(|| json!("local")),
            "stats": {
                "nodes": nodes_count,
                "edges": edges_count,
            },
            "warnings": g.get("warnings").cloned().unwrap_or_else(|| json!([])),
        })
    });

    json!({
        "enabled": enabled,
        "cabinetName": cabinet_name,
        "running": running,
        "busy": false,
        "error": JsonValue::Null,
        "folders": folders,
        "wikiPath": wiki_path,
        "selectedAgent": selected_agent,
        "agentModel": agent_model,
        "agents": agents,
        "provider": {
            "available": prov_available,
            "message": if prov_available {
                format!("Using {prov_name}.")
            } else {
                format!("{prov_name} CLI is not installed.")
            },
            "provider": default_provider,
            "model": default_model,
            "hardened": true,
        },
        "jobs": [],
        "graph": graph,
        "sources": [],
    })
}

fn collect_wiki_folder_notes(
    root: &std::path::Path,
    dir: &std::path::Path,
    notes: &mut Vec<JsonValue>,
    skipped: &mut Vec<JsonValue>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            collect_wiki_folder_notes(root, &path, notes, skipped);
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if rel.is_empty() {
                continue;
            }
            if name.to_ascii_lowercase().ends_with(".md") {
                notes.push(json!({ "path": rel, "bytes": meta.len() }));
            } else {
                skipped.push(json!({ "path": rel, "reason": "non-markdown file" }));
            }
        }
    }
}

async fn api_llm_wiki_workflow_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(build_llm_wiki_status(&state)))
}

async fn api_llm_wiki_workflow_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let workflow_dir = state
        .config
        .data_dir
        .join(".cabinet-state")
        .join("llm-wiki");
    let workflow_path = workflow_dir.join("workflow.json");

    if action == "inspect" {
        let folders: Vec<String> = body
            .get("folders")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().trim_matches('/').to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut notes = Vec::new();
        let mut skipped = Vec::new();
        for folder in &folders {
            if let Ok(abs) =
                cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, folder)
            {
                if abs.is_dir() {
                    collect_wiki_folder_notes(&state.config.data_dir, &abs, &mut notes, &mut skipped);
                }
            }
        }
        let fp_input = serde_json::to_string(&notes).unwrap_or_default();
        let fingerprint = sha256_hex(fp_input.as_bytes());
        return Ok(Json(json!({
            "fingerprint": fingerprint,
            "notes": notes,
            "skipped": skipped,
        })));
    }

    let mut wf = read_json_file(&workflow_path)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    match action {
        "pause" => {
            wf.insert("running".into(), json!(false));
        }
        "resume" => {
            wf.insert("running".into(), json!(true));
        }
        "agent" => {
            if let Some(slug) = body.get("agentSlug").and_then(|v| v.as_str()) {
                if slug.trim().is_empty() {
                    wf.remove("agentSlug");
                } else {
                    wf.insert("agentSlug".into(), json!(slug.trim()));
                }
            }
        }
        "agent-model" => {
            if let Some(model) = body.get("model").and_then(|v| v.as_str()) {
                if model.trim().is_empty() {
                    wf.remove("agentModel");
                } else {
                    wf.insert("agentModel".into(), json!(model.trim()));
                }
            }
        }
        _ => {}
    }
    fs::create_dir_all(&workflow_dir).map_err(CoreError::Io)?;
    let serialized = serde_json::to_string_pretty(&JsonValue::Object(wf))
        .map_err(|e| CoreError::Internal(format!("workflow.json serialize failed: {e}")))?;
    let tmp = workflow_dir.join(format!("workflow.json.tmp-{}", std::process::id()));
    fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp, &workflow_path).map_err(CoreError::Io)?;

    Ok(Json(build_llm_wiki_status(&state)))
}

async fn api_not_found_json(AxumPath(rest): AxumPath<String>) -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": format!("API route not found: /api/{rest}") })),
    )
        .into_response()
}

async fn api_telemetry_noop() -> Json<JsonValue> {
    Json(json!({ "ok": true }))
}
