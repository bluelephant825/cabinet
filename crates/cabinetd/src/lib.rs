mod ai_routes;
mod analysis_routes;
mod asset_streaming;
pub mod automation_service;
pub mod cdp_bridge;
mod library_routes;
mod search_service;
mod spa_compat;

use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::stream::{self, Stream};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast::error::RecvError;
use tower_http::trace::TraceLayer;
use utoipa::{IntoParams, OpenApi, ToSchema};

use cabinet_analysis::{
    AnalysisArtifact, AnalysisCell, AnalysisConclusion, AnalysisInput, AnalysisOrchestrator,
    AnalysisSessionSummary, AnalysisStatusResponse, AnalysisStep, AnalysisTable,
    AnalysisVisualization, EmbeddingBudgetConfig, EmbeddingIndexSpec, EmbeddingJobStatus,
    EmbeddingProviderInfo, EmbeddingProviderKind, EmbeddingProviderSelection,
    EmbeddingStatusResponse, EmbeddingSyncRequest, EntityTypeOverrideEntry, EvidenceRef,
    ExecuteToolRequest, ExecuteToolResponse, ExportNotebookRequest, ExportNotebookResponse,
    ExportReportRequest, ExportReportResponse, GraphBudgetConfig, GraphContradictionCascadeRequest,
    GraphEdge, GraphEvidence, GraphIndexMeta, GraphKCoreRequest, GraphLayer, GraphNode,
    GraphPersonalizedPageRankRequest, GraphScopeFilter, GraphSemanticBridgesRequest,
    GraphSemanticClustersRequest, GraphSnapshotDiff, GraphSnapshotEntry, GraphSyncReport,
    GraphSyncRequest, NotebookDriftCheckRequest, NotebookDriftReport, NotebookInputDriftStatus,
    NotebookInputProvenance, NotebookProvenanceMetadata, PlannedStep, RecoveredGraphSnapshot,
    ResearchChatRequest, ResearchChatResponse, RunInvestigationRequest, SaveChartToPageRequest,
    SaveChartToPageResponse, SnapshotRetentionPolicy, StructuralObservation, ToolDescriptor,
    UpdateVisualizationRequest, WikiGraph, WikiGraphStats, XlsxSheetInfo, XlsxWorkbookInfo,
};
use cabinet_core::agents::{
    AgentOkResponse, AppendTurnRequest, ConversationDetail, ConversationSummary, ConversationTurn,
    CreateConversationRequest, PersonaDetail, PersonaSummary, UpdateConversationRequest,
    WritePersonaRequest, append_conversation_turn, create_conversation, delete_conversation,
    delete_persona, get_conversation, list_conversations, list_personas, read_persona,
    update_conversation_meta, write_persona_atomic,
};
use cabinet_core::ai_manager::{
    AiManager, AiManagerConfigFile, AiManagerOverview, AiProviderConfig, AiUsageRecord, AlertEvent,
    ArtifactScanRequest, ArtifactScanResult, BillingTier, BudgetPolicy, CanonicalModel,
    CatalogResponse, CredentialEntry, ExecutionKind, FallbackChain, FitStatus, GarakProbeRequest,
    GarakProbeResult, GatewayCompleteRequest, GatewayCompleteResponse, HardwareBenchmarkRecord,
    HardwareBenchmarkRequest, HardwareFitResponse, HardwareProfile, LocalExposureFinding,
    LocalRuntimeStatus, ModelCapabilities, ModelDeployment, ModelFitAssessment, ModelPricing,
    ModelRecommendation, ModelRecommendationRequest, ModelRecommendationResponse,
    PrivacyRoutingMode, ProviderQuotaSnapshot, QuotaScope, QuotaVerificationState,
    RecordUsageRequest, RegisterHardwareProfileRequest, SecretStoreStatus, SecurityPolicy,
    SecurityPostureSummary, SelectionPreset, SetCredentialRequest, TaskProfile,
    TestProviderResponse, UpdateFallbacksRequest, UpdateSecurityPolicyRequest,
    UpsertApiProviderRequest, UpsertBudgetPolicyRequest, UsageGroupRow, UsageSummaryResponse,
};
use cabinet_core::assets::{
    AssetDeleteResponse, AssetWriteResponse, delete_asset, mime_type_for_path, write_asset_atomic,
};
use cabinet_core::auth::{
    AuthStatusResponse, AuthVerifyRequest, AuthVerifyResponse, KbAuthGate,
};
use cabinet_core::automation::{
    AgentApprovalRequest, AgentApprovalStatus, AgentHumanInputRequest, AgentHumanInputResponse,
    AgentResumeRequest, AgentResumeResponse, AgentRunState, AgentRunSummary, AgentRunsResponse,
    AgentTabControlInfo, AgentTakeoverRequest, AgentTakeoverResponse, BrowserAutomationCallRequest,
    BrowserAutomationReleaseRequest, BrowserAutomationSettings, BrowserAutomationStatus,
    BrowserAutomationToolsResponse, BrowserRunContextRequest, BrowserToolAnnotations,
    BrowserToolDescriptor, BrowserToolResult, CreateAgentApprovalRequest,
    DecideAgentApprovalRequest, UpdateBrowserAutomationSettingsRequest,
    UpdateBrowserAutomationSettingsResponse,
};
use cabinet_core::browser::{
    AutomationRunInfo, AutomationRunRegistry, BrowserOkResponse, BrowserTab, BrowserTabResponse,
    BrowserTabsResponse, ChromiumHostManager, ChromiumHostStatus, CreateAutomationRunRequest,
    ExtractedTabContent, LaunchChromiumRequest, NavigateTabRequest, OpenTabRequest,
    RegisterOwnedTargetRequest, TabNavigationEntry, TabNavigationHistory, TargetPolicyCheckResponse,
    ValidateTabUrlRequest, ValidateTabUrlResponse, is_loopback_origin, validate_tab_url,
};
use cabinet_core::config::CoreConfig;
use cabinet_core::db::{CabinetDb, DbStatus};
use cabinet_core::documents::{
    DocumentSidecarStatus, OcrRequest, OcrResponse, XlsxSidecarRequest, XlsxSidecarResponse,
    detect_document_sidecars, run_ocr, run_xlsx_sidecar,
};
use cabinet_core::error::{ApiErrorBody, CoreError};
use cabinet_core::events::{CoreEvent, EventBus};
use cabinet_core::extensions::{
    BrowserExtensionRecord, BrowserExtensionResponse, BrowserExtensionsResponse, ExtensionManager,
    InstallExtensionRequest, LoadUnpackedExtensionRequest,
};
use cabinet_core::files::{
    DeletePageResponse, DirectoryEntry, DirectoryListing, MovePageRequest, MovePageResponse,
    PageDocument, WritePageRequest, WritePageResponse, delete_page, list_directory, move_page,
    read_page, write_page_atomic_checked,
};
use cabinet_core::git::{
    GitCommitEntry, GitCommitRequest, GitCommitResponse, GitDiffResponse, GitStatusEntry,
    GitStatusResponse, git_commit, git_diff, git_log, git_status,
};
use cabinet_core::markdown::FrontmatterData;
use cabinet_core::pty::{
    PtyInputRequest, PtyManager, PtyOkResponse, PtyOutputResponse, PtyResizeRequest,
    PtySessionInfo, PtyStreamEvent, SpawnPtyRequest,
};
use cabinet_core::rooms::{
    CreateRoomRequest, DeleteRoomResponse, HomeConfig, RoomMeta, RoomsListResponse,
    UpdateRoomRequest, create_room, delete_room, list_rooms, update_room_meta,
};
use cabinet_core::rss::RssManager;
use cabinet_core::runner::{
    AgentRunInfo, AgentRunner, ErrorClassification, ProviderInfo, StartAgentRunRequest,
    detect_providers,
};
use cabinet_core::scheduler::{
    JobScheduler, ScheduledJobInfo, SchedulerOkResponse, UpsertScheduledJobRequest,
};
use cabinet_core::search::{
    AgentHit, PageHit, ReindexStats, SearchEngine, SearchMatch, SearchResponse, SearchScope,
    TaskHit,
};
use cabinet_core::ssrf::{SsrfCheckResult, validate_public_http_url};
use cabinet_core::tree::{TreeCache, TreeFrontmatter, TreeGoogleFrontmatter, TreeNode};
use cabinet_core::watcher::{FileWatcherHandle, WatcherStatus};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<CoreConfig>,
    pub ai_manager: AiManager,
    pub analysis: AnalysisOrchestrator,
    pub auth: KbAuthGate,
    pub browser_automation: automation_service::BrowserAutomationService,
    pub browser_extensions: ExtensionManager,
    pub browser_runs: AutomationRunRegistry,
    pub workspace_write_lock: Arc<std::sync::Mutex<()>>,
    pub sessions_write_lock: Arc<std::sync::Mutex<()>>,
    pub chromium: ChromiumHostManager,
    pub db: CabinetDb,
    pub search: SearchEngine,
    pub tree: TreeCache,
    pub pty: PtyManager,
    pub runner: AgentRunner,
    pub scheduler: JobScheduler,
    pub rss: RssManager,
    pub events: EventBus,
    pub watcher: Arc<FileWatcherHandle>,
    pub started_at: Instant,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfoResponse {
    pub version: String,
    pub os: String,
    pub arch: String,
    pub pid: u32,
    pub uptime_seconds: u64,
    pub watcher_backend: String,
    pub static_spa_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    pub index_ready: bool,
    pub indexed_pages: usize,
    pub db_schema_version: i64,
    pub pty_sessions: usize,
    pub scheduled_jobs: usize,
    pub event_subscribers: usize,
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
pub struct TreeQuery {
    /// Set to `1` or `true` to include dotfiles and ignored folders.
    #[serde(alias = "showHidden")]
    pub show_hidden: Option<String>,
    /// Set to `1` or `true` to bypass the in-process cache and rescan disk.
    pub fresh: Option<String>,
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
pub struct PagePathQuery {
    /// Virtual page path (with or without `.md`).
    pub path: String,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct EventsQuery {
    /// Optional channel filter (`files`, `search`, `tree`, `pty`, or `*` for all).
    pub channel: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct PtyOutputQuery {
    /// Byte offset to read from (default 0).
    pub offset: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyWsAuthQuery {
    pub token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonPtyWsQuery {
    pub id: String,
    pub token: Option<String>,
    pub cwd: Option<String>,
    pub reconnect: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SsrfCheckRequest {
    pub url: String,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct GitLogQuery {
    /// Optional virtual file/folder path relative to CABINET_DATA_DIR.
    pub path: Option<String>,
    /// Maximum commits to return (default 50, max 200).
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffQuery {
    /// Hex commit hash (4–64 hex chars).
    pub hash: String,
    /// Optional virtual path filter.
    pub path: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct DeleteRoomQuery {
    /// Top-level room slug relative to CABINET_DATA_DIR.
    pub path: String,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct AgentListQuery {
    /// Top-level room/cabinet slug for fail-closed scoping.
    pub cabinet: Option<String>,
    /// Set to `1` or `true` to opt into listing across all rooms.
    #[serde(alias = "includeOtherRooms")]
    pub include_other_rooms: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct ConversationListQuery {
    /// Top-level room/cabinet slug for fail-closed scoping.
    pub cabinet: Option<String>,
    /// Set to `1` or `true` to opt into listing across all rooms.
    #[serde(alias = "includeOtherRooms")]
    pub include_other_rooms: Option<String>,
    /// Maximum conversations to return (default 50, max 500).
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[serde(rename_all = "camelCase")]
pub struct CabinetHintQuery {
    /// Optional top-level room/cabinet slug hint.
    pub cabinet: Option<String>,
}

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Cabinet Application Core API",
        version = "1.0.0",
        description = "OpenAPI-first native Rust core API (`cabinetd`) for Cabinet file management, sidebar tree, persistent SQLite FTS5 search, `.cabinet.db` migrations, native PTY sessions, native OS file watching, SSE event bus, and security guards."
    ),
    paths(
        health,
        system_info_v1,
        db_status_v1,
        search_v1,
        reindex_v1,
        tree_v1,
        list_files_v1,
        read_page_v1,
        write_page_v1,
        delete_page_v1,
        move_page_v1,
        ssrf_check_v1,
        list_pty_sessions_v1,
        spawn_pty_session_v1,
        pty_input_v1,
        pty_resize_v1,
        pty_output_v1,
        kill_pty_session_v1,
        list_scheduled_jobs_v1,
        upsert_scheduled_job_v1,
        delete_scheduled_job_v1,
        trigger_scheduled_job_v1,
        read_asset_v1,
        write_asset_v1,
        delete_asset_v1,
        git_status_v1,
        git_log_v1,
        git_diff_v1,
        git_commit_v1,
        auth_status_v1,
        auth_verify_v1,
        browser_validate_url_v1,
        list_browser_runs_v1,
        create_browser_run_v1,
        register_browser_run_target_v1,
        check_browser_run_target_v1,
        release_browser_run_v1,
        list_rooms_v1,
        create_room_v1,
        update_room_v1,
        delete_room_v1,
        list_agent_personas_v1,
        read_agent_persona_v1,
        write_agent_persona_v1,
        delete_agent_persona_v1,
        list_agent_conversations_v1,
        create_agent_conversation_v1,
        get_agent_conversation_v1,
        update_agent_conversation_v1,
        delete_agent_conversation_v1,
        append_agent_conversation_turn_v1,
        list_agent_providers_v1,
        list_agent_runs_v1,
        start_agent_run_v1,
        get_agent_run_v1,
        cancel_agent_run_v1,
        documents_status_v1,
        documents_ocr_v1,
        documents_xlsx_v1,
        browser_host_status_v1,
        browser_host_launch_v1,
        list_browser_tabs_v1,
        open_browser_tab_v1,
        activate_browser_tab_v1,
        close_browser_tab_v1,
        navigate_browser_tab_v1,
        extract_browser_tab_v1,
        list_browser_extensions_v1,
        install_browser_extension_v1,
        load_unpacked_browser_extension_v1,
        uninstall_browser_extension_v1,
        enable_browser_extension_v1,
        disable_browser_extension_v1,
        reload_browser_extension_v1,
        pin_browser_extension_v1,
        unpin_browser_extension_v1,
        browser_automation_status_v1,
        browser_automation_settings_v1,
        browser_automation_tools_v1,
        browser_automation_context_v1,
        browser_automation_call_v1,
        browser_automation_release_v1,
        browser_automation_runs_v1,
        browser_automation_takeover_v1,
        browser_automation_stop_v1,
        browser_automation_resume_v1,
        browser_automation_human_input_v1,
        browser_automation_create_approval_v1,
        browser_automation_decide_approval_v1,
        ai_routes::ai_overview_v1,
        ai_routes::ai_config_get_v1,
        ai_routes::ai_config_put_v1,
        ai_routes::ai_catalog_v1,
        ai_routes::ai_catalog_refresh_v1,
        ai_routes::ai_providers_upsert_v1,
        ai_routes::ai_provider_toggle_v1,
        ai_routes::ai_provider_test_v1,
        ai_routes::ai_hardware_profiles_v1,
        ai_routes::ai_hardware_profiles_create_v1,
        ai_routes::ai_hardware_profiles_delete_v1,
        ai_routes::ai_hardware_fit_v1,
        ai_routes::ai_hardware_benchmark_v1,
        ai_routes::ai_security_posture_v1,
        ai_routes::ai_security_policy_put_v1,
        ai_routes::ai_security_scan_artifact_v1,
        ai_routes::ai_security_run_garak_v1,
        ai_routes::ai_credentials_list_v1,
        ai_routes::ai_credentials_set_v1,
        ai_routes::ai_credentials_delete_v1,
        ai_routes::ai_usage_summary_v1,
        ai_routes::ai_usage_records_v1,
        ai_routes::ai_usage_record_create_v1,
        ai_routes::ai_quotas_list_v1,
        ai_routes::ai_quotas_sync_v1,
        ai_routes::ai_budgets_list_v1,
        ai_routes::ai_budgets_upsert_v1,
        ai_routes::ai_budgets_delete_v1,
        ai_routes::ai_alerts_list_v1,
        ai_routes::ai_alerts_ack_v1,
        ai_routes::ai_gateway_complete_v1,
        ai_routes::ai_fallbacks_get_v1,
        ai_routes::ai_fallbacks_put_v1,
        ai_routes::ai_recommend_v1,
        analysis_routes::analysis_status_v1,
        analysis_routes::analysis_tools_v1,
        analysis_routes::analysis_graph_sync_v1,
        analysis_routes::analysis_graph_snapshots_list_v1,
        analysis_routes::analysis_graph_snapshots_diff_v1,
        analysis_routes::analysis_graph_snapshot_recover_v1,
        analysis_routes::analysis_execute_v1,
        analysis_routes::analysis_cancel_run_v1,
        analysis_routes::analysis_run_investigation_v1,
        analysis_routes::analysis_chat_v1,
        analysis_routes::analysis_list_sessions_v1,
        analysis_routes::analysis_get_session_v1,
        analysis_routes::analysis_delete_session_v1,
        analysis_routes::analysis_export_report_v1,
        analysis_routes::analysis_export_ipynb_v1,
        analysis_routes::analysis_check_notebook_drift_v1,
        analysis_routes::analysis_xlsx_sheets_v1,
        analysis_routes::analysis_save_chart_v1,
        analysis_routes::analysis_update_visualization_v1,
        analysis_routes::analysis_embeddings_status_v1,
        analysis_routes::analysis_embeddings_sync_v1,
        analysis_routes::analysis_embeddings_job_v1,
        analysis_routes::analysis_embeddings_job_cancel_v1,
    ),
    components(schemas(
        ApiErrorBody,
        HealthResponse,
        SystemInfoResponse,
        DbStatus,
        WatcherStatus,
        CoreEvent,
        SearchScope,
        SearchMatch,
        PageHit,
        AgentHit,
        TaskHit,
        SearchResponse,
        ReindexStats,
        FrontmatterData,
        TreeGoogleFrontmatter,
        TreeFrontmatter,
        TreeNode,
        DirectoryEntry,
        DirectoryListing,
        PageDocument,
        WritePageRequest,
        WritePageResponse,
        DeletePageResponse,
        MovePageRequest,
        MovePageResponse,
        SsrfCheckRequest,
        SsrfCheckResult,
        SpawnPtyRequest,
        PtySessionInfo,
        PtyInputRequest,
        PtyResizeRequest,
        PtyOutputResponse,
        PtyOkResponse,
        UpsertScheduledJobRequest,
        ScheduledJobInfo,
        SchedulerOkResponse,
        AssetWriteResponse,
        AssetDeleteResponse,
        GitStatusEntry,
        GitStatusResponse,
        GitCommitEntry,
        GitDiffResponse,
        GitCommitRequest,
        GitCommitResponse,
        AuthStatusResponse,
        AuthVerifyRequest,
        AuthVerifyResponse,
        ValidateTabUrlRequest,
        ValidateTabUrlResponse,
        CreateAutomationRunRequest,
        AutomationRunInfo,
        RegisterOwnedTargetRequest,
        TargetPolicyCheckResponse,
        RoomMeta,
        HomeConfig,
        RoomsListResponse,
        CreateRoomRequest,
        UpdateRoomRequest,
        DeleteRoomResponse,
        PersonaSummary,
        PersonaDetail,
        WritePersonaRequest,
        ConversationSummary,
        ConversationTurn,
        ConversationDetail,
        CreateConversationRequest,
        AppendTurnRequest,
        UpdateConversationRequest,
        AgentOkResponse,
        ProviderInfo,
        ErrorClassification,
        StartAgentRunRequest,
        AgentRunInfo,
        DocumentSidecarStatus,
        OcrRequest,
        OcrResponse,
        XlsxSidecarRequest,
        XlsxSidecarResponse,
        ChromiumHostStatus,
        LaunchChromiumRequest,
        BrowserTab,
        BrowserTabsResponse,
        BrowserTabResponse,
        OpenTabRequest,
        NavigateTabRequest,
        BrowserOkResponse,
        BrowserExtensionRecord,
        BrowserExtensionsResponse,
        BrowserExtensionResponse,
        InstallExtensionRequest,
        LoadUnpackedExtensionRequest,
        BrowserAutomationSettings,
        UpdateBrowserAutomationSettingsRequest,
        BrowserAutomationStatus,
        UpdateBrowserAutomationSettingsResponse,
        BrowserToolAnnotations,
        BrowserToolDescriptor,
        BrowserAutomationToolsResponse,
        BrowserRunContextRequest,
        BrowserAutomationCallRequest,
        BrowserAutomationReleaseRequest,
        BrowserToolResult,
        AgentRunState,
        AgentTabControlInfo,
        AgentRunSummary,
        AgentApprovalStatus,
        AgentApprovalRequest,
        AgentRunsResponse,
        AgentTakeoverRequest,
        AgentTakeoverResponse,
        AgentResumeRequest,
        AgentResumeResponse,
        AgentHumanInputRequest,
        AgentHumanInputResponse,
        CreateAgentApprovalRequest,
        DecideAgentApprovalRequest,
        TabNavigationEntry,
        TabNavigationHistory,
        ExtractedTabContent,
        ai_routes::AiOkResponse,
        ai_routes::ToggleProviderRequest,
        ExecutionKind,
        BillingTier,
        ModelCapabilities,
        ModelPricing,
        ModelDeployment,
        CanonicalModel,
        AiProviderConfig,
        UpsertApiProviderRequest,
        CatalogResponse,
        FitStatus,
        HardwareProfile,
        RegisterHardwareProfileRequest,
        ModelFitAssessment,
        LocalRuntimeStatus,
        HardwareFitResponse,
        HardwareBenchmarkRequest,
        HardwareBenchmarkRecord,
        PrivacyRoutingMode,
        SecurityPolicy,
        UpdateSecurityPolicyRequest,
        LocalExposureFinding,
        SecretStoreStatus,
        CredentialEntry,
        SetCredentialRequest,
        ArtifactScanRequest,
        ArtifactScanResult,
        GarakProbeRequest,
        GarakProbeResult,
        SecurityPostureSummary,
        QuotaVerificationState,
        QuotaScope,
        AiUsageRecord,
        RecordUsageRequest,
        UsageGroupRow,
        UsageSummaryResponse,
        ProviderQuotaSnapshot,
        FallbackChain,
        UpdateFallbacksRequest,
        GatewayCompleteRequest,
        GatewayCompleteResponse,
        TestProviderResponse,
        TaskProfile,
        SelectionPreset,
        ModelRecommendationRequest,
        ModelRecommendation,
        ModelRecommendationResponse,
        BudgetPolicy,
        UpsertBudgetPolicyRequest,
        AlertEvent,
        AiManagerConfigFile,
        AiManagerOverview,
        analysis_routes::AnalysisOkResponse,
        analysis_routes::GraphSnapshotDiffRequest,
        AnalysisStatusResponse,
        ToolDescriptor,
        GraphIndexMeta,
        GraphBudgetConfig,
        SnapshotRetentionPolicy,
        EntityTypeOverrideEntry,
        GraphSyncRequest,
        GraphSyncReport,
        GraphSnapshotEntry,
        RecoveredGraphSnapshot,
        GraphSnapshotDiff,
        GraphScopeFilter,
        GraphEvidence,
        GraphNode,
        GraphEdge,
        GraphLayer,
        WikiGraphStats,
        WikiGraph,
        AnalysisCell,
        AnalysisTable,
        EvidenceRef,
        StructuralObservation,
        AnalysisConclusion,
        AnalysisVisualization,
        AnalysisInput,
        AnalysisStep,
        AnalysisArtifact,
        AnalysisSessionSummary,
        ExecuteToolRequest,
        ExecuteToolResponse,
        PlannedStep,
        RunInvestigationRequest,
        ResearchChatRequest,
        ResearchChatResponse,
        ExportReportRequest,
        ExportReportResponse,
        ExportNotebookRequest,
        ExportNotebookResponse,
        NotebookInputProvenance,
        NotebookProvenanceMetadata,
        NotebookDriftCheckRequest,
        NotebookInputDriftStatus,
        NotebookDriftReport,
        XlsxSheetInfo,
        XlsxWorkbookInfo,
        SaveChartToPageRequest,
        SaveChartToPageResponse,
        UpdateVisualizationRequest,
        EmbeddingProviderKind,
        EmbeddingIndexSpec,
        EmbeddingBudgetConfig,
        EmbeddingProviderSelection,
        EmbeddingProviderInfo,
        EmbeddingStatusResponse,
        EmbeddingSyncRequest,
        EmbeddingJobStatus,
        GraphSemanticBridgesRequest,
        GraphSemanticClustersRequest,
        GraphPersonalizedPageRankRequest,
        GraphContradictionCascadeRequest,
        GraphKCoreRequest,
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
        .route("/v1/system/info", get(system_info_v1))
        .route("/v1/db/status", get(db_status_v1))
        .route("/v1/search", get(search_v1))
        .route("/v1/search/reindex", post(reindex_v1))
        .route("/v1/tree", get(tree_v1))
        .route("/v1/files/list", get(list_files_v1))
        .route(
            "/v1/files/page",
            get(read_page_v1)
                .put(write_page_v1)
                .delete(delete_page_v1),
        )
        .route("/v1/files/page/move", post(move_page_v1))
        .route("/v1/security/ssrf-check", post(ssrf_check_v1))
        .route(
            "/v1/pty/sessions",
            get(list_pty_sessions_v1).post(spawn_pty_session_v1),
        )
        .route("/v1/pty/sessions/{id}", delete(kill_pty_session_v1))
        .route("/v1/pty/sessions/{id}/input", post(pty_input_v1))
        .route("/v1/pty/sessions/{id}/resize", post(pty_resize_v1))
        .route("/v1/pty/sessions/{id}/output", get(pty_output_v1))
        .route("/v1/pty/sessions/{id}/ws", get(pty_ws_v1))
        .route("/api/daemon/pty", get(daemon_pty_ws_compat))
        .route(
            "/v1/scheduler/jobs",
            get(list_scheduled_jobs_v1).post(upsert_scheduled_job_v1),
        )
        .route("/v1/scheduler/jobs/{id}", delete(delete_scheduled_job_v1))
        .route(
            "/v1/scheduler/jobs/{id}/trigger",
            post(trigger_scheduled_job_v1),
        )
        .route(
            "/v1/assets/{*path}",
            get(read_asset_v1)
                .put(write_asset_v1)
                .delete(delete_asset_v1)
                .layer(DefaultBodyLimit::max(100 * 1024 * 1024)),
        )
        .route("/v1/git/status", get(git_status_v1))
        .route("/v1/git/log", get(git_log_v1))
        .route("/v1/git/diff", get(git_diff_v1))
        .route("/v1/git/commit", post(git_commit_v1))
        .route("/v1/auth/status", get(auth_status_v1))
        .route("/v1/auth/verify", post(auth_verify_v1))
        .route(
            "/v1/browser/policy/validate-url",
            post(browser_validate_url_v1),
        )
        .route(
            "/v1/browser/automation/runs",
            get(list_browser_runs_v1).post(create_browser_run_v1),
        )
        .route(
            "/v1/browser/automation/runs/{run_id}",
            delete(release_browser_run_v1),
        )
        .route(
            "/v1/browser/automation/runs/{run_id}/targets",
            post(register_browser_run_target_v1),
        )
        .route(
            "/v1/browser/automation/runs/{run_id}/targets/{target_id}/can-close",
            get(check_browser_run_target_v1),
        )
        .route(
            "/v1/rooms",
            get(list_rooms_v1)
                .post(create_room_v1)
                .patch(update_room_v1)
                .delete(delete_room_v1),
        )
        .route("/v1/agents/personas", get(list_agent_personas_v1))
        .route(
            "/v1/agents/personas/{slug}",
            get(read_agent_persona_v1)
                .put(write_agent_persona_v1)
                .delete(delete_agent_persona_v1),
        )
        .route(
            "/v1/agents/conversations",
            get(list_agent_conversations_v1).post(create_agent_conversation_v1),
        )
        .route(
            "/v1/agents/conversations/{id}",
            get(get_agent_conversation_v1)
                .patch(update_agent_conversation_v1)
                .delete(delete_agent_conversation_v1),
        )
        .route(
            "/v1/agents/conversations/{id}/turns",
            post(append_agent_conversation_turn_v1),
        )
        .route("/v1/agents/providers", get(list_agent_providers_v1))
        .route(
            "/v1/agents/runs",
            get(list_agent_runs_v1).post(start_agent_run_v1),
        )
        .route("/v1/agents/runs/{id}", get(get_agent_run_v1))
        .route("/v1/agents/runs/{id}/cancel", post(cancel_agent_run_v1))
        .route("/v1/documents/status", get(documents_status_v1))
        .route("/v1/documents/ocr", post(documents_ocr_v1))
        .route("/v1/documents/xlsx", post(documents_xlsx_v1))
        .route("/v1/browser/host/status", get(browser_host_status_v1))
        .route("/v1/browser/host/launch", post(browser_host_launch_v1))
        .route(
            "/v1/browser/tabs",
            get(list_browser_tabs_v1).post(open_browser_tab_v1),
        )
        .route(
            "/v1/browser/tabs/{id}/activate",
            post(activate_browser_tab_v1),
        )
        .route("/v1/browser/tabs/{id}/close", post(close_browser_tab_v1))
        .route(
            "/v1/browser/tabs/{id}/navigate",
            post(navigate_browser_tab_v1),
        )
        .route("/v1/browser/tabs/{id}/extract", get(extract_browser_tab_v1))
        .route(
            "/v1/browser/extensions",
            get(list_browser_extensions_v1).post(install_browser_extension_v1),
        )
        .route(
            "/v1/browser/extensions/unpacked",
            post(load_unpacked_browser_extension_v1),
        )
        .route(
            "/v1/browser/extensions/{id}",
            delete(uninstall_browser_extension_v1),
        )
        .route(
            "/v1/browser/extensions/{id}/enable",
            post(enable_browser_extension_v1),
        )
        .route(
            "/v1/browser/extensions/{id}/disable",
            post(disable_browser_extension_v1),
        )
        .route(
            "/v1/browser/extensions/{id}/reload",
            post(reload_browser_extension_v1),
        )
        .route(
            "/v1/browser/extensions/{id}/pin",
            post(pin_browser_extension_v1),
        )
        .route(
            "/v1/browser/extensions/{id}/unpin",
            post(unpin_browser_extension_v1),
        )
        .route(
            "/v1/browser/automation/status",
            get(browser_automation_status_v1),
        )
        .route(
            "/v1/browser/automation/settings",
            post(browser_automation_settings_v1),
        )
        .route(
            "/v1/browser/automation/tools",
            get(browser_automation_tools_v1),
        )
        .route(
            "/v1/browser/automation/context",
            post(browser_automation_context_v1),
        )
        .route(
            "/v1/browser/automation/call",
            post(browser_automation_call_v1),
        )
        .route(
            "/v1/browser/automation/release",
            post(browser_automation_release_v1),
        )
        .route(
            "/v1/browser/automation/control/runs",
            get(browser_automation_runs_v1),
        )
        .route(
            "/v1/browser/automation/runs/{run_id}/takeover",
            post(browser_automation_takeover_v1),
        )
        .route(
            "/v1/browser/automation/runs/{run_id}/stop",
            post(browser_automation_stop_v1),
        )
        .route(
            "/v1/browser/automation/runs/{run_id}/resume",
            post(browser_automation_resume_v1),
        )
        .route(
            "/v1/browser/automation/targets/{id}/human-input",
            post(browser_automation_human_input_v1),
        )
        .route(
            "/v1/browser/automation/approvals",
            post(browser_automation_create_approval_v1),
        )
        .route(
            "/v1/browser/automation/approvals/{id}/decide",
            post(browser_automation_decide_approval_v1),
        )
        .route("/browser/launch", post(browser_host_launch_compat))
        .route("/v1/events", get(events_sse_v1))
        // Drop-in compatibility alias for legacy daemon `/search`
        .route("/search", get(search_v1))
        // Browser-facing `/api/*` compatibility router for standalone Vite SPA mode
        .merge(ai_routes::v1_router())
        .merge(ai_routes::spa_router())
        .merge(analysis_routes::v1_router())
        .merge(analysis_routes::spa_router())
        .merge(library_routes::router())
        .merge(spa_compat::router())
        .fallback(static_spa_fallback)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

pub(crate) struct ApiError(CoreError);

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
            CoreError::Conflict(_) => StatusCode::CONFLICT,
            CoreError::Io(_)
            | CoreError::Sqlite(_)
            | CoreError::Watcher(_)
            | CoreError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, Json(self.0.to_body())).into_response()
    }
}

pub(crate) fn require_auth(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    state.config.verify_bearer_token(auth)?;
    Ok(())
}

fn require_ws_auth(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> Result<(), ApiError> {
    if let Some(tok) = query_token.map(str::trim).filter(|s| !s.is_empty()) {
        let bearer = format!("Bearer {tok}");
        state.config.verify_bearer_token(Some(&bearer))?;
        return Ok(());
    }
    require_auth(state, headers)
}

pub(crate) fn is_truthy(raw: Option<&str>) -> bool {
    matches!(raw, Some("1" | "true" | "TRUE" | "yes"))
}

pub(crate) fn sync_md_vpath(state: &AppState, vpath: &str) {
    let candidates = if vpath.ends_with(".md") || vpath.ends_with(".mdx") {
        vec![vpath.to_string()]
    } else {
        vec![
            format!("{vpath}.mdx"),
            format!("{vpath}.md"),
            format!("{vpath}/index.mdx"),
            format!("{vpath}/index.md"),
        ]
    };
    for candidate in candidates {
        if let Ok(fs_path) =
            cabinet_core::path_policy::resolve_content_path(&state.config.data_dir, &candidate)
        {
            if fs_path.is_file() {
                let _ = state.search.sync_fs_path(&fs_path);
                return;
            }
        }
    }
}

#[utoipa::path(
    get,
    path = "/health",
    responses(
        (status = 200, description = "Core health, SQLite migration version, search index, PTY count, and native watcher status", body = HealthResponse)
    )
)]
async fn health(State(state): State<AppState>) -> Result<Json<HealthResponse>, ApiError> {
    let indexed_pages = state.search.indexed_page_count()?;
    let db_status = state.db.status()?;
    Ok(Json(HealthResponse {
        status: "ok".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        index_ready: state.search.is_ready(),
        indexed_pages,
        db_schema_version: db_status.schema_version,
        pty_sessions: state.pty.active_count(),
        scheduled_jobs: state.scheduler.job_count(),
        event_subscribers: state.events.subscriber_count(),
        watcher: state.watcher.status(),
    }))
}

#[utoipa::path(
    get,
    path = "/v1/system/info",
    responses(
        (status = 200, description = "Native Rust core runtime and host platform information", body = SystemInfoResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn system_info_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<SystemInfoResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(SystemInfoResponse {
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        pid: std::process::id(),
        uptime_seconds: state.started_at.elapsed().as_secs(),
        watcher_backend: state.watcher.status().backend,
        static_spa_enabled: state.config.static_dir.is_some(),
    }))
}

#[utoipa::path(
    get,
    path = "/v1/db/status",
    responses(
        (status = 200, description = "Cabinet SQLite database WAL and migration status", body = DbStatus),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn db_status_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DbStatus>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.db.status()?))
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
    let result = search_service::execute_bounded_search(
        state.search.clone(),
        params.q,
        scope,
        limit,
        params.cabinet,
        include_other_rooms,
    )
    .await?;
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
    state.tree.invalidate();
    state.events.publish("search", "search:reindexed", None);
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(stats))
}

#[utoipa::path(
    get,
    path = "/v1/tree",
    params(TreeQuery),
    responses(
        (status = 200, description = "Cabinet sidebar file tree (cached in-process and invalidated live by FSEvents)", body = Vec<TreeNode>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn tree_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<TreeQuery>,
) -> Result<Json<Vec<TreeNode>>, ApiError> {
    require_auth(&state, &headers)?;
    let show_hidden = is_truthy(params.show_hidden.as_deref());
    let fresh = is_truthy(params.fresh.as_deref());
    let nodes = state.tree.get_tree(show_hidden, fresh)?;
    Ok(Json(nodes))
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
    params(PagePathQuery),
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
    Query(params): Query<PagePathQuery>,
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
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 409, description = "Concurrent modification conflict", body = ApiErrorBody)
    )
)]
async fn write_page_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<WritePageRequest>,
) -> Result<Json<WritePageResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let result = write_page_atomic_checked(
        &state.config.data_dir,
        &payload.path,
        &payload.content,
        payload.expected_modified.as_deref(),
    )?;
    sync_md_vpath(&state, &result.path);
    state.tree.invalidate();
    state
        .events
        .publish("files", "file:written", Some(result.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(result))
}

#[utoipa::path(
    delete,
    path = "/v1/files/page",
    params(PagePathQuery),
    responses(
        (status = 200, description = "Markdown page deleted and removed from search index", body = DeletePageResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 404, description = "Page not found", body = ApiErrorBody)
    )
)]
async fn delete_page_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<PagePathQuery>,
) -> Result<Json<DeletePageResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let result = delete_page(&state.config.data_dir, &params.path)?;
    let vpath_no_ext = result
        .path
        .strip_suffix(".mdx")
        .or_else(|| result.path.strip_suffix(".md"))
        .unwrap_or(&result.path);
    let _ = state.search.remove_page(vpath_no_ext);
    state.tree.invalidate();
    state
        .events
        .publish("files", "file:deleted", Some(result.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(result))
}

#[utoipa::path(
    post,
    path = "/v1/files/page/move",
    request_body = MovePageRequest,
    responses(
        (status = 200, description = "Markdown page moved and reindexed", body = MovePageResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 404, description = "Source page not found", body = ApiErrorBody)
    )
)]
async fn move_page_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<MovePageRequest>,
) -> Result<Json<MovePageResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let result = move_page(&state.config.data_dir, &payload.from_path, &payload.to_path)?;
    let from_no_ext = result
        .from_path
        .strip_suffix(".mdx")
        .or_else(|| result.from_path.strip_suffix(".md"))
        .unwrap_or(&result.from_path);
    let _ = state.search.remove_page(from_no_ext);
    sync_md_vpath(&state, &result.to_path);
    state.tree.invalidate();
    state
        .events
        .publish("files", "file:moved", Some(result.to_path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(result))
}

