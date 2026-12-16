//! Browser-facing `/api/library/*` and `/api/ebooks/*` HTTP routes for `cabinetd`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::{Mutex, OnceLock};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value as JsonValue, json};
use tokio::sync::broadcast;

use cabinet_core::db::CabinetDb;
use cabinet_core::epub::{prefetch_epub_zip, read_epub_entry_bytes, search_epub_content};
use cabinet_core::error::CoreError;
use cabinet_core::library::{
    CreateVocabularyRequest, LibraryListQuery, LibraryScanOutcome, SaveRssArticleRequest,
    UpdateLibraryItemPatch, UpsertAnnotationRequest, UpsertProgressRequest,
    convert_epub_to_markdown_file, create_shelf, create_vocabulary, delete_annotation,
    delete_library_item, delete_shelf, delete_vocabulary, get_library_item, get_locations_blob,
    get_saved_rss_article, index_file_item, list_annotations, list_library_items, list_shelves,
    list_vocabulary, lookup_dictionary_word, read_cached_cover_with_mime, rename_shelf,
    save_rss_article_to_library, set_locations_blob, set_shelf_membership,
    sync_annotations_to_markdown, sync_room_library, update_library_item, upsert_annotation,
    upsert_reading_progress,
};
use cabinet_core::library_cover::{CoverResolutionOutcome, resolve_library_item_cover};
use cabinet_core::opds::{
    add_opds_catalog, delete_opds_catalog, download_opds_epub_to_room, fetch_opds_feed,
    list_opds_catalogs,
};
use cabinet_core::path_policy::resolve_content_path;

static NATIVE_TTS_CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();

type InFlightScanSender = broadcast::Sender<Result<LibraryScanOutcome, String>>;
static IN_FLIGHT_LIBRARY_SCANS: OnceLock<tokio::sync::Mutex<HashMap<String, InFlightScanSender>>> =
    OnceLock::new();

type InFlightCoverSender = broadcast::Sender<Result<CoverResolutionOutcome, String>>;
static IN_FLIGHT_COVER_RESOLUTIONS: OnceLock<
    tokio::sync::Mutex<HashMap<String, InFlightCoverSender>>,
> = OnceLock::new();

