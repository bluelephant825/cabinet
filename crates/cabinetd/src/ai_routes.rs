use axum::extract::{Path as AxumPath, Query, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use cabinet_core::ai_manager::{
    AiManagerConfigFile, AiManagerOverview, AiProviderConfig, AiUsageRecord, AlertEvent,
    ArtifactScanRequest, ArtifactScanResult, BudgetPolicy, CatalogResponse, CredentialEntry,
    FallbackChain, GarakProbeRequest, GarakProbeResult, GatewayCompleteRequest,
    GatewayCompleteResponse, HardwareBenchmarkRecord, HardwareBenchmarkRequest, HardwareFitResponse,
    HardwareProfile, ModelRecommendationRequest, ModelRecommendationResponse,
    ProviderQuotaSnapshot, RecordUsageRequest, RegisterHardwareProfileRequest, SecurityPolicy,
    SecurityPostureSummary, SetCredentialRequest, TestProviderResponse, UpdateFallbacksRequest,
    UpdateSecurityPolicyRequest, UpsertApiProviderRequest, UpsertBudgetPolicyRequest,
    UsageSummaryResponse,
};
use cabinet_core::error::CoreError;

use crate::spa_compat::require_browser_auth;
use crate::{ApiError, AppState, is_truthy, require_auth};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiOkResponse {
    pub ok: bool,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToggleProviderRequest {
    pub enabled: bool,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct CatalogQueryParams {
    pub refresh: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct HardwareFitQueryParams {
    pub profile_id: Option<String>,
    pub context_length: Option<u64>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryQueryParams {
    pub range: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecordsQueryParams {
    pub provider_id: Option<String>,
    pub agent_slug: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct AlertsQueryParams {
    pub limit: Option<usize>,
}

// ===== Canonical OpenAPI `/v1/ai/*` handlers =====

#[utoipa::path(
    get,
    path = "/v1/ai/overview",
    responses((status = 200, body = AiManagerOverview))
)]
pub async fn ai_overview_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AiManagerOverview>, ApiError> {
    require_auth(&state, &headers)?;
    let overview = tokio::task::spawn_blocking(move || state.ai_manager.overview())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(overview))
}

#[utoipa::path(
    get,
    path = "/v1/ai/config",
    responses((status = 200, body = AiManagerConfigFile))
)]
pub async fn ai_config_get_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AiManagerConfigFile>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.read_config()))
}

#[utoipa::path(
    put,
    path = "/v1/ai/config",
    request_body = AiManagerConfigFile,
    responses((status = 200, body = AiManagerConfigFile))
)]
pub async fn ai_config_put_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<AiManagerConfigFile>,
) -> Result<Json<AiManagerConfigFile>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.write_config(&body)?))
}

#[utoipa::path(
    get,
    path = "/v1/ai/catalog",
    params(CatalogQueryParams),
    responses((status = 200, body = CatalogResponse))
)]
pub async fn ai_catalog_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CatalogQueryParams>,
) -> Result<Json<CatalogResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let refresh = is_truthy(q.refresh.as_deref());
    let catalog = tokio::task::spawn_blocking(move || state.ai_manager.get_catalog(refresh))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(catalog))
}

#[utoipa::path(
    post,
    path = "/v1/ai/catalog/refresh",
    responses((status = 200, body = CatalogResponse))
)]
pub async fn ai_catalog_refresh_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CatalogResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let catalog = tokio::task::spawn_blocking(move || state.ai_manager.get_catalog(true))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(catalog))
}

#[utoipa::path(
    post,
    path = "/v1/ai/providers",
    request_body = UpsertApiProviderRequest,
    responses((status = 200, body = AiProviderConfig))
)]
pub async fn ai_providers_upsert_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertApiProviderRequest>,
) -> Result<Json<AiProviderConfig>, ApiError> {
    require_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.upsert_api_provider(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

#[utoipa::path(
    put,
    path = "/v1/ai/providers/{id}/toggle",
    params(("id" = String, Path, description = "Provider id")),
    request_body = ToggleProviderRequest,
    responses((status = 200, body = AiManagerConfigFile))
)]
pub async fn ai_provider_toggle_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<ToggleProviderRequest>,
) -> Result<Json<AiManagerConfigFile>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.set_provider_enabled(&id, req.enabled)?))
}

