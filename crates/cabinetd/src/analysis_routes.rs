use axum::extract::{Path as AxumPath, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use cabinet_analysis::{
    AnalysisArtifact, AnalysisSessionSummary, AnalysisStatusResponse, AnalysisVisualization,
    EmbeddingJobStatus, EmbeddingStatusResponse, EmbeddingSyncRequest, ExecuteToolRequest,
    ExecuteToolResponse, ExportNotebookRequest, ExportNotebookResponse, ExportReportRequest,
    ExportReportResponse, GraphSnapshotDiff, GraphSnapshotEntry, GraphSyncReport, GraphSyncRequest,
    NotebookDriftCheckRequest, NotebookDriftReport, RecoveredGraphSnapshot, ResearchChatRequest,
    ResearchChatResponse, RunInvestigationRequest, SaveChartToPageRequest, SaveChartToPageResponse,
    ToolDescriptor, UpdateVisualizationRequest, XlsxWorkbookInfo, run_research_chat,
};
use cabinet_core::error::CoreError;

use crate::spa_compat::require_browser_auth;
use crate::{ApiError, AppState, require_auth};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisOkResponse {
    pub ok: bool,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisSessionsQuery {
    pub room_path: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct GraphSnapshotsQuery {
    pub graph_path: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSheetsQuery {
    /// Room-relative virtual path to a `.xlsx` or `.xlsm` workbook.
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSnapshotDiffRequest {
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    pub from_snapshot_id: String,
    pub to_snapshot_id: String,
}

fn default_graph_path() -> String {
    "wiki/graph.json".to_string()
}

// ===== Canonical OpenAPI `/v1/analysis/*` handlers =====

#[utoipa::path(
    get,
    path = "/v1/analysis/status",
    responses((status = 200, body = AnalysisStatusResponse))
)]
pub async fn analysis_status_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AnalysisStatusResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.status())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/tools",
    responses((status = 200, body = Vec<ToolDescriptor>))
)]
pub async fn analysis_tools_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ToolDescriptor>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.analysis.list_tools()))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/graph/sync",
    request_body = GraphSyncRequest,
    responses((status = 200, body = GraphSyncReport))
)]
pub async fn analysis_graph_sync_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GraphSyncRequest>,
) -> Result<Json<GraphSyncReport>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.sync_graph(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/graph/snapshots",
    params(GraphSnapshotsQuery),
    responses((status = 200, body = Vec<GraphSnapshotEntry>))
)]
pub async fn analysis_graph_snapshots_list_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GraphSnapshotsQuery>,
) -> Result<Json<Vec<GraphSnapshotEntry>>, ApiError> {
    require_auth(&state, &headers)?;
    let gpath = q.graph_path.unwrap_or_else(default_graph_path);
    let out = tokio::task::spawn_blocking(move || state.analysis.list_graph_snapshots(&gpath))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/graph/snapshots/diff",
    request_body = GraphSnapshotDiffRequest,
    responses((status = 200, body = GraphSnapshotDiff))
)]
pub async fn analysis_graph_snapshots_diff_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GraphSnapshotDiffRequest>,
) -> Result<Json<GraphSnapshotDiff>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || {
        state.analysis.diff_graph_snapshots(
            &req.graph_path,
            &req.from_snapshot_id,
            &req.to_snapshot_id,
        )
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/graph/snapshots/{id}",
    params(
        ("id" = String, Path, description = "Historical graph snapshot ID"),
        GraphSnapshotsQuery
    ),
    responses((status = 200, body = RecoveredGraphSnapshot))
)]
pub async fn analysis_graph_snapshot_recover_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<GraphSnapshotsQuery>,
) -> Result<Json<RecoveredGraphSnapshot>, ApiError> {
    require_auth(&state, &headers)?;
    let gpath = q.graph_path.unwrap_or_else(default_graph_path);
    let out = tokio::task::spawn_blocking(move || {
        state.analysis.recover_graph_snapshot_full(&gpath, &id)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/runs/{id}/cancel",
    params(("id" = String, Path, description = "Active analysis run ID")),
    responses((status = 200, body = AnalysisOkResponse))
)]
pub async fn analysis_cancel_run_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let ok = state.analysis.cancel_run(&id);
    Ok(Json(AnalysisOkResponse { ok }))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/execute",
    request_body = ExecuteToolRequest,
    responses((status = 200, body = ExecuteToolResponse))
)]
pub async fn analysis_execute_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ExecuteToolRequest>,
) -> Result<Json<ExecuteToolResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.execute_tool(req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/investigations",
    request_body = RunInvestigationRequest,
    responses((status = 200, body = AnalysisArtifact))
)]
pub async fn analysis_run_investigation_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RunInvestigationRequest>,
) -> Result<Json<AnalysisArtifact>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.run_investigation(req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/chat",
    request_body = ResearchChatRequest,
    responses((status = 200, body = ResearchChatResponse))
)]
pub async fn analysis_chat_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ResearchChatRequest>,
) -> Result<Json<ResearchChatResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let out =
        tokio::task::spawn_blocking(move || run_research_chat(&state.analysis, &state.ai_manager, req))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/sessions",
    params(AnalysisSessionsQuery),
    responses((status = 200, body = Vec<AnalysisSessionSummary>))
)]
pub async fn analysis_list_sessions_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AnalysisSessionsQuery>,
) -> Result<Json<Vec<AnalysisSessionSummary>>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || {
        state
            .analysis
            .list_sessions(q.room_path.as_deref(), q.limit.unwrap_or(50))
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/sessions/{id}",
    params(("id" = String, Path, description = "Analysis session ID")),
    responses((status = 200, body = AnalysisArtifact))
)]
pub async fn analysis_get_session_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisArtifact>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.get_session(&id))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??
        .ok_or_else(|| CoreError::NotFound("Analysis session not found".into()))?;
    Ok(Json(out))
}

