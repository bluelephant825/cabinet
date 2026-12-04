use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tower_http::trace::TraceLayer;
use utoipa::{IntoParams, OpenApi, ToSchema};

use cabinet_core::config::CoreConfig;
use cabinet_core::error::{ApiErrorBody, CoreError};
use cabinet_core::files::{
    DirectoryEntry, DirectoryListing, PageDocument, WritePageRequest, WritePageResponse,
    list_directory, read_page, write_page_atomic,
};
use cabinet_core::markdown::FrontmatterData;
use cabinet_core::search::{
    AgentHit, PageHit, ReindexStats, SearchEngine, SearchMatch, SearchResponse, SearchScope,
    TaskHit,
};
use cabinet_core::watcher::{FileWatcherHandle, WatcherStatus};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<CoreConfig>,
    pub search: SearchEngine,
    pub watcher: Arc<FileWatcherHandle>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    pub index_ready: bool,
    pub indexed_pages: usize,
    pub watcher: WatcherStatus,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    /// Search query string.
    #[serde(default)]
    pub q: String,
    /// Search scope (`all`, `pages`, `agents`, `tasks`).
    pub scope: Option<String>,
    /// Maximum page results (default 50, max 200).
    pub limit: Option<usize>,
    /// Top-level room/cabinet slug for fail-closed scoping.
    pub cabinet: Option<String>,
    /// Set to `1` or `true` to opt into cross-room search.
    #[serde(alias = "includeOtherRooms")]
    pub include_other_rooms: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct ListFilesQuery {
    /// Virtual directory path relative to the active cabinet root (empty for root).
    #[serde(default)]
    pub path: String,
    /// Set to `1` or `true` to include dotfiles and ignored folders.
    #[serde(alias = "showHidden")]
    pub show_hidden: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct ReadPageQuery {
    /// Virtual page path (with or without `.md`).
    pub path: String,
}

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Cabinet Application Core API",
        version = "0.7.2",
        description = "OpenAPI-first native Rust core API (`cabinetd`) for Cabinet file management, persistent SQLite FTS5 search, native OS file watching, and room-confined operations."
    ),
    paths(
        health,
        search_v1,
        reindex_v1,
        list_files_v1,
        read_page_v1,
        write_page_v1,
    ),
    components(schemas(
        ApiErrorBody,
        HealthResponse,
        WatcherStatus,
        SearchScope,
        SearchMatch,
        PageHit,
        AgentHit,
        TaskHit,
        SearchResponse,
        ReindexStats,
        FrontmatterData,
        DirectoryEntry,
        DirectoryListing,
        PageDocument,
        WritePageRequest,
        WritePageResponse,
    ))
)]
pub struct ApiDoc;

pub fn openapi_json_pretty() -> String {
    serde_json::to_string_pretty(&ApiDoc::openapi()).expect("serialize OpenAPI spec")
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/openapi.json", get(openapi_spec))
        // Canonical OpenAPI v1 routes
        .route("/v1/search", get(search_v1))
        .route("/v1/search/reindex", post(reindex_v1))
        .route("/v1/files/list", get(list_files_v1))
        .route("/v1/files/page", get(read_page_v1).put(write_page_v1))
        // Drop-in compatibility alias for legacy daemon `/search`
        .route("/search", get(search_v1))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

struct ApiError(CoreError);

impl From<CoreError> for ApiError {
    fn from(value: CoreError) -> Self {
        Self(value)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match &self.0 {
            CoreError::Unauthorized => StatusCode::UNAUTHORIZED,
            CoreError::PathTraversal(_) => StatusCode::FORBIDDEN,
            CoreError::InvalidPath(_) => StatusCode::BAD_REQUEST,
            CoreError::NotFound(_) => StatusCode::NOT_FOUND,
            CoreError::Io(_)
            | CoreError::Sqlite(_)
            | CoreError::Watcher(_)
            | CoreError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, Json(self.0.to_body())).into_response()
    }
}

fn require_auth(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    state.config.verify_bearer_token(auth)?;
    Ok(())
}

fn is_truthy(raw: Option<&str>) -> bool {
    matches!(raw, Some("1" | "true" | "TRUE" | "yes"))
}

#[utoipa::path(
    get,
    path = "/health",
    responses(
        (status = 200, description = "Core health, search index status, and native watcher status", body = HealthResponse)
    )
)]
async fn health(State(state): State<AppState>) -> Result<Json<HealthResponse>, ApiError> {
    let indexed_pages = state.search.indexed_page_count()?;
    Ok(Json(HealthResponse {
        status: "ok".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        index_ready: state.search.is_ready(),
        indexed_pages,
        watcher: state.watcher.status(),
    }))
}

async fn openapi_spec() -> impl IntoResponse {
    (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        openapi_json_pretty(),
    )
}

#[utoipa::path(
    get,
    path = "/v1/search",
    params(SearchQuery),
    responses(
        (status = 200, description = "Fail-closed room-scoped search results", body = SearchResponse),
        (status = 401, description = "Missing or invalid daemon bearer token", body = ApiErrorBody)
    )
)]
async fn search_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<SearchQuery>,
) -> Result<Json<SearchResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let scope = SearchScope::parse(params.scope.as_deref());
    let limit = params.limit.unwrap_or(50);
    let include_other_rooms = is_truthy(params.include_other_rooms.as_deref());
    let result = state.search.search(
        &params.q,
        scope,
        limit,
        params.cabinet.as_deref(),
        include_other_rooms,
    )?;
    Ok(Json(result))
}