fn in_flight_cover_resolutions() -> &'static tokio::sync::Mutex<HashMap<String, InFlightCoverSender>>
{
    IN_FLIGHT_COVER_RESOLUTIONS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

async fn run_coalesced_cover_resolution(
    data_dir: PathBuf,
    db: CabinetDb,
    item_id: String,
) -> Result<CoverResolutionOutcome, ApiError> {
    let key = format!("{}::{item_id}", data_dir.display());
    let mut existing_rx = None;
    let tx = {
        let mut map = in_flight_cover_resolutions().lock().await;
        if let Some(sender) = map.get(&key) {
            existing_rx = Some(sender.subscribe());
            None
        } else {
            let (sender, _) = broadcast::channel(1);
            map.insert(key.clone(), sender.clone());
            Some(sender)
        }
    };

    if let Some(mut rx) = existing_rx {
        return match rx.recv().await {
            Ok(Ok(outcome)) => Ok(outcome),
            Ok(Err(msg)) => Err(CoreError::Internal(msg).into()),
            Err(_) => Err(CoreError::Internal("shared cover resolution cancelled".into()).into()),
        };
    }

    let sender = tx.expect("sender created for leader cover resolution");
    let res = tokio::task::spawn_blocking(move || {
        resolve_library_item_cover(&data_dir, &db, &item_id)
    })
    .await;

    {
        let mut map = in_flight_cover_resolutions().lock().await;
        map.remove(&key);
    }

    match res {
        Ok(Ok(outcome)) => {
            let _ = sender.send(Ok(outcome.clone()));
            Ok(outcome)
        }
        Ok(Err(err)) => {
            let _ = sender.send(Err(err.to_string()));
            Err(err.into())
        }
        Err(join_err) => {
            let msg = format!("cover resolution worker failed: {join_err}");
            let _ = sender.send(Err(msg.clone()));
            Err(CoreError::Internal(msg).into())
        }
    }
}

fn in_flight_scans() -> &'static tokio::sync::Mutex<HashMap<String, InFlightScanSender>> {
    IN_FLIGHT_LIBRARY_SCANS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

fn scan_coalesce_key(data_dir: &std::path::Path, room: Option<&str>) -> String {
    let norm_room = room
        .map(str::trim)
        .filter(|r| !r.is_empty() && *r != "." && *r != "__root__")
        .unwrap_or("");
    format!("{}::{}", data_dir.display(), norm_room)
}

/// Coalesces concurrent room library scans so multiple simultaneous opens of
/// the same room share a single disk walk instead of duplicating work.
async fn run_coalesced_room_sync(
    data_dir: PathBuf,
    db: CabinetDb,
    room: Option<String>,
) -> Result<LibraryScanOutcome, ApiError> {
    let key = scan_coalesce_key(&data_dir, room.as_deref());
    let mut existing_rx = None;
    let tx = {
        let mut map = in_flight_scans().lock().await;
        if let Some(sender) = map.get(&key) {
            existing_rx = Some(sender.subscribe());
            None
        } else {
            let (sender, _) = broadcast::channel(1);
            map.insert(key.clone(), sender.clone());
            Some(sender)
        }
    };

    if let Some(mut rx) = existing_rx {
        return match rx.recv().await {
            Ok(Ok(outcome)) => Ok(outcome),
            Ok(Err(msg)) => Err(CoreError::Internal(msg).into()),
            Err(_) => Err(CoreError::Internal("shared library scan cancelled".into()).into()),
        };
    }

    let sender = tx.expect("sender created for leader scan");
    let room_clone = room.clone();
    let res = tokio::task::spawn_blocking(move || {
        sync_room_library(&data_dir, &db, room_clone.as_deref())
    })
    .await;

    {
        let mut map = in_flight_scans().lock().await;
        map.remove(&key);
    }

    match res {
        Ok(Ok(outcome)) => {
            let _ = sender.send(Ok(outcome.clone()));
            Ok(outcome)
        }
        Ok(Err(err)) => {
            let _ = sender.send(Err(err.to_string()));
            Err(err.into())
        }
        Err(join_err) => {
            let msg = format!("library scan worker failed: {join_err}");
            let _ = sender.send(Err(msg.clone()));
            Err(CoreError::Internal(msg).into())
        }
    }
}

fn native_tts_slot() -> &'static Mutex<Option<Child>> {
    NATIVE_TTS_CHILD.get_or_init(|| Mutex::new(None))
}