#[utoipa::path(
    post,
    path = "/v1/security/ssrf-check",
    request_body = SsrfCheckRequest,
    responses(
        (status = 200, description = "Static SSRF policy check result for a candidate HTTP(S) URL", body = SsrfCheckResult),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn ssrf_check_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SsrfCheckRequest>,
) -> Result<Json<SsrfCheckResult>, ApiError> {
    require_auth(&state, &headers)?;
    match validate_public_http_url(&payload.url) {
        Ok(_) => Ok(Json(SsrfCheckResult {
            allowed: true,
            reason: None,
            resolved_ips: Vec::new(),
        })),
        Err(err) => Ok(Json(SsrfCheckResult {
            allowed: false,
            reason: Some(err.to_string()),
            resolved_ips: Vec::new(),
        })),
    }
}

#[utoipa::path(
    get,
    path = "/v1/pty/sessions",
    responses(
        (status = 200, description = "List active and recently exited native PTY sessions", body = Vec<PtySessionInfo>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_pty_sessions_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<PtySessionInfo>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.pty.list()))
}

#[utoipa::path(
    post,
    path = "/v1/pty/sessions",
    request_body = SpawnPtyRequest,
    responses(
        (status = 200, description = "Spawn a new native PTY session confined to a room/data directory", body = PtySessionInfo),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Working directory escape rejected", body = ApiErrorBody)
    )
)]
async fn spawn_pty_session_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SpawnPtyRequest>,
) -> Result<Json<PtySessionInfo>, ApiError> {
    require_auth(&state, &headers)?;
    let info = state.pty.spawn(payload)?;
    Ok(Json(info))
}

