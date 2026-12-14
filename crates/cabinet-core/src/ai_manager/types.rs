use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

// ===== Priority 1: Provider & Model Discovery =====

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionKind {
    Cli,
    HttpApi,
    LocalRuntime,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BillingTier {
    FreeTier,
    Prepaid,
    PayAsYouGo,
    Subscription,
    Local,
    Unknown,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilities {
    #[serde(default)]
    pub text: bool,
    #[serde(default)]
    pub vision: bool,
    #[serde(default)]
    pub audio: bool,
    #[serde(default)]
    pub tools: bool,
    #[serde(default)]
    pub structured_output: bool,
    #[serde(default)]
    pub reasoning: bool,
    #[serde(default)]
    pub embeddings: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelPricing {
    #[serde(default)]
    pub input_per_1m: f64,
    #[serde(default)]
    pub output_per_1m: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_per_1m: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelDeployment {
    pub id: String,
    pub provider_id: String,
    pub upstream_model_id: String,
    pub execution_kind: ExecutionKind,
    pub billing_tier: BillingTier,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing: Option<ModelPricing>,
    #[serde(default)]
    pub verified_on_account: bool,
    #[serde(default)]
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_policy: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalModel {
    pub id: String,
    pub name: String,
    pub family: String,
    pub vendor: String,
    pub license: String,
    #[serde(default)]
    pub open_weight: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameter_billions: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_layers: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kv_heads: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_dim: Option<u32>,
    pub context_window: u64,
    #[serde(default)]
    pub max_output_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_format: Option<String>,
    pub capabilities: ModelCapabilities,
    pub deployments: Vec<ModelDeployment>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderConfig {
    pub id: String,
    pub name: String,
    pub execution_kind: ExecutionKind,
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env_var: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_policy: Option<String>,
    #[serde(default)]
    pub supports_quota_sync: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub configured: bool,
    #[serde(default)]
    pub reachable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_count: Option<usize>,
    #[serde(default)]
    pub is_custom: bool,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpsertApiProviderRequest {
    pub id: String,
    pub name: String,
    #[serde(default = "default_openai_protocol")]
    pub protocol: String,
    pub api_base_url: String,
    #[serde(default)]
    pub api_key_env_var: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub execution_kind: Option<ExecutionKind>,
    #[serde(default)]
    pub data_policy: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CatalogResponse {
    pub source: String,
    pub synced_at: String,
    pub offline_fallback: bool,
    pub providers: Vec<AiProviderConfig>,
    pub models: Vec<CanonicalModel>,
}

// ===== Priority 2: Hardware Compatibility =====

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FitStatus {
    CannotRun,
    CanRun,
    Recommended,
    Benchmarked,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HardwareProfile {
    pub id: String,
    pub name: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    pub os: String,
    pub arch: String,
    pub cpu_model: String,
    pub cpu_cores: u32,
    pub total_ram_bytes: u64,
    pub available_ram_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_vendor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu_vram_bytes: Option<u64>,
    pub unified_memory: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_bandwidth_gbps: Option<f64>,
    pub backends: Vec<String>,
    pub last_probed_at: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterHardwareProfileRequest {
    pub name: String,
    /// `remote_llmfit` or `manual`.
    #[serde(default = "default_remote_source")]
    pub source: String,
    #[serde(default)]
    pub endpoint_url: Option<String>,
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub arch: Option<String>,
    #[serde(default)]
    pub cpu_model: Option<String>,
    #[serde(default)]
    pub cpu_cores: Option<u32>,
    #[serde(default)]
    pub total_ram_gb: Option<f64>,
    #[serde(default)]
    pub gpu_name: Option<String>,
    #[serde(default)]
    pub gpu_vram_gb: Option<f64>,
    #[serde(default)]
    pub unified_memory: Option<bool>,
    #[serde(default)]
    pub memory_bandwidth_gbps: Option<f64>,
    #[serde(default)]
    pub backends: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelFitAssessment {
    pub model_id: String,
    pub model_name: String,
    pub profile_id: String,
    pub status: FitStatus,
    pub recommended_quantization: String,
    pub context_length: u64,
    pub estimated_weights_gb: f64,
    pub estimated_kv_cache_gb: f64,
    pub estimated_total_memory_gb: f64,
    pub available_memory_gb: f64,
    pub estimated_toks_per_sec: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub benchmarked_toks_per_sec: Option<f64>,
    pub rationale: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeStatus {
    pub id: String,
    pub name: String,
    pub endpoint_url: String,
    pub running: bool,
    pub loopback_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub installed_models: Vec<String>,
    pub loaded_models: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HardwareFitResponse {
    pub profile: HardwareProfile,
    pub context_length: u64,
    pub llmfit_cli_installed: bool,
    pub runtimes: Vec<LocalRuntimeStatus>,
    pub assessments: Vec<ModelFitAssessment>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HardwareBenchmarkRequest {
    #[serde(default = "default_local_profile_id")]
    pub profile_id: String,
    pub model_id: String,
    #[serde(default = "default_ollama_runtime")]
    pub runtime: String,
    #[serde(default)]
    pub quantization: Option<String>,
    #[serde(default = "default_benchmark_context")]
    pub context_length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HardwareBenchmarkRecord {
    pub id: String,
    pub profile_id: String,
    pub model_id: String,
    pub runtime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    pub context_length: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_toks_per_sec: Option<f64>,
    pub decode_toks_per_sec: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_bytes: Option<u64>,
    pub created_at: String,
}

// ===== Priority 3: Security, Secrets & Trust =====

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PrivacyRoutingMode {
    LocalOnly,
    ApprovedProviders,
    CloudEnabled,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecurityPolicy {
    pub default_mode: PrivacyRoutingMode,
    pub approved_provider_ids: Vec<String>,
    #[serde(default)]
    pub room_overrides: HashMap<String, PrivacyRoutingMode>,
    #[serde(default = "default_true")]
    pub enforce_loopback_local_runtimes: bool,
    #[serde(default = "default_true")]
    pub block_unscanned_pickle: bool,
    #[serde(default = "default_true")]
    pub least_privilege_cli_env: bool,
}

impl Default for SecurityPolicy {
    fn default() -> Self {
        Self {
            default_mode: PrivacyRoutingMode::CloudEnabled,
            approved_provider_ids: vec![
                "claude-code".into(),
                "codex-cli".into(),
                "gemini-cli".into(),
                "anthropic-api".into(),
                "openai-api".into(),
                "google-ai".into(),
                "openrouter".into(),
                "ollama".into(),
                "mlx-lm".into(),
                "llama-cpp".into(),
            ],
            room_overrides: HashMap::new(),
            enforce_loopback_local_runtimes: true,
            block_unscanned_pickle: true,
            least_privilege_cli_env: true,
        }
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSecurityPolicyRequest {
    #[serde(default)]
    pub default_mode: Option<PrivacyRoutingMode>,
    #[serde(default)]
    pub approved_provider_ids: Option<Vec<String>>,
    #[serde(default)]
    pub room_overrides: Option<HashMap<String, PrivacyRoutingMode>>,
    #[serde(default)]
    pub enforce_loopback_local_runtimes: Option<bool>,
    #[serde(default)]
    pub block_unscanned_pickle: Option<bool>,
    #[serde(default)]
    pub least_privilege_cli_env: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalExposureFinding {
    pub runtime_id: String,
    pub severity: String,
    pub title: String,
    pub detail: String,
    pub remediation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecretStoreStatus {
    pub backend: String,
    pub os_keychain_available: bool,
    pub fallback_env_path: String,
    pub stored_keys_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CredentialEntry {
    pub key: String,
    pub provider_id: Option<String>,
    pub backend: String,
    pub has_value: bool,
    pub last_four: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetCredentialRequest {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub provider_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactScanRequest {
    /// Absolute path or path relative to data dir of a local model artifact (`.safetensors`, `.gguf`, `.pkl`, `.pt`, `.bin`).
    pub path: String,
    /// Optional Sigstore bundle JSON file path (`.sigstore.json` / `.bundle`).
    #[serde(default)]
    pub sigstore_bundle_path: Option<String>,
    /// Also invoke `modelscan` CLI if installed on PATH.
    #[serde(default)]
    pub run_modelscan: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactScanResult {
    pub id: String,
    pub target_key: String,
    pub scanner: String,
    pub format: String,
    /// `clean` | `warning` | `flagged` | `error`
    pub status: String,
    pub sha256: String,
    pub file_size_bytes: u64,
    pub findings: Vec<String>,
    pub provenance_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance_identity: Option<String>,
    pub scanned_at: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GarakProbeRequest {
    pub provider_id: String,
    pub model_id: String,
    #[serde(default)]
    pub probes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GarakProbeResult {
    pub available: bool,
    pub status: String,
    pub command: String,
    pub summary: String,
    pub scanned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SecurityPostureSummary {
    pub policy: SecurityPolicy,
    pub secret_store: SecretStoreStatus,
    pub exposure_findings: Vec<LocalExposureFinding>,
    pub modelscan_installed: bool,
    pub cosign_installed: bool,
    pub garak_installed: bool,
    pub recent_scans: Vec<ArtifactScanResult>,
}

// ===== Priority 4: Usage & Quota Management =====

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuotaVerificationState {
    Verified,
    Estimated,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuotaScope {
    AccountTotal,
    CabinetOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageRecord {
    pub id: String,
    pub provider_id: String,
    pub deployment_id: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cabinet_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_type: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_cost_usd: Option<f64>,
    pub billing_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RecordUsageRequest {
    pub provider_id: String,
    #[serde(default)]
    pub deployment_id: Option<String>,
    pub model_id: String,
    #[serde(default)]
    pub agent_slug: Option<String>,
    #[serde(default)]
    pub cabinet_path: Option<String>,
    #[serde(default)]
    pub task_type: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cached_input_tokens: u64,
    #[serde(default)]
    pub actual_cost_usd: Option<f64>,
    #[serde(default)]
    pub billing_type: Option<String>,
    #[serde(default)]
    pub latency_ms: Option<u64>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub fallback_from: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageGroupRow {
    pub key: String,
    pub label: String,
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    pub total_tokens: u64,
    pub estimated_cost_usd: f64,
    pub actual_cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryResponse {
    pub range: String,
    pub total_requests: u64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cached_tokens: u64,
    pub total_tokens: u64,
    pub total_estimated_cost_usd: f64,
    pub total_actual_cost_usd: f64,
    pub by_provider: Vec<UsageGroupRow>,
    pub by_model: Vec<UsageGroupRow>,
    pub by_agent: Vec<UsageGroupRow>,
    pub by_room: Vec<UsageGroupRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuotaSnapshot {
    pub provider_id: String,
    pub verification_state: QuotaVerificationState,
    pub scope: QuotaScope,
    pub billing_tier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_credits_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_credits_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_credits_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period_reset_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_summary: Option<String>,
    pub synced_at: String,
}

// ===== Priority 5: Unified AI Gateway =====

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FallbackChain {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_profile: Option<String>,
    pub deployment_ids: Vec<String>,
    #[serde(default = "default_true")]
    pub require_capability_match: bool,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFallbacksRequest {
    pub chains: Vec<FallbackChain>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GatewayCompleteRequest {
    pub prompt: String,
    #[serde(default)]
    pub system_prompt: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub task_profile: Option<String>,
    #[serde(default)]
    pub agent_slug: Option<String>,
    #[serde(default)]
    pub cabinet_path: Option<String>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub require_tools: bool,
    #[serde(default)]
    pub require_vision: bool,
    #[serde(default)]
    pub require_structured_output: bool,
    #[serde(default = "default_true")]
    pub allow_fallback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GatewayCompleteResponse {
    pub request_id: String,
    pub provider_id: String,
    pub deployment_id: String,
    pub model_id: String,
    pub content: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_cost_usd: Option<f64>,
    pub latency_ms: u64,
    pub fallback_used: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TestProviderResponse {
    pub provider_id: String,
    pub ok: bool,
    pub latency_ms: u64,
    pub status: String,
    pub message: String,
    pub discovered_models: usize,
}

// ===== Priority 6: Intelligent Model Selection =====

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskProfile {
    QuickClassification,
    DeepResearchWriting,
    CodingAndTools,
    VisionAndDocuments,
    Embeddings,
    PrivateSensitive,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SelectionPreset {
    Balanced,
    LowestCost,
    HighestQuality,
    LocalFirst,
    Fastest,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelRecommendationRequest {
    pub task_profile: TaskProfile,
    #[serde(default)]
    pub preset: Option<SelectionPreset>,
    #[serde(default)]
    pub cabinet_path: Option<String>,
    #[serde(default)]
    pub hardware_profile_id: Option<String>,
    #[serde(default)]
    pub min_context_tokens: Option<u64>,
    #[serde(default)]
    pub require_tools: Option<bool>,
    #[serde(default)]
    pub require_vision: Option<bool>,
    #[serde(default)]
    pub require_structured_output: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelRecommendation {
    pub model_id: String,
    pub model_name: String,
    pub deployment_id: String,
    pub provider_id: String,
    pub execution_kind: ExecutionKind,
    pub score: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_cost_per_1m_input: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardware_fit: Option<FitStatus>,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelRecommendationResponse {
    pub task_profile: TaskProfile,
    pub preset: SelectionPreset,
    pub effective_privacy_mode: PrivacyRoutingMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<ModelRecommendation>,
    pub alternatives: Vec<ModelRecommendation>,
    pub excluded_count: usize,
}

// ===== Priority 7: Budgets, Alerts & Overview =====

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BudgetPolicy {
    pub id: String,
    pub name: String,
    /// `global` | `provider` | `agent` | `room`
    pub scope_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly_limit_usd: Option<f64>,
    pub warning_pct: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub low_credit_threshold_usd: Option<f64>,
    /// `warn` | `pause` | `fallback`
    pub action_on_exhausted: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_deployment_id: Option<String>,
    pub require_confirmation: bool,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpsertBudgetPolicyRequest {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default = "default_global_scope")]
    pub scope_type: String,
    #[serde(default)]
    pub scope_id: Option<String>,
    #[serde(default)]
    pub monthly_limit_usd: Option<f64>,
    #[serde(default = "default_warning_pct")]
    pub warning_pct: u32,
    #[serde(default)]
    pub low_credit_threshold_usd: Option<f64>,
    #[serde(default = "default_warn_action")]
    pub action_on_exhausted: String,
    #[serde(default)]
    pub fallback_deployment_id: Option<String>,
    #[serde(default)]
    pub require_confirmation: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AlertEvent {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    pub severity: String,
    pub title: String,
    pub message: String,
    pub acknowledged: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiManagerConfigFile {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub security_policy: SecurityPolicy,
    #[serde(default)]
    pub custom_providers: Vec<AiProviderConfig>,
    #[serde(default)]
    pub disabled_provider_ids: Vec<String>,
    #[serde(default)]
    pub fallback_chains: Vec<FallbackChain>,
    #[serde(default)]
    pub selection_preset: Option<SelectionPreset>,
    #[serde(default)]
    pub auto_select_enabled: bool,
    #[serde(default)]
    pub task_profile_defaults: HashMap<String, String>,
}

impl Default for AiManagerConfigFile {
    fn default() -> Self {
        Self {
            version: 1,
            security_policy: SecurityPolicy::default(),
            custom_providers: Vec::new(),
            disabled_provider_ids: Vec::new(),
            fallback_chains: Vec::new(),
            selection_preset: Some(SelectionPreset::Balanced),
            auto_select_enabled: false,
            task_profile_defaults: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AiManagerOverview {
    pub privacy_mode: PrivacyRoutingMode,
    pub selection_preset: SelectionPreset,
    pub auto_select_enabled: bool,
    pub catalog_models_count: usize,
    pub ready_providers_count: usize,
    pub local_runtimes_running: usize,
    pub monthly_tokens: u64,
    pub monthly_estimated_cost_usd: f64,
    pub unacknowledged_alerts: usize,
    pub secret_store: SecretStoreStatus,
    pub local_hardware: HardwareProfile,
}

fn default_true() -> bool {
    true
}
fn default_v1() -> u32 {
    1
}
fn default_openai_protocol() -> String {
    "openai_compatible".to_string()
}
fn default_remote_source() -> String {
    "remote_llmfit".to_string()
}
fn default_local_profile_id() -> String {
    "local".to_string()
}
fn default_ollama_runtime() -> String {
    "ollama".to_string()
}
fn default_benchmark_context() -> u64 {
    8192
}
fn default_global_scope() -> String {
    "global".to_string()
}
fn default_warning_pct() -> u32 {
    80
}
fn default_warn_action() -> String {
    "warn".to_string()
}