fn stop_native_tts_process() {
    if let Ok(mut guard) = native_tts_slot().lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

use crate::spa_compat::require_browser_auth;
use crate::{ApiError, AppState, sync_md_vpath};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/library", get(api_library_list))
        .route("/api/library/index", post(api_library_index))
        .route("/api/library/items/by-path", get(api_library_item_by_path))
        .route(
            "/api/library/items/{id}",
            get(api_library_item_get)
                .patch(api_library_item_patch)
                .delete(api_library_item_delete),
        )
        .route(
            "/api/library/items/{id}/resolve-cover",
            post(api_library_item_resolve_cover),
        )
        .route(
            "/api/library/items/{id}/progress",
            put(api_library_progress_put),
        )
        .route(
            "/api/library/items/{id}/locations",
            get(api_library_locations_get)
                .put(api_library_locations_put)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route(
            "/api/library/items/{id}/annotations",
            get(api_library_item_annotations_get).post(api_library_item_annotations_post),
        )
        .route(
            "/api/library/items/{id}/annotations/{annotation_id}",
            delete(api_library_item_annotations_delete),
        )
        .route(
            "/api/library/items/{id}/export-notes",
            post(api_library_item_export_notes),
        )
        .route("/api/library/annotations", get(api_library_annotations_list))
        .route(
            "/api/library/shelves",
            get(api_library_shelves_list).post(api_library_shelves_create),
        )
        .route(
            "/api/library/shelves/{id}",
            axum::routing::patch(api_library_shelves_patch).delete(api_library_shelves_delete),
        )
        .route(
            "/api/library/shelves/{id}/items",
            put(api_library_shelves_set_item),
        )
        .route(
            "/api/library/vocabulary",
            get(api_library_vocab_list).post(api_library_vocab_create),
        )
        .route(
            "/api/library/vocabulary/{id}",
            delete(api_library_vocab_delete),
        )
        .route("/api/library/covers/{sha}", get(api_library_cover_get))
        .route("/api/library/dictionary", get(api_library_dictionary_lookup))
        .route(
            "/api/library/opds/catalogs",
            get(api_library_opds_catalogs_list).post(api_library_opds_catalogs_add),
        )
        .route(
            "/api/library/opds/catalogs/{id}",
            delete(api_library_opds_catalogs_delete),
        )
        .route("/api/library/opds/browse", get(api_library_opds_browse))
        .route("/api/library/opds/download", post(api_library_opds_download))
        .route("/api/library/rss-articles", post(api_library_rss_save))
        .route("/api/library/rss-articles/{id}", get(api_library_rss_get))
        .route("/api/ebooks/prefetch", get(api_ebooks_prefetch))
        .route("/api/ebooks/entry", get(api_ebooks_entry))
        .route("/api/ebooks/search", get(api_ebooks_search))
        .route("/api/ebooks/convert-markdown", post(api_ebooks_convert_markdown))
        .route("/api/ebooks/tts-speak", post(api_ebooks_tts_speak))
        .route("/api/ebooks/tts-stop", post(api_ebooks_tts_stop))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibraryGetParams {
    room: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    favorite: Option<String>,
    shelf_id: Option<String>,
    q: Option<String>,
    sync: Option<String>,
}

async fn api_library_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<LibraryGetParams>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let should_sync = matches!(params.sync.as_deref(), Some("1") | Some("true") | None);
    let data_dir = state.config.data_dir.clone();
    let db = state.db.clone();
    let room_for_sync = params.room.clone();
    let sync = if should_sync {
        Some(run_coalesced_room_sync(data_dir, db, room_for_sync).await?)
    } else {
        None
    };

    let fav = match params.favorite.as_deref() {
        Some("1") | Some("true") => Some(true),
        Some("0") | Some("false") => Some(false),
        _ => None,
    };
    let query = LibraryListQuery {
        room: params.room.clone(),
        kind: params.kind,
        status: params.status,
        favorite: fav,
        shelf_id: params.shelf_id,
        q: params.q,
    };
    let db_read = state.db.clone();
    let room_read = params.room.clone();
    let (items, shelves) = tokio::task::spawn_blocking(move || {
        let items = list_library_items(&db_read, &query)?;
        let shelves = list_shelves(&db_read, room_read.as_deref())?;
        Ok::<_, CoreError>((items, shelves))
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(json!({ "items": items, "shelves": shelves, "sync": sync })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibraryIndexBody {
    path: Option<String>,
    room: Option<String>,
}

async fn api_library_index(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<LibraryIndexBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let data_dir = state.config.data_dir.clone();
    let db = state.db.clone();
    if let Some(p) = body.path {
        let item = tokio::task::spawn_blocking(move || index_file_item(&data_dir, &db, &p))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))??;
        return Ok(Json(json!({ "item": item })));
    }
    let room = body.room;
    let indexed = run_coalesced_room_sync(data_dir, db, room).await?;
    Ok(Json(json!({ "indexed": indexed.indexed, "sync": indexed })))
}

#[derive(Debug, Deserialize)]
struct PathQuery {
    path: String,
}

async fn api_library_item_by_path(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PathQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let data_dir = state.config.data_dir.clone();
    let db = state.db.clone();
    let path = q.path;
    let item = tokio::task::spawn_blocking(move || index_file_item(&data_dir, &db, &path))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(json!({ "item": item })))
}

async fn api_library_item_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let item = get_library_item(&state.db, &id)?
        .ok_or_else(|| CoreError::NotFound(format!("Library item not found: {id}")))?;
    Ok(Json(json!({ "item": item })))
}

async fn api_library_item_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(patch): Json<UpdateLibraryItemPatch>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let item = update_library_item(&state.db, &id, &patch)?;
    Ok(Json(json!({ "item": item })))
}