#[utoipa::path(
    delete,
    path = "/v1/analysis/sessions/{id}",
    params(("id" = String, Path, description = "Analysis session ID")),
    responses((status = 200, body = AnalysisOkResponse))
)]
pub async fn analysis_delete_session_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let ok = tokio::task::spawn_blocking(move || state.analysis.delete_session(&id))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(AnalysisOkResponse { ok }))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/sessions/{id}/export-report",
    params(("id" = String, Path, description = "Analysis session ID")),
    request_body = ExportReportRequest,
    responses((status = 200, body = ExportReportResponse))
)]
pub async fn analysis_export_report_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<ExportReportRequest>,
) -> Result<Json<ExportReportResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let analysis = state.analysis.clone();
    let out = tokio::task::spawn_blocking(move || analysis.export_session_report(&id, &req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/sessions/{id}/export-ipynb",
    params(("id" = String, Path, description = "Analysis session ID")),
    request_body = ExportNotebookRequest,
    responses((status = 200, body = ExportNotebookResponse))
)]
pub async fn analysis_export_ipynb_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<ExportNotebookRequest>,
) -> Result<Json<ExportNotebookResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let analysis = state.analysis.clone();
    let out = tokio::task::spawn_blocking(move || analysis.export_session_notebook(&id, &req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/notebooks/check-drift",
    request_body = NotebookDriftCheckRequest,
    responses((status = 200, body = NotebookDriftReport))
)]
pub async fn analysis_check_notebook_drift_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<NotebookDriftCheckRequest>,
) -> Result<Json<NotebookDriftReport>, ApiError> {
    require_auth(&state, &headers)?;
    let out =
        tokio::task::spawn_blocking(move || state.analysis.check_notebook_drift(&req.path))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/xlsx/sheets",
    params(XlsxSheetsQuery),
    responses((status = 200, body = XlsxWorkbookInfo))
)]
pub async fn analysis_xlsx_sheets_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<XlsxSheetsQuery>,
) -> Result<Json<XlsxWorkbookInfo>, ApiError> {
    require_auth(&state, &headers)?;
    let out =
        tokio::task::spawn_blocking(move || state.analysis.inspect_xlsx_workbook(&q.path))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/sessions/{id}/save-chart",
    params(("id" = String, Path, description = "Analysis session ID")),
    request_body = SaveChartToPageRequest,
    responses((status = 200, body = SaveChartToPageResponse))
)]
pub async fn analysis_save_chart_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<SaveChartToPageRequest>,
) -> Result<Json<SaveChartToPageResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let analysis = state.analysis.clone();
    let out = tokio::task::spawn_blocking(move || analysis.save_session_chart_to_page(&id, &req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(out))
}

