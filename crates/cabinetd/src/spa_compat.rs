use std::convert::Infallible;
use std::fs;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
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
    UpdateRoomRequest, delete_room, list_rooms, patch_home_config, update_room_meta,
};
use cabinet_core::runner::detect_providers;
use cabinet_core::search::SearchScope;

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
        .route("/api/color-palettes", get(api_color_palettes))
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
        .route("/api/cabinets", get(api_cabinets_get))
        // Git
        .route("/api/git/commit", get(api_git_status).post(api_git_commit))
        .route("/api/git/log/{*path}", get(api_git_log_path))
        .route("/api/git/diff/{hash}", get(api_git_diff_hash))
        // Agents, Providers, Conversations & SSE Events
        .route("/api/agents/providers", get(api_agents_providers))
        .route("/api/agents/providers/status", get(api_agents_providers))
        .route("/api/agents/personas", get(api_agents_personas))
        .route(
            "/api/agents/conversations",
            get(api_agents_conversations_list).post(api_agents_conversations_create),
        )
        .route(
            "/api/agents/conversations/{id}",
            get(api_agents_conversation_get)
                .patch(api_agents_conversation_patch)
                .delete(api_agents_conversation_delete),
        )
        .route("/api/agents/events", get(api_agents_events_sse))
        // Browser Bookmarks
        .route(
            "/api/browser/bookmarks",
            get(api_browser_bookmarks_get).post(api_browser_bookmarks_post),
        )
        // Phase 9 workspace utilities: documents status, uploads, canvas, user profile, skills, history, public pages, telemetry
        .route("/api/documents/status", get(api_documents_status))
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
        .route("/api/history/activity", get(api_history_activity))
        .route("/api/pages/public", get(api_pages_public))
        .route("/api/telemetry", post(api_telemetry_noop))
}

async fn api_health() -> Json<JsonValue> {
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "core": "rust",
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

async fn api_color_palettes() -> Json<JsonValue> {
    Json(json!({ "palettes": [] }))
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
    let res = list_rooms(&state.config.data_dir, &state.config.data_parent_dir)?;
    Ok(Json(json!({ "cabinets": res.rooms })))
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

async fn api_agents_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let providers = detect_providers();
    Ok(Json(json!({ "providers": providers })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompatAgentQuery {
    cabinet: Option<String>,
    cabinet_path: Option<String>,
    include_other_rooms: Option<String>,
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
    Ok(Json(json!({ "personas": personas })))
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
    Ok(Json(json!({ "conversations": conversations })))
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
    Ok(Json(json!({ "conversation": detail })))
}

async fn api_agents_conversation_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<CabinetHintQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let detail = get_conversation(&state.config.data_dir, &id, q.cabinet.as_deref())?;
    Ok(Json(serde_json::to_value(detail).unwrap_or_else(|_| json!({}))))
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
    Ok(Json(serde_json::to_value(detail).unwrap_or_else(|_| json!({}))))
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

async fn api_browser_bookmarks_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let path = state
        .config
        .data_parent_dir
        .join(".cabinet-state")
        .join("bookmarks.json");
    let bookmarks = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<JsonValue>(&raw).ok())
        .unwrap_or_else(|| json!([]));
    Ok(Json(json!({ "bookmarks": bookmarks })))
}

async fn api_browser_bookmarks_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let state_dir = state.config.data_parent_dir.join(".cabinet-state");
    fs::create_dir_all(&state_dir).map_err(CoreError::Io)?;
    let target = state_dir.join("bookmarks.json");
    let data = payload
        .get("bookmarks")
        .cloned()
        .unwrap_or(payload);
    let serialized = serde_json::to_string_pretty(&data)
        .map_err(|e| CoreError::Internal(format!("bookmarks json failed: {e}")))?;
    let tmp_path = state_dir.join(format!("bookmarks.json.tmp-{}", std::process::id()));
    fs::write(&tmp_path, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp_path, &target).map_err(CoreError::Io)?;
    Ok(Json(json!({ "ok": true, "bookmarks": data })))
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

async fn api_user_profile_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let path = state
        .config
        .data_parent_dir
        .join(".cabinet-state")
        .join("user-profile.json");
    let profile = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<JsonValue>(&raw).ok())
        .unwrap_or_else(|| json!({ "name": "User", "role": "" }));
    Ok(Json(profile))
}

async fn api_user_profile_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<JsonValue>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let state_dir = state.config.data_parent_dir.join(".cabinet-state");
    fs::create_dir_all(&state_dir).map_err(CoreError::Io)?;
    let target = state_dir.join("user-profile.json");
    let serialized = serde_json::to_string_pretty(&payload)
        .map_err(|e| CoreError::Internal(format!("user profile json failed: {e}")))?;
    let tmp = state_dir.join(format!("user-profile.json.tmp-{}", std::process::id()));
    fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp, &target).map_err(CoreError::Io)?;
    Ok(Json(json!({ "ok": true, "profile": payload })))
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

async fn api_telemetry_noop() -> Json<JsonValue> {
    Json(json!({ "ok": true }))
}