async fn api_library_item_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let data_dir = state.config.data_dir.clone();
    let db = state.db.clone();
    let deleted = tokio::task::spawn_blocking(move || delete_library_item(&data_dir, &db, &id))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    if deleted.virtual_path.is_some() {
        state.tree.invalidate();
    }
    Ok(Json(json!({
        "ok": true,
        "id": deleted.id,
        "kind": deleted.kind,
        "virtualPath": deleted.virtual_path
    })))
}

async fn api_library_item_resolve_cover(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let outcome = run_coalesced_cover_resolution(
        state.config.data_dir.clone(),
        state.db.clone(),
        id,
    )
    .await?;
    Ok(Json(json!({
        "item": outcome.item,
        "source": outcome.source,
        "provider": outcome.provider
    })))
}

async fn api_library_progress_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<UpsertProgressRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let progress = upsert_reading_progress(&state.db, &id, &body)?;
    Ok(Json(json!({ "progress": progress })))
}

async fn api_library_locations_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    match get_locations_blob(&state.db, &id)? {
        Some(bytes) => Ok((
            [(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"))],
            bytes,
        )
            .into_response()),
        None => Ok(StatusCode::NO_CONTENT.into_response()),
    }
}

async fn api_library_locations_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    require_browser_auth(&state, &headers)?;
    set_locations_blob(&state.db, &id, &body)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn api_library_item_annotations_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let annotations = list_annotations(&state.db, Some(&id), None, None)?;
    Ok(Json(json!({ "annotations": annotations })))
}

async fn api_library_item_annotations_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<UpsertAnnotationRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let annotation = upsert_annotation(&state.config.data_dir, &state.db, &id, &body)?;
    if let Some(item) = get_library_item(&state.db, &id)? {
        if let Some(notes_path) = item.notes_md_path {
            state.tree.invalidate();
            sync_md_vpath(&state, &notes_path);
        }
    }
    Ok(Json(json!({ "annotation": annotation })))
}

async fn api_library_item_annotations_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((id, annotation_id)): AxumPath<(String, String)>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    delete_annotation(&state.config.data_dir, &state.db, &id, &annotation_id)?;
    if let Some(item) = get_library_item(&state.db, &id)? {
        if let Some(notes_path) = item.notes_md_path {
            sync_md_vpath(&state, &notes_path);
        }
    }
    Ok(Json(json!({ "ok": true })))
}

async fn api_library_item_export_notes(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let path = sync_annotations_to_markdown(&state.config.data_dir, &state.db, &id)?;
    if let Some(ref p) = path {
        state.tree.invalidate();
        sync_md_vpath(&state, p);
    }
    Ok(Json(json!({ "ok": true, "notesPath": path })))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnnotationsQuery {
    room: Option<String>,
    kind: Option<String>,
    item_id: Option<String>,
}

async fn api_library_annotations_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AnnotationsQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let annotations = list_annotations(
        &state.db,
        q.item_id.as_deref(),
        q.room.as_deref(),
        q.kind.as_deref(),
    )?;
    Ok(Json(json!({ "annotations": annotations })))
}

#[derive(Debug, Default, Deserialize)]
struct RoomQuery {
    room: Option<String>,
}