#[utoipa::path(
    post,
    path = "/v1/ai/providers/{id}/test",
    params(("id" = String, Path, description = "Provider id")),
    responses((status = 200, body = TestProviderResponse))
)]
pub async fn ai_provider_test_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<TestProviderResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let res = tokio::task::spawn_blocking(move || state.ai_manager.test_provider(&id))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(res))
}

#[utoipa::path(
    get,
    path = "/v1/ai/hardware/profiles",
    responses((status = 200, body = [HardwareProfile]))
)]
pub async fn ai_hardware_profiles_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<HardwareProfile>>, ApiError> {
    require_auth(&state, &headers)?;
    let profiles = tokio::task::spawn_blocking(move || state.ai_manager.list_hardware_profiles())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(profiles))
}

#[utoipa::path(
    post,
    path = "/v1/ai/hardware/profiles",
    request_body = RegisterHardwareProfileRequest,
    responses((status = 200, body = HardwareProfile))
)]
pub async fn ai_hardware_profiles_create_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RegisterHardwareProfileRequest>,
) -> Result<Json<HardwareProfile>, ApiError> {
    require_auth(&state, &headers)?;
    let profile = tokio::task::spawn_blocking(move || state.ai_manager.register_hardware_profile(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(profile))
}

#[utoipa::path(
    delete,
    path = "/v1/ai/hardware/profiles/{id}",
    params(("id" = String, Path, description = "Hardware profile id")),
    responses((status = 200, body = AiOkResponse))
)]
pub async fn ai_hardware_profiles_delete_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AiOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let ok = state.ai_manager.delete_hardware_profile(&id)?;
    Ok(Json(AiOkResponse { ok }))
}

#[utoipa::path(
    get,
    path = "/v1/ai/hardware/fit",
    params(HardwareFitQueryParams),
    responses((status = 200, body = HardwareFitResponse))
)]
pub async fn ai_hardware_fit_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HardwareFitQueryParams>,
) -> Result<Json<HardwareFitResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let profile_id = q.profile_id.unwrap_or_else(|| "local".into());
    let ctx = q.context_length.unwrap_or(16384);
    let fit = tokio::task::spawn_blocking(move || state.ai_manager.get_hardware_fit(&profile_id, ctx))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(fit))
}

#[utoipa::path(
    post,
    path = "/v1/ai/hardware/benchmark",
    request_body = HardwareBenchmarkRequest,
    responses((status = 200, body = HardwareBenchmarkRecord))
)]
pub async fn ai_hardware_benchmark_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<HardwareBenchmarkRequest>,
) -> Result<Json<HardwareBenchmarkRecord>, ApiError> {
    require_auth(&state, &headers)?;
    let rec = tokio::task::spawn_blocking(move || state.ai_manager.run_benchmark(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(rec))
}

#[utoipa::path(
    get,
    path = "/v1/ai/security/posture",
    responses((status = 200, body = SecurityPostureSummary))
)]
pub async fn ai_security_posture_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<SecurityPostureSummary>, ApiError> {
    require_auth(&state, &headers)?;
    let posture = tokio::task::spawn_blocking(move || state.ai_manager.get_security_posture())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(posture))
}

#[utoipa::path(
    put,
    path = "/v1/ai/security/policy",
    request_body = UpdateSecurityPolicyRequest,
    responses((status = 200, body = SecurityPolicy))
)]
pub async fn ai_security_policy_put_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpdateSecurityPolicyRequest>,
) -> Result<Json<SecurityPolicy>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.update_security_policy(&req)?))
}

#[utoipa::path(
    post,
    path = "/v1/ai/security/scan-artifact",
    request_body = ArtifactScanRequest,
    responses((status = 200, body = ArtifactScanResult))
)]
pub async fn ai_security_scan_artifact_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ArtifactScanRequest>,
) -> Result<Json<ArtifactScanResult>, ApiError> {
    require_auth(&state, &headers)?;
    let res = tokio::task::spawn_blocking(move || state.ai_manager.scan_artifact(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(res))
}

#[utoipa::path(
    post,
    path = "/v1/ai/security/run-garak",
    request_body = GarakProbeRequest,
    responses((status = 200, body = GarakProbeResult))
)]
pub async fn ai_security_run_garak_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GarakProbeRequest>,
) -> Result<Json<GarakProbeResult>, ApiError> {
    require_auth(&state, &headers)?;
    let res = tokio::task::spawn_blocking(move || state.ai_manager.run_garak(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(Json(res))
}

#[utoipa::path(
    get,
    path = "/v1/ai/credentials",
    responses((status = 200, body = [CredentialEntry]))
)]
pub async fn ai_credentials_list_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<CredentialEntry>>, ApiError> {
    require_auth(&state, &headers)?;
    let list = tokio::task::spawn_blocking(move || state.ai_manager.list_credentials())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(Json(list))
}