#[utoipa::path(
    post,
    path = "/v1/search/reindex",
    responses(
        (status = 200, description = "Incremental reindex completed", body = ReindexStats),
        (status = 401, description = "Missing or invalid daemon bearer token", body = ApiErrorBody)
    )
)]
async fn reindex_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<ReindexStats>, ApiError> {
    require_auth(&state, &headers)?;
    let stats = state.search.rebuild_index()?;
    Ok(Json(stats))
}

#[utoipa::path(
    get,
    path = "/v1/files/list",
    params(ListFilesQuery),
    responses(
        (status = 200, description = "Directory listing inside active cabinet", body = DirectoryListing),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 404, description = "Directory not found", body = ApiErrorBody)
    )
)]
async fn list_files_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ListFilesQuery>,
) -> Result<Json<DirectoryListing>, ApiError> {
    require_auth(&state, &headers)?;
    let show_hidden = is_truthy(params.show_hidden.as_deref());
    let listing = list_directory(&state.config.data_dir, &params.path, show_hidden)?;
    Ok(Json(listing))
}

#[utoipa::path(
    get,
    path = "/v1/files/page",
    params(ReadPageQuery),
    responses(
        (status = 200, description = "Markdown page content and parsed frontmatter", body = PageDocument),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 404, description = "Page not found", body = ApiErrorBody)
    )
)]
async fn read_page_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ReadPageQuery>,
) -> Result<Json<PageDocument>, ApiError> {
    require_auth(&state, &headers)?;
    let doc = read_page(&state.config.data_dir, &params.path)?;
    Ok(Json(doc))
}

#[utoipa::path(
    put,
    path = "/v1/files/page",
    request_body = WritePageRequest,
    responses(
        (status = 200, description = "Markdown page written atomically and synced to search index", body = WritePageResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody)
    )
)]
async fn write_page_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<WritePageRequest>,
) -> Result<Json<WritePageResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let result = write_page_atomic(&state.config.data_dir, &payload.path, &payload.content)?;
    // Immediately reflect the write in the SQLite FTS5 index without waiting for watcher debounce.
    let md_path = if result.path.ends_with(".md") || result.path.ends_with(".mdx") {
        result.path.clone()
    } else {
        format!("{}.md", result.path)
    };
    if let Ok(fs_path) =
        cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, &md_path)
    {
        let _ = state.search.sync_fs_path(&fs_path);
    }
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tempfile::TempDir;
    use tower::ServiceExt;

    fn test_app(token: Option<&str>) -> (TempDir, Router) {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        let config = CoreConfig {
            data_dir: data_dir.clone(),
            data_parent_dir: data_dir.clone(),
            search_db_path: data_dir.join(".cabinet-state/search-index.db"),
            bearer_token: token.map(|s| s.to_string()),
            host: "127.0.0.1".into(),
            port: 0,
            watch: false,
        };
        let search = SearchEngine::open_in_memory(data_dir).unwrap();
        search.rebuild_index().unwrap();
        let state = AppState {
            config: Arc::new(config),
            search,
            watcher: Arc::new(FileWatcherHandle::disabled()),
        };
        (tmp, build_router(state))
    }

    #[tokio::test]
    async fn health_and_openapi_endpoints_work() {
        let (_tmp, app) = test_app(Some("secret-token"));

        let res = app
            .clone()
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let res = app
            .oneshot(
                Request::builder()
                    .uri("/openapi.json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = axum::body::to_bytes(res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let spec: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(spec["info"]["title"], "Cabinet Application Core API");
        assert!(spec["paths"]["/v1/search"]["get"].is_object());
    }

    #[tokio::test]
    async fn enforces_bearer_auth_and_atomic_write_search_roundtrip() {
        let (_tmp, app) = test_app(Some("top-secret"));

        // Missing auth fails with 401.
        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/search?q=hello&cabinet=work")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // Path traversal rejected with 403.
        let traversal = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/files/page?path=../../etc/passwd")
                    .header("authorization", "Bearer top-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(traversal.status(), StatusCode::FORBIDDEN);

        // Atomic write immediately indexes the page for search.
        let write_body = serde_json::json!({
            "path": "work/architecture",
            "content": "---\ntitle: OpenAPI Core\ntags:\n  - rust\n---\n# Architecture\nCabinet Rust core with FTS5.\n"
        });
        let write_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/v1/files/page")
                    .header("authorization", "Bearer top-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(write_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(write_res.status(), StatusCode::OK);

        // Search scoped to work finds it.
        let search_res = app
            .oneshot(
                Request::builder()
                    .uri("/v1/search?q=FTS5&cabinet=work")
                    .header("authorization", "Bearer top-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(search_res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(search_res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let parsed: SearchResponse = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed.pages.len(), 1);
        assert_eq!(parsed.pages[0].path, "work/architecture");
        assert_eq!(parsed.pages[0].title, "OpenAPI Core");
    }
}