#[utoipa::path(
    post,
    path = "/v1/pty/sessions/{id}/input",
    params(("id" = String, Path, description = "PTY session ID")),
    request_body = PtyInputRequest,
    responses(
        (status = 200, description = "Write input bytes to a live PTY session", body = PtyOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "PTY session not found", body = ApiErrorBody)
    )
)]
async fn pty_input_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<PtyInputRequest>,
) -> Result<Json<PtyOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.pty.write_input(&id, &payload.data)?))
}

#[utoipa::path(
    post,
    path = "/v1/pty/sessions/{id}/resize",
    params(("id" = String, Path, description = "PTY session ID")),
    request_body = PtyResizeRequest,
    responses(
        (status = 200, description = "Resize PTY window dimensions", body = PtyOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "PTY session not found", body = ApiErrorBody)
    )
)]
async fn pty_resize_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<PtyResizeRequest>,
) -> Result<Json<PtyOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.pty.resize(&id, payload.cols, payload.rows)?))
}

#[utoipa::path(
    get,
    path = "/v1/pty/sessions/{id}/output",
    params(
        ("id" = String, Path, description = "PTY session ID"),
        PtyOutputQuery
    ),
    responses(
        (status = 200, description = "Read buffered PTY output from a byte offset", body = PtyOutputResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "PTY session not found", body = ApiErrorBody)
    )
)]
async fn pty_output_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<PtyOutputQuery>,
) -> Result<Json<PtyOutputResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.pty.read_output(&id, query.offset.unwrap_or(0))?))
}

#[utoipa::path(
    delete,
    path = "/v1/pty/sessions/{id}",
    params(("id" = String, Path, description = "PTY session ID")),
    responses(
        (status = 200, description = "Terminate and remove a PTY session", body = PtyOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "PTY session not found", body = ApiErrorBody)
    )
)]
async fn kill_pty_session_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<PtyOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.pty.kill(&id)?))
}

async fn pty_ws_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<PtyWsAuthQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    require_ws_auth(&state, &headers, query.token.as_deref())?;
    let sub = state.pty.subscribe(&id)?;
    let pty = state.pty.clone();
    Ok(ws.on_upgrade(move |socket| handle_pty_socket(socket, pty, id, sub)))
}

async fn daemon_pty_ws_compat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<DaemonPtyWsQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    require_ws_auth(&state, &headers, query.token.as_deref())?;
    let id = query.id.trim().to_string();
    let reconnect = is_truthy(query.reconnect.as_deref());
    if !reconnect && !state.pty.has_session(&id) {
        state.pty.spawn(SpawnPtyRequest {
            id: Some(id.clone()),
            command: None,
            args: Vec::new(),
            cwd: query.cwd.clone(),
            cols: Some(80),
            rows: Some(24),
            env: std::collections::HashMap::new(),
        })?;
    }
    let sub = state.pty.subscribe(&id)?;
    let pty = state.pty.clone();
    Ok(ws.on_upgrade(move |socket| handle_pty_socket(socket, pty, id, sub)))
}

async fn handle_pty_socket(
    mut socket: WebSocket,
    pty: PtyManager,
    id: String,
    mut sub: cabinet_core::pty::PtySubscription,
) {
    if !sub.initial_buffer.is_empty()
        && socket
            .send(WsMessage::Binary(sub.initial_buffer.into()))
            .await
            .is_err()
    {
        return;
    }
    if sub.exited {
        let msg = serde_json::json!({ "type": "exit", "exitCode": sub.exit_code }).to_string();
        let _ = socket.send(WsMessage::Text(msg.into())).await;
        let _ = socket.send(WsMessage::Close(None)).await;
        return;
    }

    loop {
        tokio::select! {
            evt = sub.rx.recv() => {
                match evt {
                    Ok(PtyStreamEvent::Chunk(bytes)) => {
                        if socket.send(WsMessage::Binary(bytes.into())).await.is_err() {
                            break;
                        }
                    }
                    Ok(PtyStreamEvent::Exit(code)) => {
                        let msg = serde_json::json!({ "type": "exit", "exitCode": code }).to_string();
                        let _ = socket.send(WsMessage::Text(msg.into())).await;
                        let _ = socket.send(WsMessage::Close(None)).await;
                        break;
                    }
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(WsMessage::Text(text))) => {
                        let raw = text.as_str();
                        if raw.starts_with('{') {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) {
                                if val.get("type").and_then(|v| v.as_str()) == Some("resize") {
                                    if let (Some(cols), Some(rows)) = (
                                        val.get("cols").and_then(|v| v.as_u64()),
                                        val.get("rows").and_then(|v| v.as_u64()),
                                    ) {
                                        let _ = pty.resize(&id, cols as u16, rows as u16);
                                        continue;
                                    }
                                }
                            }
                        }
                        let _ = pty.write_bytes(&id, raw.as_bytes());
                    }
                    Some(Ok(WsMessage::Binary(bytes))) => {
                        let _ = pty.write_bytes(&id, &bytes);
                    }
                    Some(Ok(WsMessage::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
        }
    }
}

#[utoipa::path(
    get,
    path = "/v1/scheduler/jobs",
    responses(
        (status = 200, description = "List registered scheduled cron jobs", body = Vec<ScheduledJobInfo>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_scheduled_jobs_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ScheduledJobInfo>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.scheduler.list()))
}

#[utoipa::path(
    post,
    path = "/v1/scheduler/jobs",
    request_body = UpsertScheduledJobRequest,
    responses(
        (status = 200, description = "Register or update a cron job", body = ScheduledJobInfo),
        (status = 400, description = "Invalid cron expression or job id", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn upsert_scheduled_job_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<UpsertScheduledJobRequest>,
) -> Result<Json<ScheduledJobInfo>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.scheduler.upsert(payload)?))
}

#[utoipa::path(
    delete,
    path = "/v1/scheduler/jobs/{id}",
    params(("id" = String, Path, description = "Scheduled job ID")),
    responses(
        (status = 200, description = "Remove a scheduled job", body = SchedulerOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Job not found", body = ApiErrorBody)
    )
)]
async fn delete_scheduled_job_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<SchedulerOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.scheduler.remove(&id)?))
}

#[utoipa::path(
    post,
    path = "/v1/scheduler/jobs/{id}/trigger",
    params(("id" = String, Path, description = "Scheduled job ID")),
    responses(
        (status = 200, description = "Manually trigger a scheduled job immediately", body = ScheduledJobInfo),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Job not found", body = ApiErrorBody)
    )
)]
async fn trigger_scheduled_job_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<ScheduledJobInfo>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.scheduler.trigger_now(&id)?))
}

#[utoipa::path(
    get,
    path = "/v1/assets/{path}",
    params(("path" = String, Path, description = "Virtual asset path relative to CABINET_DATA_DIR")),
    responses(
        (status = 200, description = "Full asset bytes with MIME type and ETag"),
        (status = 206, description = "Partial asset bytes for HTTP Range requests"),
        (status = 304, description = "Not Modified (matching If-None-Match ETag)"),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 404, description = "Asset not found", body = ApiErrorBody)
    )
)]
async fn read_asset_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(asset_path): AxumPath<String>,
) -> Result<Response, ApiError> {
    require_auth(&state, &headers)?;
    asset_streaming::serve_asset_stream(&state.config.data_dir, &asset_path, &headers).await
}

#[utoipa::path(
    put,
    path = "/v1/assets/{path}",
    params(("path" = String, Path, description = "Virtual asset path relative to CABINET_DATA_DIR")),
    request_body(content = Vec<u8>, content_type = "application/octet-stream"),
    responses(
        (status = 200, description = "Asset written atomically (protected binary document formats are rejected)", body = AssetWriteResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal or protected binary document format rejected", body = ApiErrorBody)
    )
)]
async fn write_asset_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(asset_path): AxumPath<String>,
    body: Bytes,
) -> Result<Json<AssetWriteResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let result = write_asset_atomic(&state.config.data_dir, &asset_path, &body)?;
    if result.path.ends_with(".md") || result.path.ends_with(".mdx") {
        sync_md_vpath(&state, &result.path);
    }
    state.tree.invalidate();
    state
        .events
        .publish("files", "file:written", Some(result.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(result))
}

#[utoipa::path(
    delete,
    path = "/v1/assets/{path}",
    params(("path" = String, Path, description = "Virtual asset path relative to CABINET_DATA_DIR")),
    responses(
        (status = 200, description = "Asset deleted and tree invalidated", body = AssetDeleteResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 404, description = "Asset not found", body = ApiErrorBody)
    )
)]
async fn delete_asset_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(asset_path): AxumPath<String>,
) -> Result<Json<AssetDeleteResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let result = delete_asset(&state.config.data_dir, &asset_path)?;
    if result.path.ends_with(".md") || result.path.ends_with(".mdx") {
        let vpath_no_ext = result
            .path
            .strip_suffix(".mdx")
            .or_else(|| result.path.strip_suffix(".md"))
            .unwrap_or(&result.path);
        let _ = state.search.remove_page(vpath_no_ext);
    }
    state.tree.invalidate();
    state
        .events
        .publish("files", "file:deleted", Some(result.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(result))
}

#[utoipa::path(
    get,
    path = "/v1/git/status",
    responses(
        (status = 200, description = "Git repository status for CABINET_DATA_DIR", body = GitStatusResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn git_status_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<GitStatusResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(git_status(&state.config.data_dir)?))
}

#[utoipa::path(
    get,
    path = "/v1/git/log",
    params(GitLogQuery),
    responses(
        (status = 200, description = "Git commit history for repository or file", body = Vec<GitCommitEntry>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody)
    )
)]
async fn git_log_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<GitLogQuery>,
) -> Result<Json<Vec<GitCommitEntry>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(git_log(
        &state.config.data_dir,
        params.path.as_deref(),
        params.limit.unwrap_or(50),
    )?))
}

#[utoipa::path(
    get,
    path = "/v1/git/diff",
    params(GitDiffQuery),
    responses(
        (status = 200, description = "Unified git diff for a validated hex commit hash", body = GitDiffResponse),
        (status = 400, description = "Invalid commit hash", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Commit not found", body = ApiErrorBody)
    )
)]
async fn git_diff_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<GitDiffQuery>,
) -> Result<Json<GitDiffResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(git_diff(
        &state.config.data_dir,
        &params.hash,
        params.path.as_deref(),
    )?))
}

#[utoipa::path(
    post,
    path = "/v1/git/commit",
    request_body = GitCommitRequest,
    responses(
        (status = 200, description = "Stage and commit changes inside CABINET_DATA_DIR", body = GitCommitResponse),
        (status = 400, description = "Invalid commit message or non-repo directory", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody)
    )
)]
async fn git_commit_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<GitCommitRequest>,
) -> Result<Json<GitCommitResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let res = git_commit(&state.config.data_dir, &payload.message, &payload.paths)?;
    if !res.nothing_to_commit {
        state.events.publish("git", "git:committed", res.hash.clone());
    }
    Ok(Json(res))
}

#[utoipa::path(
    get,
    path = "/v1/auth/status",
    responses(
        (status = 200, description = "Local KB_PASSWORD authentication gate status", body = AuthStatusResponse)
    )
)]
async fn auth_status_v1(State(state): State<AppState>) -> Json<AuthStatusResponse> {
    Json(state.auth.status())
}

#[utoipa::path(
    post,
    path = "/v1/auth/verify",
    request_body = AuthVerifyRequest,
    responses(
        (status = 200, description = "Constant-time verification of a kb-auth token or plaintext password", body = AuthVerifyResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn auth_verify_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<AuthVerifyRequest>,
) -> Result<Json<AuthVerifyResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.auth.verify(&payload)))
}