#[utoipa::path(
    put,
    path = "/v1/analysis/sessions/{id}/visualizations/{viz_id}",
    params(
        ("id" = String, Path, description = "Analysis session ID"),
        ("viz_id" = String, Path, description = "Visualization ID inside the session")
    ),
    request_body = UpdateVisualizationRequest,
    responses((status = 200, body = AnalysisVisualization))
)]
pub async fn analysis_update_visualization_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((id, viz_id)): AxumPath<(String, String)>,
    Json(req): Json<UpdateVisualizationRequest>,
) -> Result<Json<AnalysisVisualization>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || {
        state
            .analysis
            .update_session_visualization(&id, &viz_id, &req)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/embeddings/status",
    params(GraphSnapshotsQuery),
    responses((status = 200, body = EmbeddingStatusResponse))
)]
pub async fn analysis_embeddings_status_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GraphSnapshotsQuery>,
) -> Result<Json<EmbeddingStatusResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let gpath = q.graph_path.unwrap_or_else(default_graph_path);
    let out = tokio::task::spawn_blocking(move || state.analysis.embedding_status(&gpath))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/embeddings/sync",
    request_body = EmbeddingSyncRequest,
    responses((status = 200, body = EmbeddingJobStatus))
)]
pub async fn analysis_embeddings_sync_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<EmbeddingSyncRequest>,
) -> Result<Json<EmbeddingJobStatus>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.sync_embeddings(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    get,
    path = "/v1/analysis/embeddings/jobs/{id}",
    params(("id" = String, Path, description = "Embedding job ID")),
    responses((status = 200, body = EmbeddingJobStatus))
)]
pub async fn analysis_embeddings_job_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<EmbeddingJobStatus>, ApiError> {
    require_auth(&state, &headers)?;
    let out = state
        .analysis
        .get_embedding_job(&id)
        .ok_or_else(|| CoreError::NotFound(format!("Embedding job '{id}' not found")))?;
    Ok(Json(out))
}

#[utoipa::path(
    post,
    path = "/v1/analysis/embeddings/jobs/{id}/cancel",
    params(("id" = String, Path, description = "Embedding job ID")),
    responses((status = 200, body = AnalysisOkResponse))
)]
pub async fn analysis_embeddings_job_cancel_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let ok = state.analysis.cancel_embedding_job(&id);
    Ok(Json(AnalysisOkResponse { ok }))
}

pub fn v1_router() -> Router<AppState> {
    Router::new()
        .route("/v1/analysis/status", get(analysis_status_v1))
        .route("/v1/analysis/tools", get(analysis_tools_v1))
        .route("/v1/analysis/xlsx/sheets", get(analysis_xlsx_sheets_v1))
        .route(
            "/v1/analysis/embeddings/status",
            get(analysis_embeddings_status_v1),
        )
        .route(
            "/v1/analysis/embeddings/sync",
            post(analysis_embeddings_sync_v1),
        )
        .route(
            "/v1/analysis/embeddings/jobs/{id}",
            get(analysis_embeddings_job_v1),
        )
        .route(
            "/v1/analysis/embeddings/jobs/{id}/cancel",
            post(analysis_embeddings_job_cancel_v1),
        )
        .route("/v1/analysis/graph/sync", post(analysis_graph_sync_v1))
        .route(
            "/v1/analysis/graph/snapshots",
            get(analysis_graph_snapshots_list_v1),
        )
        .route(
            "/v1/analysis/graph/snapshots/diff",
            post(analysis_graph_snapshots_diff_v1),
        )
        .route(
            "/v1/analysis/graph/snapshots/{id}",
            get(analysis_graph_snapshot_recover_v1),
        )
        .route("/v1/analysis/execute", post(analysis_execute_v1))
        .route("/v1/analysis/runs/{id}/cancel", post(analysis_cancel_run_v1))
        .route(
            "/v1/analysis/investigations",
            post(analysis_run_investigation_v1),
        )
        .route("/v1/analysis/chat", post(analysis_chat_v1))
        .route("/v1/analysis/sessions", get(analysis_list_sessions_v1))
        .route(
            "/v1/analysis/sessions/{id}",
            get(analysis_get_session_v1).delete(analysis_delete_session_v1),
        )
        .route(
            "/v1/analysis/sessions/{id}/export-report",
            post(analysis_export_report_v1),
        )
        .route(
            "/v1/analysis/sessions/{id}/export-ipynb",
            post(analysis_export_ipynb_v1),
        )
        .route(
            "/v1/analysis/sessions/{id}/save-chart",
            post(analysis_save_chart_v1),
        )
        .route(
            "/v1/analysis/sessions/{id}/visualizations/{viz_id}",
            put(analysis_update_visualization_v1),
        )
        .route(
            "/v1/analysis/notebooks/check-drift",
            post(analysis_check_notebook_drift_v1),
        )
}