async fn api_library_shelves_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RoomQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let shelves = list_shelves(&state.db, q.room.as_deref())?;
    Ok(Json(json!({ "shelves": shelves })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateShelfBody {
    room_path: String,
    name: String,
}

async fn api_library_shelves_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateShelfBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let shelf = create_shelf(&state.db, &body.room_path, &body.name)?;
    Ok(Json(json!({ "shelf": shelf })))
}

#[derive(Debug, Deserialize)]
struct RenameShelfBody {
    name: String,
}

async fn api_library_shelves_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<RenameShelfBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    rename_shelf(&state.db, &id, &body.name)?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_library_shelves_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    delete_shelf(&state.db, &id)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShelfItemBody {
    item_id: String,
    present: bool,
}

async fn api_library_shelves_set_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<ShelfItemBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    set_shelf_membership(&state.db, &id, &body.item_id, body.present)?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_library_vocab_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RoomQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let words = list_vocabulary(&state.db, q.room.as_deref())?;
    Ok(Json(json!({ "words": words })))
}

async fn api_library_vocab_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateVocabularyRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let entry = create_vocabulary(&state.db, &body)?;
    Ok(Json(json!({ "word": entry })))
}

async fn api_library_vocab_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    delete_vocabulary(&state.db, &id)?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_library_cover_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(sha): AxumPath<String>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let (bytes, mime) = read_cached_cover_with_mime(&state.config.data_dir, &sha)?;
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    resp_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if mime == "image/svg+xml" {
        resp_headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("sandbox"),
        );
    }
    Ok((resp_headers, bytes).into_response())
}

async fn api_ebooks_prefetch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PathQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let abs = resolve_content_path(&state.config.data_dir, &q.path)?;
    if !abs.is_file() {
        return Err(CoreError::NotFound(format!("EPUB not found: {}", q.path)).into());
    }
    let prefetch = tokio::task::spawn_blocking(move || prefetch_epub_zip(&abs))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    let val = serde_json::to_value(prefetch).map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(Json(val))
}

#[derive(Debug, Deserialize)]
struct EntryQuery {
    path: String,
    entry: String,
}