#[utoipa::path(
    put,
    path = "/v1/ai/credentials",
    request_body = SetCredentialRequest,
    responses((status = 200, body = CredentialEntry))
)]
pub async fn ai_credentials_set_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SetCredentialRequest>,
) -> Result<Json<CredentialEntry>, ApiError> {
    require_auth(&state, &headers)?;
    let entry = tokio::task::spawn_blocking(move || state.ai_manager.set_credential(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(entry))
}

#[utoipa::path(
    delete,
    path = "/v1/ai/credentials/{key}",
    params(("key" = String, Path, description = "Credential env var key")),
    responses((status = 200, body = AiOkResponse))
)]
pub async fn ai_credentials_delete_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(key): AxumPath<String>,
) -> Result<Json<AiOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    tokio::task::spawn_blocking(move || state.ai_manager.delete_credential(&key))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(AiOkResponse { ok: true }))
}

#[utoipa::path(
    get,
    path = "/v1/ai/usage/summary",
    params(UsageSummaryQueryParams),
    responses((status = 200, body = UsageSummaryResponse))
)]
pub async fn ai_usage_summary_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<UsageSummaryQueryParams>,
) -> Result<Json<UsageSummaryResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let range = q.range.unwrap_or_else(|| "month".into());
    Ok(Json(state.ai_manager.usage_summary(&range)?))
}

#[utoipa::path(
    get,
    path = "/v1/ai/usage/records",
    params(UsageRecordsQueryParams),
    responses((status = 200, body = [AiUsageRecord]))
)]
pub async fn ai_usage_records_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<UsageRecordsQueryParams>,
) -> Result<Json<Vec<AiUsageRecord>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_usage_records(
        q.provider_id.as_deref(),
        q.agent_slug.as_deref(),
        q.limit.unwrap_or(50),
    )?))
}

#[utoipa::path(
    post,
    path = "/v1/ai/usage/records",
    request_body = RecordUsageRequest,
    responses((status = 200, body = AiUsageRecord))
)]
pub async fn ai_usage_record_create_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RecordUsageRequest>,
) -> Result<Json<AiUsageRecord>, ApiError> {
    require_auth(&state, &headers)?;
    let rec = tokio::task::spawn_blocking(move || state.ai_manager.record_usage(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(rec))
}

#[utoipa::path(
    get,
    path = "/v1/ai/quotas",
    responses((status = 200, body = [ProviderQuotaSnapshot]))
)]
pub async fn ai_quotas_list_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ProviderQuotaSnapshot>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_quotas()?))
}

#[utoipa::path(
    post,
    path = "/v1/ai/quotas/sync",
    responses((status = 200, body = [ProviderQuotaSnapshot]))
)]
pub async fn ai_quotas_sync_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ProviderQuotaSnapshot>>, ApiError> {
    require_auth(&state, &headers)?;
    let list = tokio::task::spawn_blocking(move || state.ai_manager.sync_quotas())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(list))
}

#[utoipa::path(
    get,
    path = "/v1/ai/budgets",
    responses((status = 200, body = [BudgetPolicy]))
)]
pub async fn ai_budgets_list_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<BudgetPolicy>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_budgets()?))
}

#[utoipa::path(
    post,
    path = "/v1/ai/budgets",
    request_body = UpsertBudgetPolicyRequest,
    responses((status = 200, body = BudgetPolicy))
)]
pub async fn ai_budgets_upsert_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertBudgetPolicyRequest>,
) -> Result<Json<BudgetPolicy>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.upsert_budget(&req)?))
}

#[utoipa::path(
    delete,
    path = "/v1/ai/budgets/{id}",
    params(("id" = String, Path, description = "Budget policy id")),
    responses((status = 200, body = AiOkResponse))
)]
pub async fn ai_budgets_delete_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AiOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let ok = state.ai_manager.delete_budget(&id)?;
    Ok(Json(AiOkResponse { ok }))
}

#[utoipa::path(
    get,
    path = "/v1/ai/alerts",
    params(AlertsQueryParams),
    responses((status = 200, body = [AlertEvent]))
)]
pub async fn ai_alerts_list_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AlertsQueryParams>,
) -> Result<Json<Vec<AlertEvent>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_alerts(q.limit.unwrap_or(50))?))
}