// ===== Browser-facing `/api/analysis/*` SPA compatibility routes =====

pub fn spa_router() -> Router<AppState> {
    Router::new()
        .route("/api/analysis/status", get(spa_status))
        .route("/api/analysis/tools", get(spa_tools))
        .route("/api/analysis/xlsx/sheets", get(spa_xlsx_sheets))
        .route(
            "/api/analysis/embeddings/status",
            get(spa_embeddings_status),
        )
        .route("/api/analysis/embeddings/sync", post(spa_embeddings_sync))
        .route(
            "/api/analysis/embeddings/jobs/{id}",
            get(spa_embeddings_job),
        )
        .route(
            "/api/analysis/embeddings/jobs/{id}/cancel",
            post(spa_embeddings_job_cancel),
        )
        .route("/api/analysis/graph/sync", post(spa_graph_sync))
        .route(
            "/api/analysis/graph/snapshots",
            get(spa_graph_snapshots_list),
        )
        .route(
            "/api/analysis/graph/snapshots/diff",
            post(spa_graph_snapshots_diff),
        )
        .route(
            "/api/analysis/graph/snapshots/{id}",
            get(spa_graph_snapshot_recover),
        )
        .route("/api/analysis/execute", post(spa_execute))
        .route("/api/analysis/runs/{id}/cancel", post(spa_cancel_run))
        .route(
            "/api/analysis/investigations",
            post(spa_run_investigation),
        )
        .route("/api/analysis/chat", post(spa_chat))
        .route("/api/analysis/sessions", get(spa_list_sessions))
        .route(
            "/api/analysis/sessions/{id}",
            get(spa_get_session).delete(spa_delete_session),
        )
        .route(
            "/api/analysis/sessions/{id}/export-report",
            post(spa_export_report),
        )
        .route(
            "/api/analysis/sessions/{id}/export-ipynb",
            post(spa_export_ipynb),
        )
        .route(
            "/api/analysis/sessions/{id}/save-chart",
            post(spa_save_chart),
        )
        .route(
            "/api/analysis/sessions/{id}/visualizations/{viz_id}",
            put(spa_update_visualization),
        )
        .route(
            "/api/analysis/notebooks/check-drift",
            post(spa_check_notebook_drift),
        )
}

async fn spa_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AnalysisStatusResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.status())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_tools(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ToolDescriptor>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.analysis.list_tools()))
}

