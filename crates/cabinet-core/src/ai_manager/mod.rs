pub mod catalog;
pub mod gateway;
pub mod hardware;
pub mod secrets;
pub mod security;
pub mod selector;
pub mod types;
pub mod usage;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::config::CoreConfig;
use crate::db::CabinetDb;
use crate::error::{CoreError, CoreResult};
use crate::events::EventBus;

pub use types::*;

#[derive(Clone)]
pub struct AiManager {
    config: Arc<CoreConfig>,
    db: CabinetDb,
    events: EventBus,
    catalog_cache: Arc<Mutex<Option<CatalogResponse>>>,
}

impl AiManager {
    pub fn new(config: Arc<CoreConfig>, db: CabinetDb, events: EventBus) -> Self {
        Self {
            config,
            db,
            events,
            catalog_cache: Arc::new(Mutex::new(None)),
        }
    }

    fn data_dir(&self) -> &Path {
        &self.config.data_dir
    }

    fn config_path(&self) -> PathBuf {
        self.data_dir()
            .join(".agents")
            .join(".config")
            .join("ai-manager.json")
    }

    pub fn read_config(&self) -> AiManagerConfigFile {
        let path = self.config_path();
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<AiManagerConfigFile>(&raw) {
                return parsed;
            }
        }
        AiManagerConfigFile::default()
    }

    pub fn write_config(&self, cfg: &AiManagerConfigFile) -> CoreResult<AiManagerConfigFile> {
        let path = self.config_path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension("json.tmp");
        let body = serde_json::to_string_pretty(cfg)
            .map_err(|e| CoreError::Internal(format!("Failed to serialize ai-manager.json: {e}")))?;
        fs::write(&tmp, body)?;
        fs::rename(&tmp, &path)?;
        self.invalidate_catalog_cache();
        self.events.publish("ai_manager", "config:updated", None);
        Ok(cfg.clone())
    }

    pub fn invalidate_catalog_cache(&self) {
        if let Ok(mut guard) = self.catalog_cache.lock() {
            *guard = None;
        }
    }

    // ===== Priority 1: Catalog & Providers =====

    pub fn get_catalog(&self, force_refresh: bool) -> CoreResult<CatalogResponse> {
        let cfg = self.read_config();
        if !force_refresh {
            if let Ok(guard) = self.catalog_cache.lock() {
                if let Some(ref cached) = *guard {
                    return Ok(cached.clone());
                }
            }
            let base = catalog::read_cached_catalog(self.data_dir());
            let hydrated = catalog::hydrate_catalog(self.data_dir(), &cfg, base);
            if let Ok(mut guard) = self.catalog_cache.lock() {
                *guard = Some(hydrated.clone());
            }
            return Ok(hydrated);
        }

        let refreshed = catalog::refresh_catalog_live(self.data_dir(), &cfg)?;
        if let Ok(mut guard) = self.catalog_cache.lock() {
            *guard = Some(refreshed.clone());
        }
        self.events.publish("ai_manager", "catalog:refreshed", None);
        Ok(refreshed)
    }

    pub fn upsert_api_provider(&self, req: &UpsertApiProviderRequest) -> CoreResult<AiProviderConfig> {
        let id = req.id.trim().to_ascii_lowercase();
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(CoreError::InvalidPath(
                "Provider id must contain only lowercase letters, digits, `-`, or `_`".into(),
            ));
        }
        let env_var = req.api_key_env_var.clone().or_else(|| {
            if req.api_key.is_some() {
                Some(format!(
                    "{}_API_KEY",
                    id.to_ascii_uppercase().replace('-', "_")
                ))
            } else {
                None
            }
        });

        if let (Some(key_name), Some(secret_val)) = (
            env_var.as_deref(),
            req.api_key.as_deref().filter(|v| !v.trim().is_empty()),
        ) {
            secrets::set_secret(self.data_dir(), key_name, secret_val)?;
        }

        let mut cfg = self.read_config();
        let entry = AiProviderConfig {
            id: id.clone(),
            name: req.name.trim().to_string(),
            execution_kind: req
                .execution_kind
                .clone()
                .unwrap_or(ExecutionKind::HttpApi),
            protocol: req.protocol.clone(),
            api_base_url: Some(req.api_base_url.trim().to_string()),
            api_key_env_var: env_var,
            docs_url: None,
            data_policy: req.data_policy.clone(),
            supports_quota_sync: id == "openrouter" || id == "openai-api" || id == "anthropic-api",
            enabled: req.enabled,
            configured: true,
            reachable: false,
            model_count: None,
            is_custom: true,
        };

        if let Some(existing) = cfg.custom_providers.iter_mut().find(|p| p.id == id) {
            *existing = entry.clone();
        } else {
            cfg.custom_providers.push(entry.clone());
        }

        if req.enabled {
            cfg.disabled_provider_ids.retain(|d| d != &id);
        } else if !cfg.disabled_provider_ids.iter().any(|d| d == &id) {
            cfg.disabled_provider_ids.push(id.clone());
        }

        self.write_config(&cfg)?;
        let cat = self.get_catalog(false)?;
        Ok(cat
            .providers
            .into_iter()
            .find(|p| p.id == id)
            .unwrap_or(entry))
    }

    pub fn set_provider_enabled(&self, provider_id: &str, enabled: bool) -> CoreResult<AiManagerConfigFile> {
        let mut cfg = self.read_config();
        if enabled {
            cfg.disabled_provider_ids.retain(|d| d != provider_id);
        } else if !cfg.disabled_provider_ids.iter().any(|d| d == provider_id) {
            cfg.disabled_provider_ids.push(provider_id.to_string());
        }
        self.write_config(&cfg)
    }

    pub fn test_provider(&self, provider_id: &str) -> CoreResult<TestProviderResponse> {
        let cat = self.get_catalog(false)?;
        let provider = cat
            .providers
            .iter()
            .find(|p| p.id == provider_id)
            .ok_or_else(|| CoreError::NotFound(format!("Unknown provider: {provider_id}")))?;
        Ok(gateway::test_provider_connection(self.data_dir(), provider))
    }

    // ===== Priority 2: Hardware Compatibility =====

    pub fn list_hardware_profiles(&self) -> CoreResult<Vec<HardwareProfile>> {
        hardware::list_hardware_profiles(&self.db)
    }

    pub fn register_hardware_profile(
        &self,
        req: &RegisterHardwareProfileRequest,
    ) -> CoreResult<HardwareProfile> {
        let profile = hardware::register_hardware_profile(&self.db, req)?;
        self.events.publish("ai_manager", "hardware:profile_added", Some(profile.id.clone()));
        Ok(profile)
    }

    pub fn delete_hardware_profile(&self, id: &str) -> CoreResult<bool> {
        hardware::delete_hardware_profile(&self.db, id)
    }

    pub fn get_hardware_fit(
        &self,
        profile_id: &str,
        context_length: u64,
    ) -> CoreResult<HardwareFitResponse> {
        let cat = self.get_catalog(false)?;
        hardware::build_hardware_fit(&self.db, &cat.models, profile_id, context_length)
    }

    pub fn run_benchmark(&self, req: &HardwareBenchmarkRequest) -> CoreResult<HardwareBenchmarkRecord> {
        hardware::run_local_benchmark(&self.db, req)
    }

    // ===== Priority 3: Security, Secrets & Trust =====

    pub fn get_security_posture(&self) -> CoreResult<SecurityPostureSummary> {
        let cfg = self.read_config();
        security::build_security_posture(self.data_dir(), &self.db, &cfg.security_policy)
    }

    pub fn update_security_policy(
        &self,
        req: &UpdateSecurityPolicyRequest,
    ) -> CoreResult<SecurityPolicy> {
        let mut cfg = self.read_config();
        if let Some(mode) = &req.default_mode {
            cfg.security_policy.default_mode = mode.clone();
        }
        if let Some(approved) = &req.approved_provider_ids {
            cfg.security_policy.approved_provider_ids = approved.clone();
        }
        if let Some(overrides) = &req.room_overrides {
            cfg.security_policy.room_overrides = overrides.clone();
        }
        if let Some(v) = req.enforce_loopback_local_runtimes {
            cfg.security_policy.enforce_loopback_local_runtimes = v;
        }
        if let Some(v) = req.block_unscanned_pickle {
            cfg.security_policy.block_unscanned_pickle = v;
        }
        if let Some(v) = req.least_privilege_cli_env {
            cfg.security_policy.least_privilege_cli_env = v;
        }
        let saved = self.write_config(&cfg)?;
        Ok(saved.security_policy)
    }

    pub fn list_credentials(&self) -> Vec<CredentialEntry> {
        secrets::list_credentials(self.data_dir())
    }

    pub fn set_credential(&self, req: &SetCredentialRequest) -> CoreResult<CredentialEntry> {
        let entry = secrets::set_secret(self.data_dir(), &req.key, &req.value)?;
        self.invalidate_catalog_cache();
        self.events.publish("ai_manager", "credentials:updated", Some(entry.key.clone()));
        Ok(entry)
    }

    pub fn delete_credential(&self, key: &str) -> CoreResult<()> {
        secrets::delete_secret(self.data_dir(), key)?;
        self.invalidate_catalog_cache();
        self.events.publish("ai_manager", "credentials:deleted", Some(key.to_string()));
        Ok(())
    }

    pub fn scan_artifact(&self, req: &ArtifactScanRequest) -> CoreResult<ArtifactScanResult> {
        let res = security::scan_model_artifact(self.data_dir(), &self.db, req)?;
        self.events.publish("ai_manager", "security:artifact_scanned", Some(res.id.clone()));
        Ok(res)
    }

    pub fn run_garak(&self, req: &GarakProbeRequest) -> GarakProbeResult {
        security::run_garak_probe(req)
    }

    // ===== Priority 4: Usage & Quotas =====

    pub fn record_usage(&self, req: &RecordUsageRequest) -> CoreResult<AiUsageRecord> {
        let cat = self.get_catalog(false)?;
        usage::record_usage(&self.db, &self.events, &cat.models, req)
    }

    pub fn usage_summary(&self, range: &str) -> CoreResult<UsageSummaryResponse> {
        usage::usage_summary(&self.db, range)
    }

    pub fn list_usage_records(
        &self,
        provider_id: Option<&str>,
        agent_slug: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<AiUsageRecord>> {
        usage::list_usage_records(&self.db, None, provider_id, agent_slug, limit)
    }

    pub fn list_quotas(&self) -> CoreResult<Vec<ProviderQuotaSnapshot>> {
        usage::list_provider_quotas(&self.db)
    }

    pub fn sync_quotas(&self) -> CoreResult<Vec<ProviderQuotaSnapshot>> {
        usage::sync_provider_quotas(self.data_dir(), &self.db, &self.events)
    }

    // ===== Priority 5: Unified Gateway & Fallbacks =====

    pub fn gateway_complete(
        &self,
        req: &GatewayCompleteRequest,
    ) -> CoreResult<GatewayCompleteResponse> {
        let cfg = self.read_config();
        let cat = self.get_catalog(false)?;
        gateway::execute_gateway_completion(
            self.data_dir(),
            &self.db,
            &self.events,
            &cfg,
            &cat.providers,
            &cat.models,
            req,
        )
    }

    pub fn get_fallbacks(&self) -> Vec<FallbackChain> {
        self.read_config().fallback_chains
    }

    pub fn update_fallbacks(&self, req: &UpdateFallbacksRequest) -> CoreResult<Vec<FallbackChain>> {
        let mut cfg = self.read_config();
        cfg.fallback_chains = req.chains.clone();
        self.write_config(&cfg)?;
        Ok(cfg.fallback_chains)
    }

    // ===== Priority 6: Intelligent Selection =====

    pub fn recommend(&self, req: &ModelRecommendationRequest) -> CoreResult<ModelRecommendationResponse> {
        let cfg = self.read_config();
        let cat = self.get_catalog(false)?;
        let profile_id = req.hardware_profile_id.as_deref().unwrap_or("local");
        let profiles = hardware::list_hardware_profiles(&self.db)?;
        let profile = profiles
            .into_iter()
            .find(|p| p.id == profile_id)
            .unwrap_or_else(hardware::detect_local_hardware);
        let benchmarks = hardware::list_benchmarks(&self.db, &profile.id)?;
        Ok(selector::recommend_models(
            &self.db,
            &cfg,
            &cat.models,
            &profile,
            &benchmarks,
            req,
        ))
    }

    // ===== Priority 7: Budgets, Alerts & Overview =====

    pub fn list_budgets(&self) -> CoreResult<Vec<BudgetPolicy>> {
        usage::list_budget_policies(&self.db)
    }

    pub fn upsert_budget(&self, req: &UpsertBudgetPolicyRequest) -> CoreResult<BudgetPolicy> {
        let saved = usage::upsert_budget_policy(&self.db, req)?;
        let _ = usage::evaluate_budgets_and_alerts(&self.db, &self.events);
        self.events.publish("ai_manager", "budget:updated", Some(saved.id.clone()));
        Ok(saved)
    }

    pub fn delete_budget(&self, id: &str) -> CoreResult<bool> {
        usage::delete_budget_policy(&self.db, id)
    }

    pub fn list_alerts(&self, limit: usize) -> CoreResult<Vec<AlertEvent>> {
        usage::list_alerts(&self.db, limit)
    }

    pub fn acknowledge_alert(&self, id: &str) -> CoreResult<bool> {
        usage::acknowledge_alert(&self.db, id)
    }

    pub fn overview(&self) -> CoreResult<AiManagerOverview> {
        let cfg = self.read_config();
        let cat = self.get_catalog(false)?;
        let monthly = usage::usage_summary(&self.db, "month")?;
        let alerts = usage::list_alerts(&self.db, 100)?;
        let local_hw = hardware::detect_local_hardware();
        let runtimes = hardware::probe_local_runtimes();
        let ready_providers_count = cat
            .providers
            .iter()
            .filter(|p| p.enabled && p.reachable)
            .count();

        Ok(AiManagerOverview {
            privacy_mode: cfg.security_policy.default_mode,
            selection_preset: cfg
                .selection_preset
                .unwrap_or(SelectionPreset::Balanced),
            auto_select_enabled: cfg.auto_select_enabled,
            catalog_models_count: cat.models.len(),
            ready_providers_count,
            local_runtimes_running: runtimes.iter().filter(|r| r.running).count(),
            monthly_tokens: monthly.total_tokens,
            monthly_estimated_cost_usd: monthly.total_estimated_cost_usd,
            unacknowledged_alerts: alerts.iter().filter(|a| !a.acknowledged).count(),
            secret_store: secrets::secret_store_status(self.data_dir()),
            local_hardware: local_hw,
        })
    }
}