#[utoipa::path(
    post,
    path = "/v1/ai/alerts/{id}/ack",
    params(("id" = String, Path, description = "Alert id")),
    responses((status = 200, body = AiOkResponse))
)]
pub async fn ai_alerts_ack_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AiOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let ok = state.ai_manager.acknowledge_alert(&id)?;
    Ok(Json(AiOkResponse { ok }))
}

#[utoipa::path(
    post,
    path = "/v1/ai/gateway/complete",
    request_body = GatewayCompleteRequest,
    responses((status = 200, body = GatewayCompleteResponse))
)]
pub async fn ai_gateway_complete_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<GatewayCompleteRequest>,
) -> Result<Json<GatewayCompleteResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let res = tokio::task::spawn_blocking(move || state.ai_manager.gateway_complete(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(res))
}

#[utoipa::path(
    get,
    path = "/v1/ai/routing/fallbacks",
    responses((status = 200, body = [FallbackChain]))
)]
pub async fn ai_fallbacks_get_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<FallbackChain>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.get_fallbacks()))
}

#[utoipa::path(
    put,
    path = "/v1/ai/routing/fallbacks",
    request_body = UpdateFallbacksRequest,
    responses((status = 200, body = [FallbackChain]))
)]
pub async fn ai_fallbacks_put_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpdateFallbacksRequest>,
) -> Result<Json<Vec<FallbackChain>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.update_fallbacks(&req)?))
}

#[utoipa::path(
    post,
    path = "/v1/ai/recommend",
    request_body = ModelRecommendationRequest,
    responses((status = 200, body = ModelRecommendationResponse))
)]
pub async fn ai_recommend_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ModelRecommendationRequest>,
) -> Result<Json<ModelRecommendationResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let res = tokio::task::spawn_blocking(move || state.ai_manager.recommend(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(res))
}

pub fn v1_router() -> Router<AppState> {
    Router::new()
        .route("/v1/ai/overview", get(ai_overview_v1))
        .route("/v1/ai/config", get(ai_config_get_v1).put(ai_config_put_v1))
        .route("/v1/ai/catalog", get(ai_catalog_v1))
        .route("/v1/ai/catalog/refresh", post(ai_catalog_refresh_v1))
        .route("/v1/ai/providers", post(ai_providers_upsert_v1))
        .route("/v1/ai/providers/{id}/toggle", put(ai_provider_toggle_v1))
        .route("/v1/ai/providers/{id}/test", post(ai_provider_test_v1))
        .route(
            "/v1/ai/hardware/profiles",
            get(ai_hardware_profiles_v1).post(ai_hardware_profiles_create_v1),
        )
        .route(
            "/v1/ai/hardware/profiles/{id}",
            delete(ai_hardware_profiles_delete_v1),
        )
        .route("/v1/ai/hardware/fit", get(ai_hardware_fit_v1))
        .route("/v1/ai/hardware/benchmark", post(ai_hardware_benchmark_v1))
        .route("/v1/ai/security/posture", get(ai_security_posture_v1))
        .route("/v1/ai/security/policy", put(ai_security_policy_put_v1))
        .route("/v1/ai/security/scan-artifact", post(ai_security_scan_artifact_v1))
        .route("/v1/ai/security/run-garak", post(ai_security_run_garak_v1))
        .route(
            "/v1/ai/credentials",
            get(ai_credentials_list_v1).put(ai_credentials_set_v1),
        )
        .route("/v1/ai/credentials/{key}", delete(ai_credentials_delete_v1))
        .route("/v1/ai/usage/summary", get(ai_usage_summary_v1))
        .route(
            "/v1/ai/usage/records",
            get(ai_usage_records_v1).post(ai_usage_record_create_v1),
        )
        .route("/v1/ai/quotas", get(ai_quotas_list_v1))
        .route("/v1/ai/quotas/sync", post(ai_quotas_sync_v1))
        .route(
            "/v1/ai/budgets",
            get(ai_budgets_list_v1).post(ai_budgets_upsert_v1),
        )
        .route("/v1/ai/budgets/{id}", delete(ai_budgets_delete_v1))
        .route("/v1/ai/alerts", get(ai_alerts_list_v1))
        .route("/v1/ai/alerts/{id}/ack", post(ai_alerts_ack_v1))
        .route("/v1/ai/gateway/complete", post(ai_gateway_complete_v1))
        .route(
            "/v1/ai/routing/fallbacks",
            get(ai_fallbacks_get_v1).put(ai_fallbacks_put_v1),
        )
        .route("/v1/ai/recommend", post(ai_recommend_v1))
}