async fn spa_graph_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GraphSyncRequest>,
) -> Result<Json<GraphSyncReport>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.sync_graph(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_graph_snapshots_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GraphSnapshotsQuery>,
) -> Result<Json<Vec<GraphSnapshotEntry>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let gpath = q.graph_path.unwrap_or_else(default_graph_path);
    let out = tokio::task::spawn_blocking(move || state.analysis.list_graph_snapshots(&gpath))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_graph_snapshots_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GraphSnapshotDiffRequest>,
) -> Result<Json<GraphSnapshotDiff>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || {
        state.analysis.diff_graph_snapshots(
            &req.graph_path,
            &req.from_snapshot_id,
            &req.to_snapshot_id,
        )
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_graph_snapshot_recover(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<GraphSnapshotsQuery>,
) -> Result<Json<RecoveredGraphSnapshot>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let gpath = q.graph_path.unwrap_or_else(default_graph_path);
    let out = tokio::task::spawn_blocking(move || {
        state.analysis.recover_graph_snapshot_full(&gpath, &id)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_cancel_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisOkResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let ok = state.analysis.cancel_run(&id);
    Ok(Json(AnalysisOkResponse { ok }))
}

async fn spa_execute(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ExecuteToolRequest>,
) -> Result<Json<ExecuteToolResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.execute_tool(req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_run_investigation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RunInvestigationRequest>,
) -> Result<Json<AnalysisArtifact>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.run_investigation(req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_chat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ResearchChatRequest>,
) -> Result<Json<ResearchChatResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out =
        tokio::task::spawn_blocking(move || run_research_chat(&state.analysis, &state.ai_manager, req))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AnalysisSessionsQuery>,
) -> Result<Json<Vec<AnalysisSessionSummary>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || {
        state
            .analysis
            .list_sessions(q.room_path.as_deref(), q.limit.unwrap_or(50))
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_get_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisArtifact>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.get_session(&id))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??
        .ok_or_else(|| CoreError::NotFound("Analysis session not found".into()))?;
    Ok(Json(out))
}

async fn spa_delete_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisOkResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let ok = tokio::task::spawn_blocking(move || state.analysis.delete_session(&id))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(AnalysisOkResponse { ok }))
}

async fn spa_export_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<ExportReportRequest>,
) -> Result<Json<ExportReportResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let analysis = state.analysis.clone();
    let out = tokio::task::spawn_blocking(move || analysis.export_session_report(&id, &req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(out))
}

async fn spa_export_ipynb(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<ExportNotebookRequest>,
) -> Result<Json<ExportNotebookResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let analysis = state.analysis.clone();
    let out = tokio::task::spawn_blocking(move || analysis.export_session_notebook(&id, &req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(out))
}

async fn spa_check_notebook_drift(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<NotebookDriftCheckRequest>,
) -> Result<Json<NotebookDriftReport>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out =
        tokio::task::spawn_blocking(move || state.analysis.check_notebook_drift(&req.path))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_xlsx_sheets(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<XlsxSheetsQuery>,
) -> Result<Json<XlsxWorkbookInfo>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out =
        tokio::task::spawn_blocking(move || state.analysis.inspect_xlsx_workbook(&q.path))
            .await
            .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_save_chart(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<SaveChartToPageRequest>,
) -> Result<Json<SaveChartToPageResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let analysis = state.analysis.clone();
    let out = tokio::task::spawn_blocking(move || analysis.save_session_chart_to_page(&id, &req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    state.tree.invalidate();
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(out))
}

async fn spa_update_visualization(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((id, viz_id)): AxumPath<(String, String)>,
    Json(req): Json<UpdateVisualizationRequest>,
) -> Result<Json<AnalysisVisualization>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || {
        state
            .analysis
            .update_session_visualization(&id, &viz_id, &req)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_embeddings_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GraphSnapshotsQuery>,
) -> Result<Json<EmbeddingStatusResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let gpath = q.graph_path.unwrap_or_else(default_graph_path);
    let out = tokio::task::spawn_blocking(move || state.analysis.embedding_status(&gpath))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_embeddings_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<EmbeddingSyncRequest>,
) -> Result<Json<EmbeddingJobStatus>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.analysis.sync_embeddings(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_embeddings_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<EmbeddingJobStatus>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = state
        .analysis
        .get_embedding_job(&id)
        .ok_or_else(|| CoreError::NotFound(format!("Embedding job '{id}' not found")))?;
    Ok(Json(out))
}

async fn spa_embeddings_job_cancel(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AnalysisOkResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let ok = state.analysis.cancel_embedding_job(&id);
    Ok(Json(AnalysisOkResponse { ok }))
}