async fn api_ebooks_entry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<EntryQuery>,
) -> Result<Response, ApiError> {
    require_browser_auth(&state, &headers)?;
    let abs = resolve_content_path(&state.config.data_dir, &q.path)?;
    if !abs.is_file() {
        return Err(CoreError::NotFound(format!("EPUB not found: {}", q.path)).into());
    }
    let entry = q.entry;
    let bytes = tokio::task::spawn_blocking(move || read_epub_entry_bytes(&abs, &entry))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok((
        [(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"))],
        bytes,
    )
        .into_response())
}

async fn api_library_rss_save(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SaveRssArticleRequest>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let data_dir = state.config.data_dir.clone();
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || {
        save_rss_article_to_library(&data_dir, &db, &body)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(json!({ "item": item })))
}

async fn api_library_rss_get(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let article = get_saved_rss_article(&state.config.data_dir, &state.db, &id)?;
    Ok(Json(json!({ "article": article })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpubSearchQuery {
    path: String,
    q: String,
    match_case: Option<String>,
    whole_word: Option<String>,
    limit: Option<usize>,
}

async fn api_ebooks_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<EpubSearchQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let abs = resolve_content_path(&state.config.data_dir, &q.path)?;
    if !abs.is_file() {
        return Err(CoreError::NotFound(format!("EPUB not found: {}", q.path)).into());
    }
    let query = q.q;
    let match_case = matches!(q.match_case.as_deref(), Some("1") | Some("true"));
    let whole_word = matches!(q.whole_word.as_deref(), Some("1") | Some("true"));
    let limit = q.limit.unwrap_or(100);
    let matches = tokio::task::spawn_blocking(move || {
        search_epub_content(&abs, &query, match_case, whole_word, limit)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(json!({ "matches": matches })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvertEpubBody {
    path: String,
    dest_path: Option<String>,
}

async fn api_ebooks_convert_markdown(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ConvertEpubBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let data_dir = state.config.data_dir.clone();
    let src = body.path;
    let dest = body.dest_path;
    let (markdown_path, chapters) = tokio::task::spawn_blocking(move || {
        convert_epub_to_markdown_file(&data_dir, &src, dest.as_deref())
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    sync_md_vpath(&state, &markdown_path);
    Ok(Json(json!({
        "ok": true,
        "markdownPath": markdown_path,
        "chapters": chapters
    })))
}

#[derive(Debug, Deserialize)]
struct DictionaryQuery {
    word: String,
}

async fn api_library_dictionary_lookup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DictionaryQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let data_dir = state.config.data_dir.clone();
    let db = state.db.clone();
    let word = q.word;
    let result = tokio::task::spawn_blocking(move || lookup_dictionary_word(&data_dir, &db, &word))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(json!({ "entry": result })))
}

async fn api_library_opds_catalogs_list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let catalogs = list_opds_catalogs(&state.db)?;
    Ok(Json(json!({ "catalogs": catalogs })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddOpdsCatalogBody {
    name: String,
    url: String,
    description: Option<String>,
}

async fn api_library_opds_catalogs_add(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AddOpdsCatalogBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let catalog = add_opds_catalog(
        &state.db,
        &body.name,
        &body.url,
        body.description.as_deref(),
    )?;
    Ok(Json(json!({ "catalog": catalog })))
}

async fn api_library_opds_catalogs_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    delete_opds_catalog(&state.db, &id)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
struct OpdsBrowseQuery {
    url: String,
}

async fn api_library_opds_browse(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<OpdsBrowseQuery>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let url = q.url;
    let feed = tokio::task::spawn_blocking(move || fetch_opds_feed(&url))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(json!({ "feed": feed })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpdsDownloadBody {
    url: String,
    title: String,
    room_path: Option<String>,
}

async fn api_library_opds_download(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<OpdsDownloadBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let data_dir = state.config.data_dir.clone();
    let db = state.db.clone();
    let url = body.url;
    let title = body.title;
    let room_path = body.room_path;
    let item = tokio::task::spawn_blocking(move || {
        download_opds_epub_to_room(&data_dir, &db, &url, &title, room_path.as_deref())
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    Ok(Json(json!({ "item": item })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeTtsSpeakBody {
    text: String,
    rate: Option<f32>,
    voice: Option<String>,
}

async fn api_ebooks_tts_speak(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<NativeTtsSpeakBody>,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let clean: String = body.text.trim().chars().take(4000).collect();
    if clean.is_empty() {
        return Ok(Json(json!({ "ok": true, "supported": true })));
    }
    stop_native_tts_process();
    let rate = body.rate.unwrap_or(1.0).clamp(0.5, 2.5);

    #[cfg(target_os = "macos")]
    {
        let wpm = (180.0 * rate).round() as u32;
        let mut cmd = Command::new("/usr/bin/say");
        cmd.args(["-r", &wpm.to_string()]);
        if let Some(ref v) = body.voice {
            let trimmed_v = v.trim();
            if !trimmed_v.is_empty() && trimmed_v.len() <= 64 {
                cmd.args(["-v", trimmed_v]);
            }
        }
        cmd.arg("--").arg(&clean);
        match cmd.spawn() {
            Ok(child) => {
                if let Ok(mut guard) = native_tts_slot().lock() {
                    *guard = Some(child);
                }
                return Ok(Json(json!({ "ok": true, "supported": true })));
            }
            Err(_) => {
                return Ok(Json(json!({ "ok": false, "supported": false })));
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (rate, body.voice);
        let mut cmd = Command::new("spd-say");
        cmd.arg("--").arg(&clean);
        match cmd.spawn() {
            Ok(child) => {
                if let Ok(mut guard) = native_tts_slot().lock() {
                    *guard = Some(child);
                }
                Ok(Json(json!({ "ok": true, "supported": true })))
            }
            Err(_) => Ok(Json(json!({ "ok": false, "supported": false }))),
        }
    }
}

async fn api_ebooks_tts_stop(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<JsonValue>, ApiError> {
    require_browser_auth(&state, &headers)?;
    stop_native_tts_process();
    Ok(Json(json!({ "ok": true })))
}