// ===== Browser-facing `/api/ai/manager/*` SPA compatibility router =====

pub fn spa_router() -> Router<AppState> {
    Router::new()
        .route("/api/ai/manager/overview", get(spa_overview))
        .route("/api/ai/manager/config", get(spa_config_get).put(spa_config_put))
        .route("/api/ai/manager/catalog", get(spa_catalog))
        .route("/api/ai/manager/catalog/refresh", post(spa_catalog_refresh))
        .route("/api/ai/manager/providers", post(spa_providers_upsert))
        .route("/api/ai/manager/providers/{id}/toggle", put(spa_provider_toggle))
        .route("/api/ai/manager/providers/{id}/test", post(spa_provider_test))
        .route(
            "/api/ai/manager/hardware/profiles",
            get(spa_hw_profiles_list).post(spa_hw_profiles_create),
        )
        .route("/api/ai/manager/hardware/profiles/{id}", delete(spa_hw_profiles_delete))
        .route("/api/ai/manager/hardware/fit", get(spa_hw_fit))
        .route("/api/ai/manager/hardware/benchmark", post(spa_hw_benchmark))
        .route("/api/ai/manager/security/posture", get(spa_security_posture))
        .route("/api/ai/manager/security/policy", put(spa_security_policy_put))
        .route("/api/ai/manager/security/scan-artifact", post(spa_security_scan))
        .route("/api/ai/manager/security/run-garak", post(spa_security_garak))
        .route(
            "/api/ai/manager/credentials",
            get(spa_creds_list).put(spa_creds_set),
        )
        .route("/api/ai/manager/credentials/{key}", delete(spa_creds_delete))
        .route("/api/ai/manager/usage/summary", get(spa_usage_summary))
        .route(
            "/api/ai/manager/usage/records",
            get(spa_usage_records_list).post(spa_usage_records_create),
        )
        .route("/api/ai/manager/quotas", get(spa_quotas_list))
        .route("/api/ai/manager/quotas/sync", post(spa_quotas_sync))
        .route(
            "/api/ai/manager/budgets",
            get(spa_budgets_list).post(spa_budgets_upsert),
        )
        .route("/api/ai/manager/budgets/{id}", delete(spa_budgets_delete))
        .route("/api/ai/manager/alerts", get(spa_alerts_list))
        .route("/api/ai/manager/alerts/{id}/ack", post(spa_alerts_ack))
        .route("/api/ai/manager/gateway/complete", post(spa_gateway_complete))
        .route(
            "/api/ai/manager/routing/fallbacks",
            get(spa_fallbacks_get).put(spa_fallbacks_put),
        )
        .route("/api/ai/manager/recommend", post(spa_recommend))
}

async fn spa_overview(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<AiManagerOverview>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.overview())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_config_get(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<AiManagerConfigFile>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.read_config()))
}

async fn spa_config_put(State(state): State<AppState>, headers: HeaderMap, Json(body): Json<AiManagerConfigFile>) -> Result<Json<AiManagerConfigFile>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.write_config(&body)?))
}

async fn spa_catalog(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<CatalogQueryParams>) -> Result<Json<CatalogResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let refresh = is_truthy(q.refresh.as_deref());
    let out = tokio::task::spawn_blocking(move || state.ai_manager.get_catalog(refresh))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_catalog_refresh(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<CatalogResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.get_catalog(true))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_providers_upsert(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<UpsertApiProviderRequest>) -> Result<Json<AiProviderConfig>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.upsert_api_provider(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_provider_toggle(State(state): State<AppState>, headers: HeaderMap, AxumPath(id): AxumPath<String>, Json(req): Json<ToggleProviderRequest>) -> Result<Json<AiManagerConfigFile>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.set_provider_enabled(&id, req.enabled)?))
}

async fn spa_provider_test(State(state): State<AppState>, headers: HeaderMap, AxumPath(id): AxumPath<String>) -> Result<Json<TestProviderResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.test_provider(&id))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_hw_profiles_list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<HardwareProfile>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.list_hardware_profiles())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_hw_profiles_create(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<RegisterHardwareProfileRequest>) -> Result<Json<HardwareProfile>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.register_hardware_profile(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_hw_profiles_delete(State(state): State<AppState>, headers: HeaderMap, AxumPath(id): AxumPath<String>) -> Result<Json<AiOkResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(AiOkResponse { ok: state.ai_manager.delete_hardware_profile(&id)? }))
}