#[utoipa::path(
    post,
    path = "/v1/browser/policy/validate-url",
    request_body = ValidateTabUrlRequest,
    responses(
        (status = 200, description = "Validate tab URL against Cabinet allowlist and loopback client eligibility", body = ValidateTabUrlResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_validate_url_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<ValidateTabUrlRequest>,
) -> Result<Json<ValidateTabUrlResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let loopback_eligible = is_loopback_origin(payload.client_origin.as_deref());
    match validate_tab_url(&payload.url) {
        Ok(()) => Ok(Json(ValidateTabUrlResponse {
            allowed: loopback_eligible,
            loopback_eligible,
            reason: if loopback_eligible {
                None
            } else {
                Some("non-loopback-origin".to_string())
            },
        })),
        Err(reason) => Ok(Json(ValidateTabUrlResponse {
            allowed: false,
            loopback_eligible,
            reason: Some(reason.to_string()),
        })),
    }
}

#[utoipa::path(
    get,
    path = "/v1/browser/automation/runs",
    responses(
        (status = 200, description = "List active AlohaJet browser automation runs", body = Vec<AutomationRunInfo>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_browser_runs_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<AutomationRunInfo>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.browser_runs.list()))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/runs",
    request_body = CreateAutomationRunRequest,
    responses(
        (status = 200, description = "Create an isolated AlohaJet capability run", body = AutomationRunInfo),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn create_browser_run_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateAutomationRunRequest>,
) -> Result<Json<AutomationRunInfo>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.browser_runs.create(payload)?))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/runs/{run_id}/targets",
    params(("run_id" = String, Path, description = "Automation run ID")),
    request_body = RegisterOwnedTargetRequest,
    responses(
        (status = 200, description = "Register a tab target created by this automation run", body = AutomationRunInfo),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run not found", body = ApiErrorBody)
    )
)]
async fn register_browser_run_target_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(run_id): AxumPath<String>,
    Json(payload): Json<RegisterOwnedTargetRequest>,
) -> Result<Json<AutomationRunInfo>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(
        state
            .browser_runs
            .register_owned_target(&run_id, &payload.target_id)?,
    ))
}

#[utoipa::path(
    get,
    path = "/v1/browser/automation/runs/{run_id}/targets/{target_id}/can-close",
    params(
        ("run_id" = String, Path, description = "Automation run ID"),
        ("target_id" = String, Path, description = "Browser tab target ID")
    ),
    responses(
        (status = 200, description = "Check whether the automation run is permitted to close the target tab", body = TargetPolicyCheckResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run not found", body = ApiErrorBody)
    )
)]
async fn check_browser_run_target_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath((run_id, target_id)): AxumPath<(String, String)>,
) -> Result<Json<TargetPolicyCheckResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let can_close = state.browser_runs.can_close_target(&run_id, &target_id)?;
    Ok(Json(TargetPolicyCheckResponse {
        run_id,
        target_id,
        can_close,
    }))
}

#[utoipa::path(
    delete,
    path = "/v1/browser/automation/runs/{run_id}",
    params(("run_id" = String, Path, description = "Automation run ID")),
    responses(
        (status = 200, description = "Release an AlohaJet automation run and its capability", body = SchedulerOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run not found", body = ApiErrorBody)
    )
)]
async fn release_browser_run_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(run_id): AxumPath<String>,
) -> Result<Json<SchedulerOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    state.browser_runs.release(&run_id)?;
    state.browser_automation.release_run(&run_id).await;
    Ok(Json(SchedulerOkResponse {
        ok: true,
        id: run_id,
    }))
}

#[utoipa::path(
    get,
    path = "/v1/rooms",
    responses(
        (status = 200, description = "List Rooms v3 workspaces and home configuration", body = RoomsListResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_rooms_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<RoomsListResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(list_rooms(
        &state.config.data_dir,
        &state.config.data_parent_dir,
    )?))
}

#[utoipa::path(
    post,
    path = "/v1/rooms",
    request_body = CreateRoomRequest,
    responses(
        (status = 200, description = "Create a new top-level Room workspace with atomic .cabinet manifest", body = RoomMeta),
        (status = 400, description = "Invalid room slug or room already exists", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody)
    )
)]
async fn create_room_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateRoomRequest>,
) -> Result<Json<RoomMeta>, ApiError> {
    require_auth(&state, &headers)?;
    let room = create_room(&state.config.data_dir, payload)?;
    state.tree.invalidate();
    state
        .events
        .publish("rooms", "room:created", Some(room.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(room))
}

#[utoipa::path(
    patch,
    path = "/v1/rooms",
    request_body = UpdateRoomRequest,
    responses(
        (status = 200, description = "Update a Room .cabinet manifest atomically", body = RoomMeta),
        (status = 400, description = "Invalid room path", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Room not found", body = ApiErrorBody)
    )
)]
async fn update_room_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<UpdateRoomRequest>,
) -> Result<Json<RoomMeta>, ApiError> {
    require_auth(&state, &headers)?;
    let room = update_room_meta(&state.config.data_dir, payload)?;
    state.tree.invalidate();
    state
        .events
        .publish("rooms", "room:updated", Some(room.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(room))
}

#[utoipa::path(
    delete,
    path = "/v1/rooms",
    params(DeleteRoomQuery),
    responses(
        (status = 200, description = "Reversible soft-delete of a Room into .trash/", body = DeleteRoomResponse),
        (status = 400, description = "Invalid room path", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Room not found", body = ApiErrorBody)
    )
)]
async fn delete_room_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<DeleteRoomQuery>,
) -> Result<Json<DeleteRoomResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let res = delete_room(&state.config.data_dir, &params.path)?;
    let _ = state.search.rebuild_index();
    state.tree.invalidate();
    state
        .events
        .publish("rooms", "room:deleted", Some(res.path.clone()));
    state.events.publish("tree", "tree:invalidated", None);
    Ok(Json(res))
}

#[utoipa::path(
    get,
    path = "/v1/agents/personas",
    params(AgentListQuery),
    responses(
        (status = 200, description = "Fail-closed room-scoped list of agent personas", body = Vec<PersonaSummary>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_agent_personas_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<AgentListQuery>,
) -> Result<Json<Vec<PersonaSummary>>, ApiError> {
    require_auth(&state, &headers)?;
    let include_other_rooms = is_truthy(params.include_other_rooms.as_deref());
    Ok(Json(list_personas(
        &state.config.data_dir,
        params.cabinet.as_deref(),
        include_other_rooms,
    )?))
}

#[utoipa::path(
    get,
    path = "/v1/agents/conversations",
    params(ConversationListQuery),
    responses(
        (status = 200, description = "Fail-closed room-scoped list of agent conversations", body = Vec<ConversationSummary>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_agent_conversations_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<ConversationListQuery>,
) -> Result<Json<Vec<ConversationSummary>>, ApiError> {
    require_auth(&state, &headers)?;
    let include_other_rooms = is_truthy(params.include_other_rooms.as_deref());
    Ok(Json(list_conversations(
        &state.config.data_dir,
        params.cabinet.as_deref(),
        include_other_rooms,
        params.limit.unwrap_or(50),
    )?))
}

#[utoipa::path(
    get,
    path = "/v1/agents/personas/{slug}",
    params(
        ("slug" = String, Path, description = "Agent persona slug"),
        CabinetHintQuery
    ),
    responses(
        (status = 200, description = "Read an agent persona markdown file and parsed metadata", body = PersonaDetail),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Persona not found", body = ApiErrorBody)
    )
)]
async fn read_agent_persona_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(slug): AxumPath<String>,
    Query(params): Query<CabinetHintQuery>,
) -> Result<Json<PersonaDetail>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(read_persona(
        &state.config.data_dir,
        &slug,
        params.cabinet.as_deref(),
    )?))
}

#[utoipa::path(
    put,
    path = "/v1/agents/personas/{slug}",
    params(("slug" = String, Path, description = "Agent persona slug")),
    request_body = WritePersonaRequest,
    responses(
        (status = 200, description = "Create or update an agent persona atomically", body = PersonaDetail),
        (status = 400, description = "Invalid persona slug", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody)
    )
)]
async fn write_agent_persona_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(slug): AxumPath<String>,
    Json(payload): Json<WritePersonaRequest>,
) -> Result<Json<PersonaDetail>, ApiError> {
    require_auth(&state, &headers)?;
    let detail = write_persona_atomic(&state.config.data_dir, &slug, payload)?;
    state
        .events
        .publish("agents", "persona:written", Some(detail.slug.clone()));
    Ok(Json(detail))
}

#[utoipa::path(
    delete,
    path = "/v1/agents/personas/{slug}",
    params(
        ("slug" = String, Path, description = "Agent persona slug"),
        CabinetHintQuery
    ),
    responses(
        (status = 200, description = "Delete an agent persona file", body = AgentOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Persona not found", body = ApiErrorBody)
    )
)]
async fn delete_agent_persona_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(slug): AxumPath<String>,
    Query(params): Query<CabinetHintQuery>,
) -> Result<Json<AgentOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let res = delete_persona(&state.config.data_dir, &slug, params.cabinet.as_deref())?;
    state
        .events
        .publish("agents", "persona:deleted", Some(res.id.clone()));
    Ok(Json(res))
}

#[utoipa::path(
    post,
    path = "/v1/agents/conversations",
    request_body = CreateConversationRequest,
    responses(
        (status = 200, description = "Create a new room-scoped agent conversation atomically", body = ConversationDetail),
        (status = 400, description = "Invalid conversation id or agent slug", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody)
    )
)]
async fn create_agent_conversation_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateConversationRequest>,
) -> Result<Json<ConversationDetail>, ApiError> {
    require_auth(&state, &headers)?;
    let detail = create_conversation(&state.config.data_dir, payload)?;
    state
        .events
        .publish("agents", "conversation:created", Some(detail.id.clone()));
    Ok(Json(detail))
}

#[utoipa::path(
    get,
    path = "/v1/agents/conversations/{id}",
    params(
        ("id" = String, Path, description = "Conversation ID"),
        CabinetHintQuery
    ),
    responses(
        (status = 200, description = "Read full conversation metadata, prompt, transcript, and ordered turns", body = ConversationDetail),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Conversation not found", body = ApiErrorBody)
    )
)]
async fn get_agent_conversation_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(params): Query<CabinetHintQuery>,
) -> Result<Json<ConversationDetail>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(get_conversation(
        &state.config.data_dir,
        &id,
        params.cabinet.as_deref(),
    )?))
}

#[utoipa::path(
    patch,
    path = "/v1/agents/conversations/{id}",
    params(("id" = String, Path, description = "Conversation ID")),
    request_body = UpdateConversationRequest,
    responses(
        (status = 200, description = "Atomically merge fields into conversation meta.json", body = ConversationDetail),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Conversation not found", body = ApiErrorBody)
    )
)]
async fn update_agent_conversation_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<UpdateConversationRequest>,
) -> Result<Json<ConversationDetail>, ApiError> {
    require_auth(&state, &headers)?;
    let detail = update_conversation_meta(&state.config.data_dir, &id, payload)?;
    state
        .events
        .publish("agents", "conversation:updated", Some(detail.id.clone()));
    Ok(Json(detail))
}

#[utoipa::path(
    delete,
    path = "/v1/agents/conversations/{id}",
    params(
        ("id" = String, Path, description = "Conversation ID"),
        CabinetHintQuery
    ),
    responses(
        (status = 200, description = "Delete a conversation directory", body = AgentOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Conversation not found", body = ApiErrorBody)
    )
)]
async fn delete_agent_conversation_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(params): Query<CabinetHintQuery>,
) -> Result<Json<AgentOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let res = delete_conversation(&state.config.data_dir, &id, params.cabinet.as_deref())?;
    state
        .events
        .publish("agents", "conversation:deleted", Some(res.id.clone()));
    Ok(Json(res))
}

#[utoipa::path(
    post,
    path = "/v1/agents/conversations/{id}/turns",
    params(("id" = String, Path, description = "Conversation ID")),
    request_body = AppendTurnRequest,
    responses(
        (status = 200, description = "Append a user or agent turn atomically and update meta.json", body = ConversationTurn),
        (status = 400, description = "Invalid turn role", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Conversation not found", body = ApiErrorBody)
    )
)]
async fn append_agent_conversation_turn_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<AppendTurnRequest>,
) -> Result<Json<ConversationTurn>, ApiError> {
    require_auth(&state, &headers)?;
    let turn = append_conversation_turn(&state.config.data_dir, &id, payload)?;
    state
        .events
        .publish("agents", "conversation:turn", Some(id));
    Ok(Json(turn))
}

#[utoipa::path(
    get,
    path = "/v1/agents/providers",
    responses(
        (status = 200, description = "Detect installed local AI CLI providers on PATH", body = Vec<ProviderInfo>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_agent_providers_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ProviderInfo>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(detect_providers()))
}

#[utoipa::path(
    get,
    path = "/v1/agents/runs",
    responses(
        (status = 200, description = "List active and completed native agent CLI runs", body = Vec<AgentRunInfo>),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_agent_runs_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<AgentRunInfo>>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.runner.list()))
}

#[utoipa::path(
    post,
    path = "/v1/agents/runs",
    request_body = StartAgentRunRequest,
    responses(
        (status = 200, description = "Start a room-confined native agent CLI run and persist output to conversation storage", body = AgentRunInfo),
        (status = 400, description = "Invalid provider or missing command", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Working directory escape rejected", body = ApiErrorBody)
    )
)]
async fn start_agent_run_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<StartAgentRunRequest>,
) -> Result<Json<AgentRunInfo>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.runner.start_run(payload)?))
}

#[utoipa::path(
    get,
    path = "/v1/agents/runs/{id}",
    params(("id" = String, Path, description = "Agent run ID")),
    responses(
        (status = 200, description = "Inspect status, exit code, stdout/stderr, and error classification of an agent run", body = AgentRunInfo),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run not found", body = ApiErrorBody)
    )
)]
async fn get_agent_run_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AgentRunInfo>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.runner.get(&id)?))
}

#[utoipa::path(
    post,
    path = "/v1/agents/runs/{id}/cancel",
    params(("id" = String, Path, description = "Agent run ID")),
    responses(
        (status = 200, description = "Cancel a running agent CLI process", body = AgentRunInfo),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run not found", body = ApiErrorBody)
    )
)]
async fn cancel_agent_run_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<AgentRunInfo>, ApiError> {
    require_auth(&state, &headers)?;
    let cancelled = state.runner.cancel(&id)?;
    let _ = state
        .browser_automation
        .stop_run(&id, Some("agent_run_canceled".into()))
        .await;
    Ok(Json(cancelled))
}

#[utoipa::path(
    get,
    path = "/v1/documents/status",
    responses(
        (status = 200, description = "Availability of native document sidecars (vision-ocr, xlsx-sidecar, genoffice)", body = DocumentSidecarStatus),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn documents_status_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DocumentSidecarStatus>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(detect_document_sidecars()))
}

#[utoipa::path(
    post,
    path = "/v1/documents/ocr",
    request_body = OcrRequest,
    responses(
        (status = 200, description = "Run native Vision OCR helper on a room-confined image or PDF", body = OcrResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody),
        (status = 404, description = "File not found", body = ApiErrorBody)
    )
)]
async fn documents_ocr_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<OcrRequest>,
) -> Result<Json<OcrResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(run_ocr(&state.config.data_dir, &payload)?))
}

#[utoipa::path(
    post,
    path = "/v1/documents/xlsx",
    request_body = XlsxSidecarRequest,
    responses(
        (status = 200, description = "Execute a structured command against the native Rust xlsx-sidecar binary", body = XlsxSidecarResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 403, description = "Path traversal rejected", body = ApiErrorBody)
    )
)]
async fn documents_xlsx_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<XlsxSidecarRequest>,
) -> Result<Json<XlsxSidecarResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(run_xlsx_sidecar(&state.config.data_dir, &payload)?))
}

#[utoipa::path(
    get,
    path = "/v1/browser/host/status",
    responses(
        (status = 200, description = "Status of the daemon-owned cabinet-chromium host browser process", body = ChromiumHostStatus),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_host_status_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<ChromiumHostStatus>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.chromium.status()))
}

#[utoipa::path(
    post,
    path = "/v1/browser/host/launch",
    request_body = LaunchChromiumRequest,
    responses(
        (status = 200, description = "Launch or confirm the daemon-owned cabinet-chromium host browser (--remote-debugging-pipe only)", body = ChromiumHostStatus),
        (status = 400, description = "CABINET_CHROMIUM_PATH not configured", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Chromium binary not found", body = ApiErrorBody)
    )
)]
async fn browser_host_launch_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<LaunchChromiumRequest>,
) -> Result<Json<ChromiumHostStatus>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(state.chromium.launch(payload)?))
}