async fn spa_hw_fit(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<HardwareFitQueryParams>) -> Result<Json<HardwareFitResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let pid = q.profile_id.unwrap_or_else(|| "local".into());
    let ctx = q.context_length.unwrap_or(16384);
    let out = tokio::task::spawn_blocking(move || state.ai_manager.get_hardware_fit(&pid, ctx))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_hw_benchmark(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<HardwareBenchmarkRequest>) -> Result<Json<HardwareBenchmarkRecord>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.run_benchmark(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_security_posture(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<SecurityPostureSummary>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.get_security_posture())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_security_policy_put(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<UpdateSecurityPolicyRequest>) -> Result<Json<SecurityPolicy>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.update_security_policy(&req)?))
}

async fn spa_security_scan(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<ArtifactScanRequest>) -> Result<Json<ArtifactScanResult>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.scan_artifact(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_security_garak(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<GarakProbeRequest>) -> Result<Json<GarakProbeResult>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.run_garak(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(Json(out))
}

async fn spa_creds_list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<CredentialEntry>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.list_credentials())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))?;
    Ok(Json(out))
}

async fn spa_creds_set(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<SetCredentialRequest>) -> Result<Json<CredentialEntry>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.set_credential(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_creds_delete(State(state): State<AppState>, headers: HeaderMap, AxumPath(key): AxumPath<String>) -> Result<Json<AiOkResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    tokio::task::spawn_blocking(move || state.ai_manager.delete_credential(&key))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(AiOkResponse { ok: true }))
}

async fn spa_usage_summary(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<UsageSummaryQueryParams>) -> Result<Json<UsageSummaryResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.usage_summary(q.range.as_deref().unwrap_or("month"))?))
}

async fn spa_usage_records_list(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<UsageRecordsQueryParams>) -> Result<Json<Vec<AiUsageRecord>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_usage_records(q.provider_id.as_deref(), q.agent_slug.as_deref(), q.limit.unwrap_or(50))?))
}

async fn spa_usage_records_create(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<RecordUsageRequest>) -> Result<Json<AiUsageRecord>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.record_usage(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_quotas_list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<ProviderQuotaSnapshot>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_quotas()?))
}

async fn spa_quotas_sync(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<ProviderQuotaSnapshot>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.sync_quotas())
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_budgets_list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<BudgetPolicy>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_budgets()?))
}

async fn spa_budgets_upsert(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<UpsertBudgetPolicyRequest>) -> Result<Json<BudgetPolicy>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.upsert_budget(&req)?))
}

async fn spa_budgets_delete(State(state): State<AppState>, headers: HeaderMap, AxumPath(id): AxumPath<String>) -> Result<Json<AiOkResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(AiOkResponse { ok: state.ai_manager.delete_budget(&id)? }))
}

async fn spa_alerts_list(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<AlertsQueryParams>) -> Result<Json<Vec<AlertEvent>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.list_alerts(q.limit.unwrap_or(50))?))
}

async fn spa_alerts_ack(State(state): State<AppState>, headers: HeaderMap, AxumPath(id): AxumPath<String>) -> Result<Json<AiOkResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(AiOkResponse { ok: state.ai_manager.acknowledge_alert(&id)? }))
}

async fn spa_gateway_complete(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<GatewayCompleteRequest>) -> Result<Json<GatewayCompleteResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.gateway_complete(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}

async fn spa_fallbacks_get(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<FallbackChain>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.get_fallbacks()))
}

async fn spa_fallbacks_put(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<UpdateFallbacksRequest>) -> Result<Json<Vec<FallbackChain>>, ApiError> {
    require_browser_auth(&state, &headers)?;
    Ok(Json(state.ai_manager.update_fallbacks(&req)?))
}

async fn spa_recommend(State(state): State<AppState>, headers: HeaderMap, Json(req): Json<ModelRecommendationRequest>) -> Result<Json<ModelRecommendationResponse>, ApiError> {
    require_browser_auth(&state, &headers)?;
    let out = tokio::task::spawn_blocking(move || state.ai_manager.recommend(&req))
        .await
        .map_err(|e| CoreError::Internal(e.to_string()))??;
    Ok(Json(out))
}