#[utoipa::path(
    get,
    path = "/v1/browser/tabs",
    responses(
        (status = 200, description = "List live browser tabs from the daemon-owned Chromium host", body = BrowserTabsResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_browser_tabs_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<BrowserTabsResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let mut tabs = match state.chromium.list_tabs().await {
        Ok(list) => list,
        Err(_) => Vec::new(),
    };
    let control_map = state.browser_automation.tab_control_map();
    for tab in &mut tabs {
        if let Some(ctrl) = control_map.get(&tab.id) {
            tab.agent_owned = Some(true);
            tab.agent_control = Some(ctrl.clone());
        }
    }
    Ok(Json(BrowserTabsResponse { tabs }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/tabs",
    request_body = OpenTabRequest,
    responses(
        (status = 200, description = "Open a new browser tab for a validated URL", body = BrowserTabResponse),
        (status = 400, description = "Invalid or disallowed tab URL", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn open_browser_tab_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<OpenTabRequest>,
) -> Result<Json<BrowserTabResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let url = payload.url.trim();
    if url.is_empty() {
        return Err(CoreError::InvalidPath("url is required".into()).into());
    }
    validate_tab_url(url).map_err(|reason| CoreError::InvalidPath(reason.to_string()))?;
    let tab = state.chromium.open_tab(url).await?;
    let _ = state
        .db
        .record_browser_history(&tab.url, &tab.title, payload.room.as_deref());
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(BrowserTabResponse { tab }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/tabs/{id}/activate",
    params(("id" = String, Path, description = "Ephemeral browser tab ID")),
    responses(
        (status = 200, description = "Activate/focus a live browser tab", body = BrowserTabResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn activate_browser_tab_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserTabResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let tab = state.chromium.activate_tab(&id).await?;
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(BrowserTabResponse { tab }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/tabs/{id}/close",
    params(("id" = String, Path, description = "Ephemeral browser tab ID")),
    responses(
        (status = 200, description = "Close a live browser tab (last tab resets to about:blank)", body = BrowserOkResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn close_browser_tab_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    state.chromium.close_tab(&id).await?;
    state.browser_automation.notify_target_closed(&id);
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(BrowserOkResponse { ok: true }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/tabs/{id}/navigate",
    params(("id" = String, Path, description = "Ephemeral browser tab ID")),
    request_body = NavigateTabRequest,
    responses(
        (status = 200, description = "Navigate a live browser tab to a validated URL", body = BrowserTabResponse),
        (status = 400, description = "Invalid or disallowed tab URL", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn navigate_browser_tab_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<NavigateTabRequest>,
) -> Result<Json<BrowserTabResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let url = payload.url.trim();
    if url.is_empty() {
        return Err(CoreError::InvalidPath("url is required".into()).into());
    }
    validate_tab_url(url).map_err(|reason| CoreError::InvalidPath(reason.to_string()))?;
    let tab = state.chromium.navigate_tab(&id, url).await?;
    let _ = state
        .db
        .record_browser_history(&tab.url, &tab.title, payload.room.as_deref());
    state.events.publish("browser", "browser:tab", None);
    Ok(Json(BrowserTabResponse { tab }))
}

#[utoipa::path(
    get,
    path = "/v1/browser/tabs/{id}/extract",
    params(("id" = String, Path, description = "Ephemeral browser tab ID")),
    responses(
        (status = 200, description = "Extract readable text and metadata from a live browser tab", body = ExtractedTabContent),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn extract_browser_tab_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<ExtractedTabContent>, ApiError> {
    require_auth(&state, &headers)?;
    let extracted = state.chromium.extract_tab(&id).await?;
    Ok(Json(extracted))
}

#[utoipa::path(
    get,
    path = "/v1/browser/extensions",
    responses(
        (status = 200, description = "List registered browser extensions", body = BrowserExtensionsResponse),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn list_browser_extensions_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<BrowserExtensionsResponse>, ApiError> {
    require_auth(&state, &headers)?;
    Ok(Json(BrowserExtensionsResponse {
        extensions: state.browser_extensions.list(),
    }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/extensions",
    request_body = InstallExtensionRequest,
    responses(
        (status = 200, description = "Install a Chrome Web Store extension by ID or URL", body = BrowserExtensionResponse),
        (status = 400, description = "Invalid extension ID or archive", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn install_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<InstallExtensionRequest>,
) -> Result<Json<BrowserExtensionResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let cdp = state.chromium.cdp_handle_if_running();
    let extension = state
        .browser_extensions
        .install(&payload.id_or_url, cdp.as_ref())
        .await?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserExtensionResponse { extension }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/extensions/unpacked",
    request_body = LoadUnpackedExtensionRequest,
    responses(
        (status = 200, description = "Register a user-selected unpacked extension folder in place", body = BrowserExtensionResponse),
        (status = 400, description = "Invalid folder or manifest.json", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn load_unpacked_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<LoadUnpackedExtensionRequest>,
) -> Result<Json<BrowserExtensionResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let cdp = state.chromium.cdp_handle_if_running();
    let extension = state
        .browser_extensions
        .install_unpacked(&payload.path, cdp.as_ref())
        .await?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserExtensionResponse { extension }))
}

#[utoipa::path(
    delete,
    path = "/v1/browser/extensions/{id}",
    params(("id" = String, Path, description = "Extension ID")),
    responses(
        (status = 200, description = "Uninstall or unregister an extension", body = BrowserOkResponse),
        (status = 404, description = "Extension not found", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn uninstall_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let cdp = state.chromium.cdp_handle_if_running();
    state
        .browser_extensions
        .uninstall(&id, cdp.as_ref())
        .await?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserOkResponse { ok: true }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/extensions/{id}/enable",
    params(("id" = String, Path, description = "Extension ID")),
    responses(
        (status = 200, description = "Enable a browser extension", body = BrowserExtensionResponse),
        (status = 404, description = "Extension not found", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn enable_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserExtensionResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let cdp = state.chromium.cdp_handle_if_running();
    let extension = state.browser_extensions.enable(&id, cdp.as_ref()).await?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserExtensionResponse { extension }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/extensions/{id}/disable",
    params(("id" = String, Path, description = "Extension ID")),
    responses(
        (status = 200, description = "Disable a browser extension", body = BrowserExtensionResponse),
        (status = 404, description = "Extension not found", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn disable_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserExtensionResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let cdp = state.chromium.cdp_handle_if_running();
    let extension = state.browser_extensions.disable(&id, cdp.as_ref()).await?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserExtensionResponse { extension }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/extensions/{id}/reload",
    params(("id" = String, Path, description = "Extension ID")),
    responses(
        (status = 200, description = "Reload extension metadata and runtime registration", body = BrowserExtensionResponse),
        (status = 404, description = "Extension not found", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn reload_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserExtensionResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let cdp = state.chromium.cdp_handle_if_running();
    let extension = state.browser_extensions.reload(&id, cdp.as_ref()).await?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserExtensionResponse { extension }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/extensions/{id}/pin",
    params(("id" = String, Path, description = "Extension ID")),
    responses(
        (status = 200, description = "Pin a browser extension", body = BrowserExtensionResponse),
        (status = 404, description = "Extension not found", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn pin_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserExtensionResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let extension = state.browser_extensions.set_pinned(&id, true)?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserExtensionResponse { extension }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/extensions/{id}/unpin",
    params(("id" = String, Path, description = "Extension ID")),
    responses(
        (status = 200, description = "Unpin a browser extension", body = BrowserExtensionResponse),
        (status = 404, description = "Extension not found", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn unpin_browser_extension_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<BrowserExtensionResponse>, ApiError> {
    require_auth(&state, &headers)?;
    let extension = state.browser_extensions.set_pinned(&id, false)?;
    state.events.publish("browser", "browser:extension", None);
    Ok(Json(BrowserExtensionResponse { extension }))
}

pub(crate) fn require_loopback_browser_automation(headers: &HeaderMap) -> Result<(), ApiError> {
    let origin = headers
        .get("x-cabinet-client-origin")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get(header::ORIGIN)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if !is_loopback_origin(origin) {
        return Err(CoreError::PathTraversal("Browser automation is local-only".into()).into());
    }
    Ok(())
}

#[utoipa::path(
    get,
    path = "/v1/browser/automation/status",
    responses(
        (status = 200, description = "AlohaJet browser automation status and settings", body = BrowserAutomationStatus),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_status_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<BrowserAutomationStatus>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    Ok(Json(state.browser_automation.status()))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/settings",
    request_body = UpdateBrowserAutomationSettingsRequest,
    responses(
        (status = 200, description = "Update browser automation settings (installs AlohaJet if enabled)", body = UpdateBrowserAutomationSettingsResponse),
        (status = 400, description = "Invalid settings or unsupported platform", body = ApiErrorBody),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_settings_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<UpdateBrowserAutomationSettingsRequest>,
) -> Result<Json<UpdateBrowserAutomationSettingsResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    let settings = state.browser_automation.update_settings(payload).await?;
    state.events.publish("browser", "browser:status", None);
    let status = state.browser_automation.status();
    Ok(Json(UpdateBrowserAutomationSettingsResponse { settings, status }))
}

#[utoipa::path(
    get,
    path = "/v1/browser/automation/tools",
    responses(
        (status = 200, description = "Portable Cabinet browser MCP tool descriptors", body = BrowserAutomationToolsResponse),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_tools_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<BrowserAutomationToolsResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    Ok(Json(BrowserAutomationToolsResponse {
        tools: state.browser_automation.tools(),
    }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/context",
    request_body = BrowserRunContextRequest,
    responses(
        (status = 200, description = "Register active automation run identity and room scope", body = BrowserOkResponse),
        (status = 400, description = "Invalid run context", body = ApiErrorBody),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_context_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<BrowserRunContextRequest>,
) -> Result<Json<BrowserOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    state.browser_automation.register_run(payload)?;
    Ok(Json(BrowserOkResponse { ok: true }))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/call",
    request_body = BrowserAutomationCallRequest,
    responses(
        (status = 200, description = "Invoke a portable browser automation or Cabinet-native import tool", body = BrowserToolResult),
        (status = 400, description = "Invalid tool call or automation disabled", body = ApiErrorBody),
        (status = 403, description = "Remote origin or SSRF target rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_call_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<BrowserAutomationCallRequest>,
) -> Result<Json<BrowserToolResult>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    let result = state.browser_automation.call(payload).await?;
    Ok(Json(result))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/release",
    request_body = BrowserAutomationReleaseRequest,
    responses(
        (status = 200, description = "Release an automation run and close its bridge + AlohaJet session", body = BrowserOkResponse),
        (status = 400, description = "Invalid runId", body = ApiErrorBody),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_release_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<BrowserAutomationReleaseRequest>,
) -> Result<Json<BrowserOkResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    let run_id = payload.run_id.trim();
    if run_id.is_empty() {
        return Err(CoreError::InvalidPath("runId is required".into()).into());
    }
    state
        .browser_automation
        .release_run_with_status(
            run_id,
            payload.status.unwrap_or(AgentRunState::Completed),
            payload.reason,
        )
        .await;
    Ok(Json(BrowserOkResponse { ok: true }))
}

#[utoipa::path(
    get,
    path = "/v1/browser/automation/control/runs",
    responses(
        (status = 200, description = "List active, paused, and recent terminal automation runs plus pending approvals", body = AgentRunsResponse),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_runs_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<AgentRunsResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    Ok(Json(state.browser_automation.list_runs_and_approvals()))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/runs/{run_id}/takeover",
    params(("run_id" = String, Path, description = "Automation run ID")),
    request_body = AgentTakeoverRequest,
    responses(
        (status = 200, description = "Pause an active automation run and revoke queued actions immediately", body = AgentTakeoverResponse),
        (status = 400, description = "Run is already terminal", body = ApiErrorBody),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run not found", body = ApiErrorBody)
    )
)]
async fn browser_automation_takeover_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<Json<AgentTakeoverResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    let req: AgentTakeoverRequest = if body.is_empty() {
        AgentTakeoverRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| CoreError::InvalidPath(format!("Invalid takeover payload: {e}")))?
    };
    Ok(Json(state.browser_automation.takeover_run(&id, req.reason)?))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/runs/{run_id}/stop",
    params(("run_id" = String, Path, description = "Automation run ID")),
    request_body = AgentTakeoverRequest,
    responses(
        (status = 200, description = "Permanently stop and revoke an automation run", body = AgentTakeoverResponse),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run not found", body = ApiErrorBody)
    )
)]
async fn browser_automation_stop_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<Json<AgentTakeoverResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    let req: AgentTakeoverRequest = if body.is_empty() {
        AgentTakeoverRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| CoreError::InvalidPath(format!("Invalid stop payload: {e}")))?
    };
    Ok(Json(
        state.browser_automation.stop_run(&id, req.reason).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/runs/{run_id}/resume",
    params(("run_id" = String, Path, description = "Automation run ID")),
    request_body = AgentResumeRequest,
    responses(
        (status = 200, description = "Explicitly resume a paused run with a fresh grant generation", body = AgentResumeResponse),
        (status = 400, description = "Run is not paused or origin invalid", body = ApiErrorBody),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run or target not found", body = ApiErrorBody)
    )
)]
async fn browser_automation_resume_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<Json<AgentResumeResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    let req: AgentResumeRequest = if body.is_empty() {
        AgentResumeRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| CoreError::InvalidPath(format!("Invalid resume payload: {e}")))?
    };
    Ok(Json(state.browser_automation.resume_run(&id, req)?))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/targets/{id}/human-input",
    params(("id" = String, Path, description = "Browser target ID")),
    request_body = AgentHumanInputRequest,
    responses(
        (status = 200, description = "Pause any active automation run controlling the given target after human input", body = AgentHumanInputResponse),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody)
    )
)]
async fn browser_automation_human_input_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> Result<Json<AgentHumanInputResponse>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    let req: AgentHumanInputRequest = if body.is_empty() {
        AgentHumanInputRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| CoreError::InvalidPath(format!("Invalid human input payload: {e}")))?
    };
    Ok(Json(
        state
            .browser_automation
            .record_human_input_on_target(&id, req.kind),
    ))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/approvals",
    request_body = CreateAgentApprovalRequest,
    responses(
        (status = 200, description = "Create a pending trusted approval request for an automation run", body = AgentApprovalRequest),
        (status = 400, description = "Invalid approval request", body = ApiErrorBody),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Run or target not found", body = ApiErrorBody)
    )
)]
async fn browser_automation_create_approval_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateAgentApprovalRequest>,
) -> Result<Json<AgentApprovalRequest>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    Ok(Json(
        state.browser_automation.create_approval_request(payload)?,
    ))
}

#[utoipa::path(
    post,
    path = "/v1/browser/automation/approvals/{id}/decide",
    params(("id" = String, Path, description = "Approval request ID")),
    request_body = DecideAgentApprovalRequest,
    responses(
        (status = 200, description = "Approve or deny a pending automation request", body = AgentApprovalRequest),
        (status = 400, description = "Approval already decided or expired", body = ApiErrorBody),
        (status = 403, description = "Remote origin rejected", body = ApiErrorBody),
        (status = 401, description = "Unauthorized", body = ApiErrorBody),
        (status = 404, description = "Approval or run not found", body = ApiErrorBody)
    )
)]
async fn browser_automation_decide_approval_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(payload): Json<DecideAgentApprovalRequest>,
) -> Result<Json<AgentApprovalRequest>, ApiError> {
    require_auth(&state, &headers)?;
    require_loopback_browser_automation(&headers)?;
    Ok(Json(
        state.browser_automation.decide_approval(&id, payload)?,
    ))
}

async fn browser_host_launch_compat(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<ChromiumHostStatus>, ApiError> {
    require_auth(&state, &headers)?;
    let req = if body.is_empty() {
        LaunchChromiumRequest::default()
    } else {
        serde_json::from_slice(&body).unwrap_or_default()
    };
    Ok(Json(state.chromium.launch(req)?))
}

fn is_static_asset_request(req_path: &str) -> bool {
    const STATIC_PREFIXES: &[&str] = &[
        "/assets/",
        "/monaco/",
        "/icons/",
        "/providers/",
        "/agent-avatars/",
        "/brand/",
        "/codecogs/",
        "/drawio/",
        "/excalidraw-assets/",
        "/latex-js/",
        "/logos/",
    ];
    if STATIC_PREFIXES.iter().any(|p| req_path.starts_with(p)) {
        return true;
    }
    let rel = req_path.trim_start_matches('/');
    !rel.contains('/') && !rel.is_empty() && rel != "." && rel != ".." && rel.contains('.')
}

/// Optional static SPA host (`CABINET_STATIC_DIR`): serves built frontend files directly
/// from `cabinetd` with safe path confinement and `index.html` fallback for client routes.
async fn static_spa_fallback(State(state): State<AppState>, uri: Uri) -> Response {
    let Some(ref static_dir) = state.config.static_dir else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let req_path = uri.path();
    // Never mask unknown API routes with index.html.
    if req_path.starts_with("/v1/") || req_path.starts_with("/api/") {
        return StatusCode::NOT_FOUND.into_response();
    }
    let rel = req_path.trim_start_matches('/');
    let target = if rel.is_empty() {
        static_dir.join("index.html")
    } else {
        match cabinet_core::path_policy::resolve_content_path(static_dir, rel) {
            Ok(p) if p.is_file() => p,
            Ok(_) => {
                if is_static_asset_request(req_path) {
                    return StatusCode::NOT_FOUND.into_response();
                }
                static_dir.join("index.html")
            }
            Err(_) => return StatusCode::FORBIDDEN.into_response(),
        }
    };

    let Ok(bytes) = std::fs::read(&target) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = mime_type_for_path(&target);
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    if target.file_name().and_then(|n| n.to_str()) == Some("index.html") {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, must-revalidate"),
        );
    } else {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    (StatusCode::OK, headers, bytes).into_response()
}

async fn events_sse_v1(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<EventsQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, ApiError> {
    require_auth(&state, &headers)?;
    let filter = params.channel.unwrap_or_else(|| "*".to_string());
    let rx = state.events.subscribe();

    let stream = stream::unfold((rx, filter), |(mut rx, filter)| async move {
        loop {
            match rx.recv().await {
                Ok(evt) => {
                    if filter != "*" && evt.channel != filter {
                        continue;
                    }
                    if let Ok(json) = serde_json::to_string(&evt) {
                        let sse_evt = Event::default().event(&evt.event_type).data(json);
                        return Some((Ok(sse_evt), (rx, filter)));
                    }
                }
                Err(RecvError::Lagged(_)) => continue,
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

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tempfile::TempDir;
    use tower::ServiceExt;

    fn test_state(token: Option<&str>) -> (TempDir, AppState) {
        test_state_with_static_dir(token, None)
    }

    fn test_state_with_static_dir(
        token: Option<&str>,
        static_dir: Option<std::path::PathBuf>,
    ) -> (TempDir, AppState) {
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
            static_dir,
        };
        let db = CabinetDb::open_in_memory().unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        search.rebuild_index().unwrap();
        let tree = TreeCache::new(data_dir.clone());
        let events = EventBus::new(64);
        let pty = PtyManager::new(data_dir.clone(), events.clone());
        let runner = AgentRunner::new(data_dir, events.clone());
        let scheduler = JobScheduler::new(events.clone()).with_runner(runner.clone());
        let rss = RssManager::new(config.data_dir.clone());
        let chromium = ChromiumHostManager::from_env(&config.data_parent_dir);
        let browser_extensions =
            ExtensionManager::new(config.data_parent_dir.join(".cabinet-state").join("browser"));
        let alohajet_manager = cabinet_core::automation::AlohaJetManager::with_paths(
            "darwin".into(),
            "arm64".into(),
            config
                .data_parent_dir
                .join(".cabinet-state")
                .join("browser")
                .join("alohajet")
                .join(cabinet_core::automation::ALOHAJET_VERSION),
            config
                .data_parent_dir
                .join(".devin")
                .join("browser-automation.json"),
            std::env::var("CABINET_ALOHAJET_PATH")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(std::path::PathBuf::from),
            None,
        );
        let browser_automation = automation_service::BrowserAutomationService::new(
            alohajet_manager,
            chromium.clone(),
            config.data_dir.clone(),
            search.clone(),
            tree.clone(),
            events.clone(),
        );
        let config = Arc::new(config);
        let ai_manager = AiManager::new(config.clone(), db.clone(), events.clone());
        let analysis = AnalysisOrchestrator::new(
            config.data_dir.clone(),
            db.clone(),
            search.clone(),
            events.clone(),
        );
        let state = AppState {
            config,
            ai_manager,
            analysis,
            auth: KbAuthGate::new(),
            browser_automation,
            browser_extensions,
            browser_runs: AutomationRunRegistry::new(),
            workspace_write_lock: Arc::new(std::sync::Mutex::new(())),
            sessions_write_lock: Arc::new(std::sync::Mutex::new(())),
            chromium,
            db,
            search,
            tree,
            pty,
            runner,
            scheduler,
            rss,
            events,
            watcher: Arc::new(FileWatcherHandle::disabled()),
            started_at: Instant::now(),
        };
        (tmp, state)
    }

    fn test_app(token: Option<&str>) -> (TempDir, Router) {
        let (tmp, state) = test_state(token);
        (tmp, build_router(state))
    }

    #[tokio::test]
    async fn search_routes_apply_room_scope_before_candidate_limit() {
        let (tmp, state) = test_state(Some("search-test"));
        std::fs::create_dir_all(tmp.path().join("other")).unwrap();
        std::fs::create_dir_all(tmp.path().join("work")).unwrap();
        for i in 0..130 {
            std::fs::write(tmp.path().join(format!("other/{i}.md")), "---\ntitle: needle\n---\nneedle").unwrap();
        }
        std::fs::write(tmp.path().join("work/local.md"), "---\ntitle: Local\n---\nneedle in the body").unwrap();
        state.search.rebuild_index().unwrap();
        let app = build_router(state);
        for route in ["/api/search", "/v1/search"] {
            let response = app.clone().oneshot(Request::builder()
                .uri(format!("{route}?q=needle&cabinet=work&scope=pages&limit=30"))
                .header("authorization", "Bearer search-test")
                .body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body: serde_json::Value = serde_json::from_slice(
                &axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap()
            ).unwrap();
            assert_eq!(body["pages"].as_array().unwrap().len(), 1);
            assert_eq!(body["pages"][0]["path"], "work/local");
        }
    }

    #[tokio::test]
    async fn health_db_and_openapi_endpoints_work() {
        let (_tmp, app) = test_app(Some("secret-token"));

        let res = app
            .clone()
            .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let health: HealthResponse = serde_json::from_slice(
            &axum::body::to_bytes(res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(health.db_schema_version, 12);

        let db_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/db/status")
                    .header("authorization", "Bearer secret-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(db_res.status(), StatusCode::OK);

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
        assert!(spec["paths"]["/v1/db/status"]["get"].is_object());
        assert!(spec["paths"]["/v1/pty/sessions"]["post"].is_object());
    }

    #[tokio::test]
    async fn enforces_bearer_auth_tree_crud_move_delete_and_ssrf() {
        let (_tmp, app) = test_app(Some("top-secret"));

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

        let move_body = serde_json::json!({
            "fromPath": "work/architecture",
            "toPath": "work/rust-core"
        });
        let move_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/files/page/move")
                    .header("authorization", "Bearer top-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(move_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(move_res.status(), StatusCode::OK);

        let del_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/v1/files/page?path=work/rust-core")
                    .header("authorization", "Bearer top-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(del_res.status(), StatusCode::OK);

        let ssrf_bad = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/security/ssrf-check")
                    .header("authorization", "Bearer top-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"url":"http://169.254.169.254/latest"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        let bad_body: SsrfCheckResult = serde_json::from_slice(
            &axum::body::to_bytes(ssrf_bad.into_body(), 64 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(!bad_body.allowed);
    }

    #[tokio::test]
    async fn rss_endpoints_serve_cached_articles_and_actions() {
        let (tmp, app) = test_app(None);
        let room_dir = tmp.path();
        let feed_id = "feed-test-1";
        let cfg = cabinet_core::rss::RssConfig {
            version: 1,
            revision: 1,
            automatic: true,
            interval_minutes: 30,
            retention: 500,
            feeds: vec![cabinet_core::rss::RssFeed {
                id: feed_id.into(),
                url: "https://example.com/feed.xml".into(),
                name: "Example Feed".into(),
                folder: "Tech".into(),
                enabled: true,
                added_at: "2026-10-06T00:00:00Z".into(),
            }],
            rules: vec![],
            briefs: vec![],
        };
        cabinet_core::rss::write_rss_config(room_dir, &cfg).unwrap();
        let cache = cabinet_core::rss::RssCache {
            version: 1,
            articles: vec![cabinet_core::rss::RssArticle {
                id: "art-1".into(),
                feed_id: feed_id.into(),
                title: "First Article".into(),
                url: Some("https://example.com/1".into()),
                html: "<p>Full body</p>".into(),
                text: "Full body".into(),
                authors: vec!["Ada".into()],
                categories: vec!["AI".into()],
                language: Some("en".into()),
                published_at: Some("2026-10-06T12:00:00Z".into()),
                first_seen_at: "2026-10-06T12:05:00Z".into(),
                read: false,
            }],
            seen: vec!["art-1".into()],
            checked_at: Some("2026-10-06T12:05:00Z".into()),
            ..Default::default()
        };
        cabinet_core::rss::write_rss_cache(room_dir, feed_id, &cache).unwrap();

        let state_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/rss/state?room=.")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(state_res.status(), StatusCode::OK);
        let state_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(state_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(state_json["room"], ".");
        assert_eq!(state_json["feeds"][0]["unread"], 1);
        assert_eq!(state_json["feeds"][0]["checkedAt"], "2026-10-06T12:05:00Z");

        let list_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/rss/articles?room=.&limit=10")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list_res.status(), StatusCode::OK);
        let list_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(list_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(list_json["total"], 1);
        assert_eq!(list_json["articles"][0]["title"], "First Article");
        assert_eq!(list_json["articles"][0]["feedName"], "Example Feed");
        assert_eq!(list_json["articles"][0]["html"], "");

        let detail_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/rss/articles?room=.&id=art-1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(detail_res.status(), StatusCode::OK);
        let detail_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(detail_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(detail_json["articles"][0]["html"], "<p>Full body</p>");

        let read_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/rss/action")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"room":".","action":"read","id":"art-1","read":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(read_res.status(), StatusCode::OK);
        let read_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(read_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(read_json["feeds"][0]["unread"], 0);

        let edit_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/rss/action")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"room":".","action":"feed-save","id":"feed-test-1","url":"https://example.org/new.xml","name":"Updated Feed","folder":"Tech","enabled":false,"revision":1}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(edit_res.status(), StatusCode::OK);
        let edit_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(edit_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(edit_json["config"]["revision"], 2);
        assert_eq!(edit_json["feeds"][0]["id"], "feed-test-1");
        assert_eq!(edit_json["feeds"][0]["url"], "https://example.org/new.xml");
        assert_eq!(edit_json["feeds"][0]["name"], "Updated Feed");

        let export_res = app
            .oneshot(
                Request::builder()
                    .uri("/api/rss/export?room=.")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(export_res.status(), StatusCode::OK);
        let opml = String::from_utf8(
            axum::body::to_bytes(export_res.into_body(), 1024 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert!(opml.contains("https://example.org/new.xml"));
    }

    #[tokio::test]
    async fn clip_endpoint_saves_articles_and_emits_tree_changed() {
        let (tmp, state) = test_state(None);
        let mut rx = state.events.subscribe();
        let app = build_router(state);

        // 1. Direct { file, markdown } clip (what cabinet-clipper sends)
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/clip")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "file": "Inbox/Clipper Native Test",
                            "markdown": "---\ntitle: \"Clipper Native Test\"\nsource: \"https://example.com/article\"\ntags:\n  - clippings\n---\n# Hello\n\nClipped body."
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["path"], "Inbox/Clipper Native Test");
        assert_eq!(body["title"], "Clipper Native Test");
        assert_eq!(body["silent"], false);

        let disk = std::fs::read_to_string(tmp.path().join("Inbox/Clipper Native Test.md")).unwrap();
        assert!(disk.contains("source: https://example.com/article"));
        assert!(disk.contains("Clipped body."));

        // Verify tree_changed SSE event was published on agents channel
        let mut saw_tree_changed = false;
        while let Ok(evt) = rx.try_recv() {
            if evt.channel == "agents" && evt.event_type == "tree_changed" {
                saw_tree_changed = true;
            }
        }
        assert!(saw_tree_changed, "expected agents/tree_changed event");

        // 2. Duplicate path uniquifies to "... 1"
        let dup_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/clip")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "file": "Inbox/Clipper Native Test",
                            "markdown": "# Second copy"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(dup_res.status(), StatusCode::OK);
        let dup_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(dup_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(dup_body["path"], "Inbox/Clipper Native Test 1");

        // 3. cabinet://new URI with content= & silent=true
        let uri_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/clip")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "uri": "cabinet://new?file=Clips%2FUri+Clip&content=%23+From+URI&silent=true"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(uri_res.status(), StatusCode::OK);
        let uri_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(uri_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(uri_body["path"], "Clips/Uri Clip");
        assert_eq!(uri_body["silent"], true);

        // 4. Rejects bad URI, empty markdown, and invalid body
        let bad_uri = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/clip")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"uri":"obsidian://new?file=Clips/No&content=x"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_uri.status(), StatusCode::BAD_REQUEST);

        let empty_md = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/clip")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"file":"Inbox/Empty","markdown":"   "}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(empty_md.status(), StatusCode::UNPROCESSABLE_ENTITY);

        let bad_body = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/clip")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"nope":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_body.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn conversation_endpoints_return_wrapped_meta_and_turns() {
        let (_tmp, state) = test_state(None);
        let app = build_router(state);

        // Create a draft conversation with active browser tab context
        let create_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/agents/conversations")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "agentSlug": "editor",
                            "userMessage": "Summarize this article",
                            "draftOnly": true,
                            "browserContext": {
                                "url": "https://example.com/article",
                                "title": "Example Article",
                                "text": "Key point one and key point two."
                            }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_res.status(), StatusCode::OK);
        let create_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(create_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(create_body["ok"], true);
        let conv_id = create_body["conversation"]["id"]
            .as_str()
            .expect("conversation.id present")
            .to_string();
        assert_eq!(create_body["conversation"]["agentSlug"], "editor");

        // GET /api/agents/conversations/{id} must wrap `meta` + `turns` for TaskConversationPage
        let get_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!(
                        "/api/agents/conversations/{conv_id}?cabinetPath=.&withTurns=1"
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_res.status(), StatusCode::OK);
        let detail: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(get_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(detail["meta"]["id"], conv_id);
        assert_eq!(detail["meta"]["agentSlug"], "editor");
        assert!(detail["meta"]["startedAt"].is_string());
        assert!(detail["prompt"]
            .as_str()
            .unwrap_or("")
            .contains("<active_browser_tab url=\"https://example.com/article\""));
        assert!(detail["turns"].as_array().map(|a| !a.is_empty()).unwrap_or(false));

        // PATCH /api/agents/conversations/{id} must return { ok: true, meta: { ... } }
        let patch_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PATCH")
                    .uri(format!("/api/agents/conversations/{conv_id}?cabinetPath=."))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"title":"Renamed Chat","done":true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(patch_res.status(), StatusCode::OK);
        let patch_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(patch_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(patch_body["ok"], true);
        assert_eq!(patch_body["meta"]["title"], "Renamed Chat");
        assert_eq!(patch_body["meta"]["status"], "completed");
        assert!(patch_body["meta"]["doneAt"].is_string());

        // PATCH { action: "stop" } must cancel and mark conversation stopped/cancelled
        let stop_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PATCH")
                    .uri(format!("/api/agents/conversations/{conv_id}?cabinetPath=."))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"action":"stop"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stop_res.status(), StatusCode::OK);
        let stop_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(stop_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stop_body["ok"], true);
        assert_eq!(stop_body["meta"]["status"], "cancelled");
    }

    #[tokio::test]
    async fn ai_manager_v1_and_spa_routes_end_to_end() {
        let (_tmp, app) = test_app(Some("ai-token"));

        // 1. Overview (v1 + SPA)
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/ai/overview")
                    .header("authorization", "Bearer ai-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let overview: AiManagerOverview = serde_json::from_slice(
            &axum::body::to_bytes(res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(overview.catalog_models_count >= 10);

        let spa_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/ai/manager/overview")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(spa_res.status(), StatusCode::OK);

        // 2. Hardware fit
        let fit_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/ai/hardware/fit?profileId=local&contextLength=8192")
                    .header("authorization", "Bearer ai-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fit_res.status(), StatusCode::OK);
        let fit: HardwareFitResponse = serde_json::from_slice(
            &axum::body::to_bytes(fit_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(!fit.assessments.is_empty());

        // 3. Budget + usage recording + alert check
        let budget_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/ai/budgets")
                    .header("authorization", "Bearer ai-token")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"name":"Monthly Guard","scopeType":"global","monthlyLimitUsd":1.0,"warningPct":50,"actionOnExhausted":"warn"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(budget_res.status(), StatusCode::OK);

        let usage_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/ai/usage/records")
                    .header("authorization", "Bearer ai-token")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"providerId":"anthropic-api","modelId":"claude-sonnet-4-6","agentSlug":"writer","inputTokens":500000,"outputTokens":100000}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(usage_res.status(), StatusCode::OK);

        let alerts_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/ai/alerts")
                    .header("authorization", "Bearer ai-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(alerts_res.status(), StatusCode::OK);
        let alerts: Vec<AlertEvent> = serde_json::from_slice(
            &axum::body::to_bytes(alerts_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(!alerts.is_empty());

        // 4. Intelligent recommendation
        let rec_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/ai/recommend")
                    .header("authorization", "Bearer ai-token")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"taskProfile":"coding_and_tools","preset":"balanced"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rec_res.status(), StatusCode::OK);
        let rec: ModelRecommendationResponse = serde_json::from_slice(
            &axum::body::to_bytes(rec_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(rec.recommended.is_some());
    }

    #[tokio::test]
    async fn spa_export_typst_compile_handles_validation_and_pdf_generation() {
        let (_tmp, app) = test_app(None);

        let missing_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/export/typst/compile")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing_res.status(), StatusCode::BAD_REQUEST);
        let missing_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(missing_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(missing_body["error"], "Missing code parameter");

        if cabinet_core::runner::find_executable_on_path("typst").is_none() {
            return;
        }

        let ok_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/export/typst/compile")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "code": "#set page(width: 100pt, height: 100pt)\nHello Typst"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_res.status(), StatusCode::OK);
        assert_eq!(
            ok_res.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("application/pdf")
        );
        assert_eq!(
            ok_res
                .headers()
                .get("content-disposition")
                .and_then(|v| v.to_str().ok()),
            Some("inline; filename=\"document.pdf\"")
        );
        let pdf_bytes = axum::body::to_bytes(ok_res.into_body(), 10 * 1024 * 1024)
            .await
            .unwrap();
        assert!(
            pdf_bytes.starts_with(b"%PDF"),
            "expected compiled PDF header, got {:?}",
            &pdf_bytes[..pdf_bytes.len().min(16)]
        );

        let err_res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/export/typst/compile")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "code": "#let =" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(err_res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let err_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(err_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let err_msg = err_body["error"].as_str().unwrap_or("");
        assert!(err_msg.contains("Typst compilation failed"), "got: {err_msg}");
        assert!(err_msg.contains("Details:"), "got: {err_msg}");
    }

    #[tokio::test]
    async fn threejs_editor_proxy_rejects_traversal_and_never_falls_back_to_spa_index() {
        let (_tmp, app) = test_app(None);

        let traversal_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/threejs-editor/../etc/passwd")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(traversal_res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn library_upload_and_index_epub_end_to_end() {
        let (_tmp, app) = test_app(None);

        // Build a minimal valid EPUB ZIP in memory.
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            use std::io::Write;
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("META-INF/container.xml", opts).unwrap();
            zw.write_all(
                br#"<container version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
            )
            .unwrap();
            zw.start_file("OEBPS/content.opf", opts).unwrap();
            zw.write_all(
                br#"<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                    <dc:title>Enchiridion</dc:title>
                    <dc:creator>Epictetus</dc:creator>
                </metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
                <spine><itemref idref="c1"/></spine></package>"#,
            )
            .unwrap();
            zw.start_file("OEBPS/ch1.xhtml", opts).unwrap();
            zw.write_all(b"<html><body><p>Some things are in our control.</p></body></html>")
                .unwrap();
            zw.finish().unwrap();
        }
        let epub_bytes = cursor.into_inner();

        // 1. PUT /api/upload?name=Enchiridion.epub (root cabinet upload)
        let up_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/api/upload?name=Enchiridion.epub&type=application%2Fepub%2Bzip")
                    .body(Body::from(epub_bytes))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(up_res.status(), StatusCode::OK);
        let up_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(up_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(up_json["ok"], true);
        let uploaded_path = up_json["path"].as_str().unwrap();
        assert_eq!(uploaded_path, "Enchiridion.epub");

        // 2. POST /api/library/index
        let idx_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/library/index")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "path": uploaded_path }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(idx_res.status(), StatusCode::OK);

        // 3. GET /api/library (root cabinet) -> returns Enchiridion
        let list_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/library?sync=1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list_res.status(), StatusCode::OK);
        let list_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(list_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let items = list_json["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "Enchiridion");
        assert_eq!(items[0]["author"], "Epictetus");
        assert_eq!(items[0]["kind"], "epub");
        let item_id = items[0]["id"].as_str().unwrap().to_string();

        // 4. PATCH /api/pages/Enchiridion.epub { toParent: "Books" } -> moves file + preserves Library ID
        let move_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PATCH")
                    .uri("/api/pages/Enchiridion.epub")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "toParent": "Books" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(move_res.status(), StatusCode::OK);
        let move_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(move_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(move_json["newPath"], "Books/Enchiridion.epub");

        // Verify Library preserved the same item ID at the new path
        let list2_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/library?sync=1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list2_res.status(), StatusCode::OK);
        let list2_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(list2_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let items2 = list2_json["items"].as_array().unwrap();
        assert_eq!(items2.len(), 1);
        assert_eq!(items2[0]["id"], item_id);
        assert_eq!(items2[0]["virtualPath"], "Books/Enchiridion.epub");

        // 5. GET /api/ebooks/prefetch?path=Books/Enchiridion.epub
        let pre_res = app
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/ebooks/prefetch?path=Books%2FEnchiridion.epub")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(pre_res.status(), StatusCode::OK);
        let pre_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(pre_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(pre_json["opf_path"], "OEBPS/content.opf");
    }

    #[tokio::test]
    async fn analysis_v1_routes_execute_tools_and_persist_sessions() {
        let (tmp, app) = test_app(None);
        std::fs::create_dir_all(tmp.path().join("datasets")).unwrap();
        std::fs::write(
            tmp.path().join("datasets/sales.csv"),
            "region,revenue\nEU,120.5\nUS,240.0\nEU,79.5\n",
        )
        .unwrap();

        // 1. GET /v1/analysis/status
        let status_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/analysis/status")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(status_res.status(), StatusCode::OK);
        let status_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(status_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(status_json["tabularEngine"], "polars");
        assert_eq!(status_json["defaultGraphEngine"], "petgraph");
        assert!(status_json["toolCount"].as_u64().unwrap() >= 14);

        // 2. GET /v1/analysis/tools
        let tools_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/v1/analysis/tools")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(tools_res.status(), StatusCode::OK);

        // 3. POST /v1/analysis/investigations (Polars groupBy aggregation)
        let inv_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/analysis/investigations")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "title": "Revenue by region",
                            "roomPath": "",
                            "steps": [{
                                "id": "by_region",
                                "tool": "tabular_query",
                                "params": {
                                    "source": { "path": "datasets/sales.csv" },
                                    "groupBy": ["region"],
                                    "aggregates": [{ "op": "sum", "column": "revenue", "as": "total_revenue" }],
                                    "sort": [{ "column": "total_revenue", "direction": "desc" }]
                                }
                            }]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(inv_res.status(), StatusCode::OK);
        let inv_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(inv_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let session_id = inv_json["id"].as_str().unwrap().to_string();
        assert_eq!(inv_json["steps"][0]["table"]["totalRows"], 2);

        // 4. GET /v1/analysis/sessions/{id}
        let get_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri(format!("/v1/analysis/sessions/{session_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_res.status(), StatusCode::OK);

        // 5. OpenAPI spec contains /v1/analysis/investigations
        let spec: serde_json::Value = serde_json::from_str(&openapi_json_pretty()).unwrap();
        assert!(spec["paths"]["/v1/analysis/investigations"].is_object());
    }

    #[tokio::test]
    async fn asset_streaming_supports_200_206_304_416_empty_suffix_etag_and_disconnect() {
        let (tmp, state) = test_state(Some("asset-token"));
        std::fs::create_dir_all(tmp.path().join("media")).unwrap();
        // > 2 chunks (160 KiB) so streaming exercises multiple 64 KiB chunk reads
        let payload: Vec<u8> = (0..(160 * 1024)).map(|i| ((i * 29 + 13) & 0xff) as u8).collect();
        std::fs::write(tmp.path().join("media/sample.bin"), &payload).unwrap();
        std::fs::write(tmp.path().join("media/empty.txt"), b"").unwrap();
        let app = build_router(state);

        for prefix in ["/api/assets", "/v1/assets"] {
            // 200 OK full stream + ETag + Accept-Ranges + Content-Length
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/sample.bin"))
                        .header("authorization", "Bearer asset-token")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(
                res.headers().get(header::ACCEPT_RANGES).unwrap(),
                "bytes"
            );
            assert_eq!(
                res.headers().get(header::CONTENT_LENGTH).unwrap(),
                &payload.len().to_string()
            );
            let etag = res
                .headers()
                .get(header::ETAG)
                .unwrap()
                .to_str()
                .unwrap()
                .to_string();
            let body = axum::body::to_bytes(res.into_body(), 256 * 1024)
                .await
                .unwrap();
            assert_eq!(body.as_ref(), payload.as_slice());

            // 304 Not Modified on matching If-None-Match
            let not_mod = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/sample.bin"))
                        .header("authorization", "Bearer asset-token")
                        .header(header::IF_NONE_MATCH, &etag)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(not_mod.status(), StatusCode::NOT_MODIFIED);

            // 206 Partial Content across chunk boundary (bytes=1000-100000)
            let range_res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/sample.bin"))
                        .header("authorization", "Bearer asset-token")
                        .header(header::RANGE, "bytes=1000-100000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(range_res.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                range_res.headers().get(header::CONTENT_RANGE).unwrap(),
                &format!("bytes 1000-100000/{}", payload.len())
            );
            let range_body = axum::body::to_bytes(range_res.into_body(), 256 * 1024)
                .await
                .unwrap();
            assert_eq!(range_body.as_ref(), &payload[1000..=100000]);

            // 206 Suffix range (bytes=-512)
            let suffix_res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/sample.bin"))
                        .header("authorization", "Bearer asset-token")
                        .header(header::RANGE, "bytes=-512")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(suffix_res.status(), StatusCode::PARTIAL_CONTENT);
            let suffix_body = axum::body::to_bytes(suffix_res.into_body(), 1024)
                .await
                .unwrap();
            assert_eq!(suffix_body.as_ref(), &payload[payload.len() - 512..]);

            // 416 Range Not Satisfiable (out of bounds)
            let oob_res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/sample.bin"))
                        .header("authorization", "Bearer asset-token")
                        .header(header::RANGE, "bytes=9999999-")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(oob_res.status(), StatusCode::RANGE_NOT_SATISFIABLE);
            assert_eq!(
                oob_res.headers().get(header::CONTENT_RANGE).unwrap(),
                &format!("bytes */{}", payload.len())
            );

            // Empty file: 200 OK with Content-Length 0, and 416 on Range request
            let empty_res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/empty.txt"))
                        .header("authorization", "Bearer asset-token")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(empty_res.status(), StatusCode::OK);
            assert_eq!(
                empty_res.headers().get(header::CONTENT_LENGTH).unwrap(),
                "0"
            );
            assert!(
                empty_res
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("text/plain")
            );
            let empty_range = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/empty.txt"))
                        .header("authorization", "Bearer asset-token")
                        .header(header::RANGE, "bytes=0-0")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(empty_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);

            // Early client disconnect: drop response body without reading it
            let dropped = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("{prefix}/media/sample.bin"))
                        .header("authorization", "Bearer asset-token")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(dropped.status(), StatusCode::OK);
            drop(dropped);
        }
    }

    #[tokio::test]
    async fn bounded_search_handles_parallel_requests_across_spa_and_v1() {
        let (tmp, state) = test_state(Some("search-tok"));
        std::fs::create_dir_all(tmp.path().join("work")).unwrap();
        for i in 0..20 {
            std::fs::write(
                tmp.path().join(format!("work/doc-{i}.md")),
                format!("---\ntitle: Doc {i}\n---\nShared keyword concurrency-{i}"),
            )
            .unwrap();
        }
        state.search.rebuild_index().unwrap();
        let app = build_router(state);

        let mut tasks = Vec::new();
        for i in 0..12 {
            let router = app.clone();
            let route = if i % 2 == 0 { "/api/search" } else { "/v1/search" };
            tasks.push(tokio::spawn(async move {
                let res = router
                    .oneshot(
                        Request::builder()
                            .uri(format!("{route}?q=keyword&cabinet=work&scope=pages&limit=30"))
                            .header("authorization", "Bearer search-tok")
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(res.status(), StatusCode::OK);
                let body: serde_json::Value = serde_json::from_slice(
                    &axum::body::to_bytes(res.into_body(), 1024 * 1024)
                        .await
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(body["pages"].as_array().unwrap().len(), 20);
            }));
        }
        for t in tasks {
            t.await.unwrap();
        }
    }

    #[tokio::test]
    async fn spa_system_create_file_supports_latex_typst_mdx_and_code() {
        let (tmp, app) = test_app(None);

        // 1. LaTeX document type
        let latex_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/system/create-file")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "parentPath": "My Study/Guides",
                            "type": "latex",
                            "name": "Latex Guide"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(latex_res.status(), StatusCode::OK);
        let latex_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(latex_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(latex_body["ok"], true);
        assert_eq!(latex_body["path"], "My Study/Guides/Latex Guide.tex");
        assert_eq!(latex_body["isPage"], false);
        assert!(tmp.path().join("My Study/Guides/Latex Guide.tex").is_file());

        // 2. Typst document type
        let typst_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/system/create-file")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "parentPath": "My Study/Guides",
                            "type": "typst",
                            "name": "Typst Guide"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(typst_res.status(), StatusCode::OK);
        let typst_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(typst_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(typst_body["path"], "My Study/Guides/Typst Guide.typ");
        assert_eq!(typst_body["isPage"], false);

        // 3. MDX page type + subsequent /api/pages GET + PUT round-trip
        let mdx_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/system/create-file")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "parentPath": "My Study/Guides",
                            "type": "mdx",
                            "name": "MDX Guide"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(mdx_res.status(), StatusCode::OK);
        let mdx_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(mdx_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(mdx_body["path"], "My Study/Guides/MDX-Guide");
        assert_eq!(mdx_body["isPage"], true);
        assert!(tmp.path().join("My Study/Guides/MDX-Guide.mdx").is_file());

        let page_get = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/pages/My%20Study/Guides/MDX-Guide")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(page_get.status(), StatusCode::OK);

        // 4. Code file with .tex extension (reproducing screenshot scenario)
        let code_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/system/create-file")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "parentPath": "My Study/Guides",
                            "type": "code",
                            "name": "Latex Guide",
                            "ext": ".tex"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(code_res.status(), StatusCode::OK);
        let code_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(code_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(code_body["path"], "My Study/Guides/Latex Guide-1.tex");
    }

    #[tokio::test]
    async fn shared_host_contract_fixtures_deserialize_and_v1_browser_tabs_and_conflict_work() {
        let fixtures_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../test/fixtures/host-contracts");

        let rooms: RoomsListResponse = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir.join("rooms-list.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(rooms.rooms.len(), 2);
        assert_eq!(rooms.default_room.as_deref(), Some("research"));

        let page: PageDocument = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir.join("page-document.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(page.path, "research/notes/overview");
        assert_eq!(page.modified.as_deref(), Some("2026-12-16T12:00:00Z"));

        let tabs: BrowserTabsResponse = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir.join("browser-tabs.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(tabs.tabs.len(), 2);
        assert!(tabs.tabs[0].active);

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct AgentRunPair {
            agent_run: AgentRunInfo,
            automation_run: AutomationRunInfo,
        }
        let runs: AgentRunPair = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir.join("agent-run.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(runs.agent_run.status, "cancelled");
        assert_eq!(runs.automation_run.owned_targets, vec!["TARGET_ALPHA"]);

        let events: Vec<CoreEvent> = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir.join("core-events.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(events.len(), 5);

        let conflict: ApiErrorBody = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir.join("error-conflict.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(conflict.code, "conflict");

        let legacy_ws: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir.join("browser-workspace-legacy.json")).unwrap(),
        )
        .unwrap();
        let cleaned_ws = cabinet_core::browser::sanitize_durable_browser_workspace(Some(&legacy_ws));
        assert!(cleaned_ws["favorites"][0].get("tabId").is_none());
        assert!(cleaned_ws["folders"][0]["items"][0].get("tabId").is_none());
        assert!(cleaned_ws["openTabs"][0].get("tabId").is_none());
        assert_eq!(cleaned_ws["_futureWorkspaceField"], "keep-me");

        let (_tmp, app) = test_app(Some("p1-secret"));

        // 1. Unauthenticated /v1/browser/tabs is rejected
        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/browser/tabs")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // 2. Authenticated GET /v1/browser/tabs returns empty list when Chromium is stopped
        let tabs_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/browser/tabs")
                    .header("authorization", "Bearer p1-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(tabs_res.status(), StatusCode::OK);
        let tabs_body: BrowserTabsResponse = serde_json::from_slice(
            &axum::body::to_bytes(tabs_res.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(tabs_body.tabs.is_empty());

        // 3. Disallowed URL scheme rejected on POST /v1/browser/tabs
        let bad_tab = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/browser/tabs")
                    .header("authorization", "Bearer p1-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"url":"javascript:alert(1)"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_tab.status(), StatusCode::BAD_REQUEST);

        // 4. PUT /v1/files/page conflict detection with expectedModified
        let write1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/v1/files/page")
                    .header("authorization", "Bearer p1-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "path": "notes/p1-conflict",
                            "content": "initial\n"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(write1.status(), StatusCode::OK);
        let w1: WritePageResponse = serde_json::from_slice(
            &axum::body::to_bytes(write1.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let mod1 = w1.modified.expect("expected modified timestamp");

        let stale = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/v1/files/page")
                    .header("authorization", "Bearer p1-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "path": "notes/p1-conflict",
                            "content": "stale overwrite\n",
                            "expectedModified": "1999-01-01T00:00:00Z"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        let stale_err: ApiErrorBody = serde_json::from_slice(
            &axum::body::to_bytes(stale.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stale_err.code, "conflict");

        let ok_update = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/v1/files/page")
                    .header("authorization", "Bearer p1-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "path": "notes/p1-conflict",
                            "content": "updated\n",
                            "expectedModified": mod1
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_update.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn browser_extension_routes_support_unpacked_lifecycle_and_errors() {
        let (tmp, app) = test_app(Some("ext-secret"));
        let ext_dir = tmp.path().join("sample-unpacked-ext");
        std::fs::create_dir_all(&ext_dir).unwrap();
        std::fs::write(
            ext_dir.join("manifest.json"),
            serde_json::json!({
                "manifest_version": 3,
                "name": "Router Ext",
                "version": "1.0.0",
                "description": "Route test"
            })
            .to_string(),
        )
        .unwrap();

        let empty_v1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/browser/extensions")
                    .header("authorization", "Bearer ext-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(empty_v1.status(), StatusCode::OK);
        let list_before: BrowserExtensionsResponse = serde_json::from_slice(
            &axum::body::to_bytes(empty_v1.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(list_before.extensions.is_empty());

        // Missing manifest.json returns 400 invalid
        let bad_dir = tmp.path().join("empty-dir");
        std::fs::create_dir_all(&bad_dir).unwrap();
        let bad_unpacked = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/extensions/unpacked")
                    .header("authorization", "Bearer ext-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "path": bad_dir }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_unpacked.status(), StatusCode::BAD_REQUEST);

        // Invalid extension ID on install returns 400
        let bad_id = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/browser/extensions")
                    .header("authorization", "Bearer ext-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "idOrUrl": "not-valid" }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_id.status(), StatusCode::BAD_REQUEST);

        // Install unpacked via /v1
        let installed = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/browser/extensions/unpacked")
                    .header("authorization", "Bearer ext-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "path": ext_dir }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(installed.status(), StatusCode::OK);
        let ins_body: BrowserExtensionResponse = serde_json::from_slice(
            &axum::body::to_bytes(installed.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let ext_id = ins_body.extension.id.clone();
        assert_eq!(ins_body.extension.name, "Router Ext");
        assert_eq!(ins_body.extension.unpacked, Some(true));
        assert!(ins_body.extension.enabled);
        assert!(!ins_body.extension.pinned);

        // List via /api sees the registered extension
        let api_list = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/browser/extensions")
                    .header("authorization", "Bearer ext-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(api_list.status(), StatusCode::OK);
        let api_list_body: BrowserExtensionsResponse = serde_json::from_slice(
            &axum::body::to_bytes(api_list.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(api_list_body.extensions.len(), 1);

        // Pin -> Unpin -> Disable -> Enable via /api and /v1
        for (method, uri, expected_enabled, expected_pinned) in [
            ("POST", format!("/api/browser/extensions/{ext_id}/pin"), true, true),
            ("POST", format!("/v1/browser/extensions/{ext_id}/unpin"), true, false),
            ("POST", format!("/api/browser/extensions/{ext_id}/disable"), false, false),
            ("POST", format!("/v1/browser/extensions/{ext_id}/enable"), true, false),
        ] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .header("authorization", "Bearer ext-secret")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let parsed: BrowserExtensionResponse = serde_json::from_slice(
                &axum::body::to_bytes(res.into_body(), 1024 * 1024)
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(parsed.extension.enabled, expected_enabled);
            assert_eq!(parsed.extension.pinned, expected_pinned);
        }

        // Update manifest and reload
        std::fs::write(
            ext_dir.join("manifest.json"),
            serde_json::json!({
                "manifest_version": 3,
                "name": "Router Ext Reloaded",
                "version": "1.1.0"
            })
            .to_string(),
        )
        .unwrap();
        let reloaded = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/browser/extensions/{ext_id}/reload"))
                    .header("authorization", "Bearer ext-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reloaded.status(), StatusCode::OK);
        let rel_body: BrowserExtensionResponse = serde_json::from_slice(
            &axum::body::to_bytes(reloaded.into_body(), 1024 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(rel_body.extension.name, "Router Ext Reloaded");
        assert_eq!(rel_body.extension.version, "1.1.0");

        // Unknown ID returns 404
        let missing = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/browser/extensions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/enable")
                    .header("authorization", "Bearer ext-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        // Uninstall removes registration without deleting user's unpacked dir
        let removed = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/browser/extensions/{ext_id}"))
                    .header("authorization", "Bearer ext-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(removed.status(), StatusCode::OK);
        assert!(ext_dir.join("manifest.json").is_file());
    }

    #[tokio::test]
    async fn browser_automation_routes_enforce_loopback_and_persist_settings() {
        let (tmp, app) = test_app(Some("auto-secret"));
        let mock_bin = tmp.path().join("mock-alohajet-bin");
        std::fs::write(&mock_bin, "#!/bin/sh\necho \"alohajet 0.4.4\"\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&mock_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        // Build router with explicit override executable to stay 100% offline.
        let data_dir = tmp.path().to_path_buf();
        let config = CoreConfig {
            data_dir: data_dir.clone(),
            data_parent_dir: data_dir.clone(),
            search_db_path: data_dir.join(".cabinet-state/search-index.db"),
            bearer_token: Some("auto-secret".into()),
            host: "127.0.0.1".into(),
            port: 0,
            watch: false,
            static_dir: None,
        };
        let db = CabinetDb::open_in_memory().unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let tree = TreeCache::new(data_dir.clone());
        let events = EventBus::new(32);
        let pty = PtyManager::new(data_dir.clone(), events.clone());
        let runner = AgentRunner::new(data_dir.clone(), events.clone());
        let scheduler = JobScheduler::new(events.clone()).with_runner(runner.clone());
        let rss = RssManager::new(config.data_dir.clone());
        let chromium = ChromiumHostManager::from_env(&config.data_parent_dir);
        let browser_extensions = ExtensionManager::new(data_dir.join(".cabinet-state/browser"));
        let alohajet_manager = cabinet_core::automation::AlohaJetManager::with_paths(
            "darwin".into(),
            "arm64".into(),
            data_dir.join(".cabinet-state/browser/alohajet/0.4.4"),
            data_dir.join(".devin/browser-automation.json"),
            Some(mock_bin),
            None,
        );
        let browser_automation = automation_service::BrowserAutomationService::new(
            alohajet_manager,
            chromium.clone(),
            data_dir.clone(),
            search.clone(),
            tree.clone(),
            events.clone(),
        );
        let cfg = Arc::new(config);
        let ai_manager = AiManager::new(cfg.clone(), db.clone(), events.clone());
        let analysis = AnalysisOrchestrator::new(data_dir, db.clone(), search.clone(), events.clone());
        drop(app);
        let app = build_router(AppState {
            config: cfg,
            ai_manager,
            analysis,
            auth: KbAuthGate::new(),
            browser_automation,
            browser_extensions,
            browser_runs: AutomationRunRegistry::new(),
            workspace_write_lock: Arc::new(std::sync::Mutex::new(())),
            sessions_write_lock: Arc::new(std::sync::Mutex::new(())),
            chromium,
            db,
            search,
            tree,
            pty,
            runner,
            scheduler,
            rss,
            events,
            watcher: Arc::new(FileWatcherHandle::disabled()),
            started_at: Instant::now(),
        });

        // Default status has enabled=false
        for uri in ["/api/browser/automation/status", "/browser/automation/status", "/v1/browser/automation/status"] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header("authorization", "Bearer auto-secret")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{uri}");
            let st: BrowserAutomationStatus = serde_json::from_slice(
                &axum::body::to_bytes(res.into_body(), 1024 * 1024).await.unwrap(),
            )
            .unwrap();
            assert!(!st.enabled);
            assert!(st.installed);
            assert_eq!(st.source.as_deref(), Some("override"));
        }

        // Remote origin rejected with 403 across all automation route families
        for uri in ["/api/browser/automation/status", "/browser/automation/status", "/v1/browser/automation/status"] {
            let forbidden = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header("authorization", "Bearer auto-secret")
                        .header("x-cabinet-client-origin", "https://lan-peer.local:3000")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(forbidden.status(), StatusCode::FORBIDDEN, "{uri}");
        }

        // Enable settings + read tools + register context + release via /v1, /api, /browser
        let updated = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/automation/settings")
                    .header("authorization", "Bearer auto-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "enabled": true,
                            "maxObservationTokens": 12000,
                            "compactTools": true
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(updated.status(), StatusCode::OK);
        let upd_body: UpdateBrowserAutomationSettingsResponse = serde_json::from_slice(
            &axum::body::to_bytes(updated.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert!(upd_body.settings.enabled);
        assert!(upd_body.status.enabled);
        assert_eq!(upd_body.settings.max_observation_tokens, 12000);

        let tools_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/browser/automation/tools")
                    .header("authorization", "Bearer auto-secret")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(tools_res.status(), StatusCode::OK);
        let tools_body: BrowserAutomationToolsResponse = serde_json::from_slice(
            &axum::body::to_bytes(tools_res.into_body(), 1024 * 1024).await.unwrap(),
        )
        .unwrap();
        assert_eq!(tools_body.tools.len(), 12);

        let ctx_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/browser/automation/context")
                    .header("authorization", "Bearer auto-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "runId": "run-router-1",
                            "agentSlug": "researcher",
                            "cabinetPath": "research"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ctx_res.status(), StatusCode::OK);

        let rel_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/browser/automation/release")
                    .header("authorization", "Bearer auto-secret")
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::json!({ "runId": "run-router-1" }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(rel_res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn static_spa_fallback_returns_404_for_missing_assets_and_html_for_client_routes() {
        let spa_tmp = TempDir::new().unwrap();
        std::fs::create_dir_all(spa_tmp.path().join("assets")).unwrap();
        std::fs::write(
            spa_tmp.path().join("index.html"),
            "<!doctype html><html><body>Cabinet SPA</body></html>",
        )
        .unwrap();
        std::fs::write(
            spa_tmp.path().join("assets").join("present.js"),
            "console.log('ok');",
        )
        .unwrap();

        let (_tmp, state) = test_state_with_static_dir(None, Some(spa_tmp.path().to_path_buf()));
        let app = build_router(state);

        let root_res = app
            .clone()
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(root_res.status(), StatusCode::OK);
        assert_eq!(
            root_res.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );

        let client_route = app
            .clone()
            .oneshot(Request::builder().uri("/tasks").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(client_route.status(), StatusCode::OK);
        assert_eq!(
            client_route.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );

        let clean_file_route = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/room/notes/data.csv")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(clean_file_route.status(), StatusCode::OK);
        assert_eq!(
            clean_file_route
                .headers()
                .get(header::CONTENT_TYPE)
                .unwrap(),
            "text/html; charset=utf-8"
        );

        let present_asset = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/assets/present.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(present_asset.status(), StatusCode::OK);

        let missing_chunk = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/assets/missing-chunk.js")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing_chunk.status(), StatusCode::NOT_FOUND);

        let missing_ext = app
            .oneshot(
                Request::builder()
                    .uri("/favicon.ico")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing_ext.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn browser_workspace_routes_enforce_generation_corruption_and_atomic_write() {
        let (_tmp, state) = test_state_with_static_dir(None, None);
        let data_dir = state.config.data_dir.clone();
        let room_cfg_dir = data_dir.join("research/.agents/.config");
        std::fs::create_dir_all(&room_cfg_dir).unwrap();
        std::fs::write(data_dir.join("research/.cabinet"), "name: Research\n").unwrap();

        let app = build_router(state);
        let ws_path = room_cfg_dir.join("browser-workspace.json");

        // 1. Missing workspace returns clean generation 0 without creating file
        let res_empty = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/browser/workspace?room=research")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res_empty.status(), StatusCode::OK);
        let empty_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(res_empty.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(empty_json["generation"], 0);
        assert!(empty_json.get("corrupted").is_none());

        // 2. First PUT bumps generation to 1 and strips tabId/private/agentOwned while keeping future fields & duplicates
        let first_body = serde_json::json!({
            "version": 1,
            "futureRoot": "keep",
            "favorites": [],
            "folders": [],
            "openTabs": [
                { "id": "a", "url": "https://same.example/p", "title": "One", "tabId": "TMP1", "extra": 1 },
                { "id": "b", "url": "https://same.example/p", "title": "Two", "extra": 2 },
                { "id": "p", "url": "https://secret.example", "private": true },
                { "id": "g", "url": "https://agent.example", "agentOwned": true }
            ],
            "lastActiveUrl": "https://same.example/p"
        });
        let put1 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/api/browser/workspace?room=research")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(first_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(put1.status(), StatusCode::OK);
        let put1_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(put1.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(put1_json["generation"], 1);
        assert_eq!(put1_json["workspace"]["openTabs"].as_array().unwrap().len(), 2);
        assert_eq!(put1_json["workspace"]["futureRoot"], "keep");

        // 3. Stale expectedGeneration=0 is rejected with 409 Conflict and preserves generation 1 on disk
        let stale_put = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/api/browser/workspace?room=research")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(serde_json::json!({
                        "version": 1,
                        "expectedGeneration": 0,
                        "favorites": [],
                        "folders": [],
                        "openTabs": [],
                        "lastActiveUrl": null
                    }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stale_put.status(), StatusCode::CONFLICT);
        let on_disk_after_stale: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&ws_path).unwrap()).unwrap();
        assert_eq!(on_disk_after_stale["generation"], 1);
        assert_eq!(on_disk_after_stale["openTabs"].as_array().unwrap().len(), 2);

        // 4. Malformed JSON returns corrupted=true on GET and refuses non-recovery PUT with 409
        std::fs::write(&ws_path, b"{corrupt-json").unwrap();
        let corrupt_get = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/browser/workspace?room=research")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(corrupt_get.status(), StatusCode::OK);
        let corrupt_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(corrupt_get.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(corrupt_json["corrupted"], true);
        assert_eq!(corrupt_json["recoveryAvailable"], true);

        let blocked_put = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/api/browser/workspace?room=research")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(serde_json::json!({ "version": 1, "favorites": [], "folders": [], "openTabs": [] }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(blocked_put.status(), StatusCode::CONFLICT);
        assert_eq!(std::fs::read_to_string(&ws_path).unwrap(), "{corrupt-json");

        // 5. Explicit ?recover=1 backs up corrupted bytes and restores cleanly
        let recover_put = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/api/browser/workspace?room=research&recover=1")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(serde_json::json!({ "version": 1, "favorites": [], "folders": [], "openTabs": [] }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(recover_put.status(), StatusCode::OK);
        let has_backup = std::fs::read_dir(&room_cfg_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().starts_with("browser-workspace.json.corrupt-"));
        assert!(has_backup, "expected .corrupt-* backup file on recovery");
    }

    #[tokio::test]
    async fn research_sessions_routes_enforce_default_off_privacy_corruption_and_retention() {
        let (_tmp, state) = test_state(None);
        let room_dir = state.config.data_dir.join("study");
        let room_cfg = room_dir.join(".agents").join(".config");
        std::fs::create_dir_all(&room_cfg).unwrap();
        let app = build_router(state.clone());

        // 1. Default settings are OFF across all booleans
        let st_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/browser/sessions/settings")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(st_res.status(), StatusCode::OK);
        let st_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(st_res.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(st_json["enabled"], false);
        assert_eq!(st_json["autoSnapshotsEnabled"], false);
        assert_eq!(st_json["graphIngestionEnabled"], false);

        // 2. Saving while disabled returns 403 and creates no file
        let denied = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions?room=study")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "name": "Should fail",
                            "items": [{ "url": "https://example.com" }]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let sessions_path = room_cfg.join("browser-sessions.json");
        assert!(!sessions_path.exists());

        // 3. Enable capture with maxSnapshotsPerRoom=2
        let enable_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions/settings")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({ "enabled": true, "maxSnapshotsPerRoom": 2 }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(enable_res.status(), StatusCode::OK);

        // 4. Private session refused and leaves no file
        let priv_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions?room=study")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "name": "Private",
                            "privateSession": true,
                            "items": [{ "url": "https://example.com/private" }]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(priv_res.status(), StatusCode::BAD_REQUEST);
        assert!(!sessions_path.exists());

        // 5. Save snapshot sanitizing URL & excluding private/agent items
        let save_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions?room=study")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "name": "Batch 1",
                            "activeItemId": "i1",
                            "items": [
                                { "id": "i1", "url": "https://example.com/doc?token=abc&page=2#sec", "title": "Doc" },
                                { "id": "i2", "url": "https://secret.test", "private": true },
                                { "id": "i3", "url": "https://agent.test", "agentOwned": true }
                            ]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(save_res.status(), StatusCode::OK);
        let save_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(save_res.into_body(), usize::MAX).await.unwrap()).unwrap();
        let snap_id = save_json["snapshot"]["id"].as_str().unwrap().to_string();
        assert_eq!(save_json["snapshot"]["items"].as_array().unwrap().len(), 1);
        assert_eq!(
            save_json["snapshot"]["items"][0]["url"],
            "https://example.com/doc?page=2"
        );
        assert_eq!(save_json["excludedCount"], 2);

        // 6. Preview marks reactivatesAgents=false and leaves AutomationRunRegistry empty
        let prev_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/browser/sessions/{snap_id}/preview?room=study"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({ "openUrls": ["https://example.com/doc?page=2"] }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(prev_res.status(), StatusCode::OK);
        let prev_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(prev_res.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(prev_json["reactivatesAgents"], false);
        assert_eq!(prev_json["items"][0]["alreadyOpen"], true);
        assert!(state.browser_runs.list().is_empty());

        // 7. Disabling capture blocks new saves but leaves manual DELETE available
        let _ = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions/settings")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(serde_json::json!({ "enabled": false }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let del_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/browser/sessions/{snap_id}?room=study"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(del_res.status(), StatusCode::OK);

        // 8. Re-enable and verify corruption 409 + ?recover=1 backup
        let _ = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions/settings")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(serde_json::json!({ "enabled": true }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        std::fs::write(&sessions_path, b"{corrupt").unwrap();
        let get_corrupt = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/browser/sessions?room=study")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let get_json: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(get_corrupt.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(get_json["corrupted"], true);

        let blocked = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions?room=study")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({ "name": "New", "items": [{ "url": "https://example.com" }] }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(blocked.status(), StatusCode::CONFLICT);
        assert_eq!(std::fs::read_to_string(&sessions_path).unwrap(), "{corrupt");

        let recovered = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/browser/sessions?room=study&recover=1")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        serde_json::json!({ "name": "Recovered", "items": [{ "url": "https://example.com" }] }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(recovered.status(), StatusCode::OK);
        let has_backup = std::fs::read_dir(&room_cfg)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().starts_with("browser-sessions.json.corrupt-"));
        assert!(has_backup, "expected .corrupt-* backup for sessions");
    }
}
