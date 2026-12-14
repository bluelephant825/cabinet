use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use chrono::Utc;
use serde::Deserialize;
use serde_json::Value;

use crate::ai_manager::secrets::resolve_secret;
use crate::ai_manager::types::{
    AiManagerConfigFile, AiProviderConfig, BillingTier, CanonicalModel, CatalogResponse,
    ExecutionKind, ModelCapabilities, ModelDeployment, ModelPricing,
};
use crate::error::{CoreError, CoreResult};
use crate::runner::detect_providers;
use crate::ssrf::validate_public_http_url;

/// Embedded MIT-licensed baseline snapshot (from `models.dev` + LiteLLM MIT pricing catalog)
/// so Cabinet works 100% offline on first boot with zero network calls.
const EMBEDDED_SNAPSHOT_JSON: &str =
    include_str!("../../../../assets/ai-catalog/models-dev-snapshot.json");

const MODELS_DEV_API_URL: &str = "https://models.dev/api.json?type=all";
const LITELLM_PRICING_URL: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const OPENROUTER_MODELS_URL: &str = "https://openrouter.ai/api/v1/models";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotFile {
    source: String,
    generated_at: String,
    providers: Vec<SnapshotProvider>,
    models: Vec<CanonicalModel>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotProvider {
    id: String,
    name: String,
    execution_kind: ExecutionKind,
    protocol: String,
    #[serde(default)]
    api_base_url: Option<String>,
    #[serde(default)]
    api_key_env_var: Option<String>,
    #[serde(default)]
    docs_url: Option<String>,
    #[serde(default)]
    data_policy: Option<String>,
    #[serde(default)]
    supports_quota_sync: bool,
}

fn cache_file_path(data_dir: &Path) -> PathBuf {
    data_dir
        .join(".cabinet-state")
        .join("ai-cache")
        .join("catalog.json")
}

pub fn load_offline_snapshot() -> CoreResult<CatalogResponse> {
    let snap: SnapshotFile = serde_json::from_str(EMBEDDED_SNAPSHOT_JSON)
        .map_err(|e| CoreError::Internal(format!("Invalid embedded AI catalog snapshot: {e}")))?;

    let providers = snap
        .providers
        .into_iter()
        .map(|p| AiProviderConfig {
            id: p.id,
            name: p.name,
            execution_kind: p.execution_kind,
            protocol: p.protocol,
            api_base_url: p.api_base_url,
            api_key_env_var: p.api_key_env_var,
            docs_url: p.docs_url,
            data_policy: p.data_policy,
            supports_quota_sync: p.supports_quota_sync,
            enabled: true,
            configured: false,
            reachable: false,
            model_count: None,
            is_custom: false,
        })
        .collect();

    Ok(CatalogResponse {
        source: snap.source,
        synced_at: snap.generated_at,
        offline_fallback: true,
        providers,
        models: snap.models,
    })
}

pub fn read_cached_catalog(data_dir: &Path) -> CatalogResponse {
    let path = cache_file_path(data_dir);
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<CatalogResponse>(&raw) {
            if !parsed.models.is_empty() {
                return parsed;
            }
        }
    }
    load_offline_snapshot().unwrap_or_else(|_| CatalogResponse {
        source: "empty".into(),
        synced_at: Utc::now().to_rfc3339(),
        offline_fallback: true,
        providers: Vec::new(),
        models: Vec::new(),
    })
}

pub fn write_cached_catalog(data_dir: &Path, catalog: &CatalogResponse) -> CoreResult<()> {
    let path = cache_file_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(catalog)
        .map_err(|e| CoreError::Internal(format!("Failed to serialize AI catalog: {e}")))?;
    fs::write(&tmp, body)?;
    fs::rename(&tmp, &path)?;
    Ok(())
}

/// Merge runtime provider state (CLI detection, API credentials, custom providers, Ollama tags)
/// onto the cached or refreshed catalog so availability is always accurate.
pub fn hydrate_catalog(
    data_dir: &Path,
    config: &AiManagerConfigFile,
    mut catalog: CatalogResponse,
) -> CatalogResponse {
    let disabled: HashSet<&str> = config
        .disabled_provider_ids
        .iter()
        .map(String::as_str)
        .collect();

    // Merge custom providers defined by the user
    for custom in &config.custom_providers {
        if let Some(existing) = catalog.providers.iter_mut().find(|p| p.id == custom.id) {
            *existing = custom.clone();
        } else {
            catalog.providers.push(custom.clone());
        }
    }

    // Add CLI providers from native Rust detector (`cabinet_core::runner::detect_providers`)
    let cli_detected = detect_providers();
    let cli_map: HashMap<String, bool> = cli_detected
        .iter()
        .map(|p| {
            let mapped_id = match p.id.as_str() {
                "claude" => "claude-code",
                "codex" => "codex-cli",
                "gemini" => "gemini-cli",
                "cursor" => "cursor-cli",
                "copilot" => "copilot-cli",
                "grok" => "grok-cli",
                other => other,
            };
            (mapped_id.to_string(), p.installed)
        })
        .collect();

    for cli in &cli_detected {
        let mapped_id = match cli.id.as_str() {
            "claude" => "claude-code",
            "codex" => "codex-cli",
            "gemini" => "gemini-cli",
            "cursor" => "cursor-cli",
            "copilot" => "copilot-cli",
            "grok" => "grok-cli",
            other => other,
        };
        if !catalog.providers.iter().any(|p| p.id == mapped_id) {
            catalog.providers.push(AiProviderConfig {
                id: mapped_id.to_string(),
                name: cli.display_name.clone(),
                execution_kind: ExecutionKind::Cli,
                protocol: "cli".to_string(),
                api_base_url: None,
                api_key_env_var: None,
                docs_url: None,
                data_policy: Some("Uses local CLI authentication & provider terms".into()),
                supports_quota_sync: false,
                enabled: !disabled.contains(mapped_id),
                configured: cli.installed,
                reachable: cli.installed,
                model_count: None,
                is_custom: false,
            });
        }
    }

    // Probe local Ollama models quickly (non-blocking short timeout)
    let ollama_tags = probe_ollama_tags();

    // Update provider enabled/configured/reachable flags
    let mut provider_ready: HashMap<String, bool> = HashMap::new();
    let mut provider_policy: HashMap<String, Option<String>> = HashMap::new();
    let mut provider_endpoint: HashMap<String, Option<String>> = HashMap::new();

    for provider in &mut catalog.providers {
        provider.enabled = !disabled.contains(provider.id.as_str());
        match provider.execution_kind {
            ExecutionKind::Cli => {
                let installed = *cli_map.get(&provider.id).unwrap_or(&false);
                provider.configured = installed;
                provider.reachable = installed;
            }
            ExecutionKind::HttpApi => {
                let has_key = provider
                    .api_key_env_var
                    .as_deref()
                    .and_then(|k| resolve_secret(data_dir, k))
                    .is_some();
                provider.configured = has_key;
                provider.reachable = has_key;
            }
            ExecutionKind::LocalRuntime => {
                if provider.id == "ollama" {
                    let running = !ollama_tags.is_empty() || probe_local_http("http://127.0.0.1:11434/api/version");
                    provider.configured = true;
                    provider.reachable = running;
                } else if let Some(base) = provider.api_base_url.as_deref() {
                    let probe_url = format!("{}/models", base.trim_end_matches('/'));
                    let running = probe_local_http(&probe_url);
                    provider.configured = running;
                    provider.reachable = running;
                }
            }
        }
        provider_ready.insert(provider.id.clone(), provider.enabled && provider.reachable);
        provider_policy.insert(provider.id.clone(), provider.data_policy.clone());
        provider_endpoint.insert(provider.id.clone(), provider.api_base_url.clone());
    }

    // Attach dynamically discovered Ollama tags if not already present
    for tag in &ollama_tags {
        let deploy_id = format!("ollama::{tag}");
        let already = catalog
            .models
            .iter()
            .any(|m| m.deployments.iter().any(|d| d.id == deploy_id || d.upstream_model_id == *tag));
        if !already {
            let params_b = infer_params_from_tag(tag);
            catalog.models.push(CanonicalModel {
                id: format!("ollama/{tag}"),
                name: tag.clone(),
                family: tag.split(':').next().unwrap_or(tag).to_string(),
                vendor: "local".to_string(),
                license: "Local Model".to_string(),
                open_weight: true,
                parameter_billions: params_b,
                num_layers: None,
                kv_heads: None,
                head_dim: None,
                context_window: 32768,
                max_output_tokens: 8192,
                artifact_format: Some("gguf".into()),
                capabilities: ModelCapabilities {
                    text: true,
                    vision: tag.contains("vision") || tag.contains("vl") || tag.contains("gemma3"),
                    audio: false,
                    tools: true,
                    structured_output: true,
                    reasoning: tag.contains("r1") || tag.contains("qwen3") || tag.contains("thinking"),
                    embeddings: tag.contains("embed"),
                },
                deployments: vec![ModelDeployment {
                    id: deploy_id,
                    provider_id: "ollama".into(),
                    upstream_model_id: tag.clone(),
                    execution_kind: ExecutionKind::LocalRuntime,
                    billing_tier: BillingTier::Local,
                    pricing: Some(ModelPricing::default()),
                    verified_on_account: true,
                    available: true,
                    endpoint_url: Some("http://127.0.0.1:11434/v1".into()),
                    data_policy: Some("100% local on-device inference".into()),
                }],
            });
        }
    }

    // Count models per provider & hydrate deployment availability
    let mut counts: HashMap<String, usize> = HashMap::new();
    for model in &mut catalog.models {
        for dep in &mut model.deployments {
            let ready = *provider_ready.get(&dep.provider_id).unwrap_or(&false);
            if dep.provider_id == "ollama" {
                let installed = ollama_tags.iter().any(|t| t == &dep.upstream_model_id);
                dep.verified_on_account = installed;
                dep.available = ready && installed;
            } else {
                dep.available = ready;
                if dep.execution_kind == ExecutionKind::HttpApi && ready {
                    dep.verified_on_account = true;
                }
            }
            if dep.data_policy.is_none() {
                dep.data_policy = provider_policy.get(&dep.provider_id).cloned().flatten();
            }
            if dep.endpoint_url.is_none() {
                dep.endpoint_url = provider_endpoint.get(&dep.provider_id).cloned().flatten();
            }
            *counts.entry(dep.provider_id.clone()).or_insert(0) += 1;
        }
    }

    for provider in &mut catalog.providers {
        provider.model_count = Some(*counts.get(&provider.id).unwrap_or(&0));
    }

    catalog
}

/// Fetch live updates from `models.dev` (MIT), LiteLLM MIT pricing catalog, and OpenRouter
/// (when network is available), merging cleanly on top of the offline baseline snapshot.
pub fn refresh_catalog_live(
    data_dir: &Path,
    config: &AiManagerConfigFile,
) -> CoreResult<CatalogResponse> {
    let mut catalog = load_offline_snapshot()?;
    let mut live_sources: Vec<&str> = Vec::new();

    // 1. Primary: models.dev (MIT)
    if let Some(json) = fetch_public_json(MODELS_DEV_API_URL, 10) {
        merge_models_dev_payload(&mut catalog, &json);
        live_sources.push("models.dev");
    }

    // 2. Secondary pricing enrichment: LiteLLM MIT model_prices_and_context_window.json
    if let Some(json) = fetch_public_json(LITELLM_PRICING_URL, 10) {
        merge_litellm_pricing(&mut catalog, &json);
        live_sources.push("litellm-mit-pricing");
    }

    // 3. Live routable enrichment: OpenRouter public models list
    if let Some(json) = fetch_public_json(OPENROUTER_MODELS_URL, 10) {
        merge_openrouter_models(&mut catalog, &json);
        live_sources.push("openrouter");
    }

    catalog.synced_at = Utc::now().to_rfc3339();
    if !live_sources.is_empty() {
        catalog.source = live_sources.join("+");
        catalog.offline_fallback = false;
    }

    let hydrated = hydrate_catalog(data_dir, config, catalog);
    let _ = write_cached_catalog(data_dir, &hydrated);
    Ok(hydrated)
}

fn fetch_public_json(url: &str, timeout_secs: u64) -> Option<Value> {
    if validate_public_http_url(url).is_err() {
        return None;
    }
    let out = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "-L",
            "--max-time",
            &timeout_secs.to_string(),
            "-H",
            "Accept: application/json",
            "-A",
            "Cabinet-AI-Manager/0.9 (+https://runcabinet.com)",
            url,
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    serde_json::from_slice::<Value>(&out.stdout).ok()
}

pub fn probe_local_http(url: &str) -> bool {
    let out = Command::new("/usr/bin/curl")
        .args(["-sS", "--max-time", "1", "-o", "/dev/null", "-w", "%{http_code}", url])
        .output();
    match out {
        Ok(o) if o.status.success() => {
            let code = String::from_utf8_lossy(&o.stdout).trim().to_string();
            code.starts_with('2') || code == "401"
        }
        _ => false,
    }
}

pub fn probe_ollama_tags() -> Vec<String> {
    let out = Command::new("/usr/bin/curl")
        .args(["-sS", "--max-time", "1", "http://127.0.0.1:11434/api/tags"])
        .output();
    let Ok(o) = out else {
        return Vec::new();
    };
    if !o.status.success() {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_slice::<Value>(&o.stdout) else {
        return Vec::new();
    };
    val.get("models")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("name").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn infer_params_from_tag(tag: &str) -> Option<f64> {
    let lower = tag.to_ascii_lowercase();
    for part in lower.split(|c: char| !c.is_ascii_alphanumeric() && c != '.') {
        if let Some(num) = part.strip_suffix('b') {
            if let Ok(parsed) = num.parse::<f64>() {
                if parsed > 0.05 && parsed < 2000.0 {
                    return Some(parsed);
                }
            }
        }
    }
    None
}

/// Merge `models.dev/api.json` structure (`{ "<provider>": { "models": { "<model_id>": { ... } } } }`).
pub fn merge_models_dev_payload(catalog: &mut CatalogResponse, payload: &Value) {
    let Some(root_obj) = payload.as_object() else {
        return;
    };
    let tracked_providers = [
        ("anthropic", "anthropic-api"),
        ("openai", "openai-api"),
        ("google", "google-ai"),
        ("groq", "groq"),
        ("openrouter", "openrouter"),
    ];
    for (upstream_pid, cabinet_pid) in tracked_providers {
        let Some(models_obj) = root_obj
            .get(upstream_pid)
            .and_then(|p| p.get("models"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        let mut added = 0usize;
        for (model_key, meta) in models_obj {
            if added >= 25 {
                break;
            }
            let canonical_id = if model_key.contains('/') {
                model_key.clone()
            } else {
                format!("{upstream_pid}/{model_key}")
            };
            let name = meta
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(model_key)
                .to_string();
            let ctx = meta
                .get("limit")
                .and_then(|l| l.get("context"))
                .and_then(Value::as_u64)
                .unwrap_or(128_000);
            let max_out = meta
                .get("limit")
                .and_then(|l| l.get("output"))
                .and_then(Value::as_u64)
                .unwrap_or(8192);
            let input_cost = meta
                .get("cost")
                .and_then(|c| c.get("input"))
                .and_then(Value::as_f64);
            let output_cost = meta
                .get("cost")
                .and_then(|c| c.get("output"))
                .and_then(Value::as_f64);
            let cache_read = meta
                .get("cost")
                .and_then(|c| c.get("cache_read"))
                .and_then(Value::as_f64);
            let pricing = match (input_cost, output_cost) {
                (Some(i), Some(o)) => Some(ModelPricing {
                    input_per_1m: i,
                    output_per_1m: o,
                    cache_read_per_1m: cache_read,
                }),
                _ => None,
            };
            let reasoning = meta.get("reasoning").and_then(Value::as_bool).unwrap_or(false);
            let tools = meta.get("tool_call").and_then(Value::as_bool).unwrap_or(true);
            let vision = meta
                .get("modalities")
                .and_then(|m| m.get("input"))
                .and_then(Value::as_array)
                .map(|arr| arr.iter().any(|v| v.as_str() == Some("image")))
                .unwrap_or(false);

            let deploy_id = format!("{cabinet_pid}::{model_key}");
            let billing_tier = if pricing.as_ref().map(|p| p.input_per_1m == 0.0 && p.output_per_1m == 0.0).unwrap_or(false) {
                BillingTier::FreeTier
            } else if cabinet_pid == "openrouter" {
                BillingTier::Prepaid
            } else {
                BillingTier::PayAsYouGo
            };

            if let Some(existing) = catalog.models.iter_mut().find(|m| m.id == canonical_id) {
                existing.context_window = existing.context_window.max(ctx);
                if let Some(dep) = existing.deployments.iter_mut().find(|d| d.id == deploy_id) {
                    if pricing.is_some() {
                        dep.pricing = pricing;
                    }
                } else {
                    existing.deployments.push(ModelDeployment {
                        id: deploy_id,
                        provider_id: cabinet_pid.to_string(),
                        upstream_model_id: model_key.clone(),
                        execution_kind: ExecutionKind::HttpApi,
                        billing_tier,
                        pricing,
                        verified_on_account: false,
                        available: false,
                        endpoint_url: None,
                        data_policy: None,
                    });
                }
            } else {
                catalog.models.push(CanonicalModel {
                    id: canonical_id,
                    name,
                    family: upstream_pid.to_string(),
                    vendor: upstream_pid.to_string(),
                    license: "See provider terms".into(),
                    open_weight: false,
                    parameter_billions: None,
                    num_layers: None,
                    kv_heads: None,
                    head_dim: None,
                    context_window: ctx,
                    max_output_tokens: max_out,
                    artifact_format: None,
                    capabilities: ModelCapabilities {
                        text: true,
                        vision,
                        audio: false,
                        tools,
                        structured_output: true,
                        reasoning,
                        embeddings: false,
                    },
                    deployments: vec![ModelDeployment {
                        id: deploy_id,
                        provider_id: cabinet_pid.to_string(),
                        upstream_model_id: model_key.clone(),
                        execution_kind: ExecutionKind::HttpApi,
                        billing_tier,
                        pricing,
                        verified_on_account: false,
                        available: false,
                        endpoint_url: None,
                        data_policy: None,
                    }],
                });
                added += 1;
            }
        }
    }
}

/// Merge LiteLLM's MIT-licensed `model_prices_and_context_window.json` pricing overrides.
pub fn merge_litellm_pricing(catalog: &mut CatalogResponse, payload: &Value) {
    let Some(map) = payload.as_object() else {
        return;
    };
    for model in &mut catalog.models {
        for dep in &mut model.deployments {
            let entry = map
                .get(&dep.upstream_model_id)
                .or_else(|| map.get(&model.id));
            let Some(meta) = entry else {
                continue;
            };
            let in_per_tok = meta.get("input_cost_per_token").and_then(Value::as_f64);
            let out_per_tok = meta.get("output_cost_per_token").and_then(Value::as_f64);
            if let (Some(i), Some(o)) = (in_per_tok, out_per_tok) {
                dep.pricing = Some(ModelPricing {
                    input_per_1m: (i * 1_000_000.0 * 10000.0).round() / 10000.0,
                    output_per_1m: (o * 1_000_000.0 * 10000.0).round() / 10000.0,
                    cache_read_per_1m: meta
                        .get("cache_read_input_token_cost")
                        .and_then(Value::as_f64)
                        .map(|c| (c * 1_000_000.0 * 10000.0).round() / 10000.0),
                });
            }
        }
    }
}

/// Merge OpenRouter `GET /api/v1/models` free & live routable models.
pub fn merge_openrouter_models(catalog: &mut CatalogResponse, payload: &Value) {
    let Some(arr) = payload.get("data").and_then(Value::as_array) else {
        return;
    };
    let mut added = 0usize;
    for item in arr {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let prompt_cost = item
            .get("pricing")
            .and_then(|p| p.get("prompt"))
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);
        let completion_cost = item
            .get("pricing")
            .and_then(|p| p.get("completion"))
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);
        let is_free = id.ends_with(":free") || (prompt_cost == 0.0 && completion_cost == 0.0);
        let pricing = ModelPricing {
            input_per_1m: prompt_cost * 1_000_000.0,
            output_per_1m: completion_cost * 1_000_000.0,
            cache_read_per_1m: None,
        };
        let deploy_id = format!("openrouter::{id}");
        if let Some(existing) = catalog.models.iter_mut().find(|m| m.id == id) {
            if let Some(dep) = existing.deployments.iter_mut().find(|d| d.id == deploy_id) {
                dep.pricing = Some(pricing);
            }
            continue;
        }
        // Only add free-tier highlights automatically so catalog stays curated & crisp
        if !is_free || added >= 15 {
            continue;
        }
        let name = item.get("name").and_then(Value::as_str).unwrap_or(id).to_string();
        let ctx = item.get("context_length").and_then(Value::as_u64).unwrap_or(65536);
        let vendor = id.split('/').next().unwrap_or("openrouter").to_string();
        catalog.models.push(CanonicalModel {
            id: id.to_string(),
            name,
            family: vendor.clone(),
            vendor,
            license: "See OpenRouter model card".into(),
            open_weight: false,
            parameter_billions: None,
            num_layers: None,
            kv_heads: None,
            head_dim: None,
            context_window: ctx,
            max_output_tokens: 8192,
            artifact_format: None,
            capabilities: ModelCapabilities {
                text: true,
                vision: false,
                audio: false,
                tools: true,
                structured_output: true,
                reasoning: false,
                embeddings: false,
            },
            deployments: vec![ModelDeployment {
                id: deploy_id,
                provider_id: "openrouter".into(),
                upstream_model_id: id.to_string(),
                execution_kind: ExecutionKind::HttpApi,
                billing_tier: BillingTier::FreeTier,
                pricing: Some(pricing),
                verified_on_account: false,
                available: false,
                endpoint_url: Some("https://openrouter.ai/api/v1".into()),
                data_policy: Some("OpenRouter free tier — review upstream data policy".into()),
            }],
        });
        added += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn loads_offline_snapshot_and_merges_models_dev_and_litellm() {
        let mut cat = load_offline_snapshot().unwrap();
        assert!(cat.offline_fallback);
        assert!(cat.models.len() >= 10);
        assert!(cat.providers.iter().any(|p| p.id == "anthropic-api"));

        let models_dev_sample = json!({
            "openai": {
                "models": {
                    "gpt-5.4-nano": {
                        "name": "GPT-5.4 Nano",
                        "limit": { "context": 128000, "output": 16384 },
                        "cost": { "input": 0.1, "output": 0.4 },
                        "tool_call": true,
                        "reasoning": false
                    }
                }
            }
        });
        merge_models_dev_payload(&mut cat, &models_dev_sample);
        assert!(cat.models.iter().any(|m| m.id == "openai/gpt-5.4-nano"));

        let litellm_sample = json!({
            "gpt-5.4-nano": {
                "input_cost_per_token": 0.00000012,
                "output_cost_per_token": 0.00000048
            }
        });
        merge_litellm_pricing(&mut cat, &litellm_sample);
        let nano = cat.models.iter().find(|m| m.id == "openai/gpt-5.4-nano").unwrap();
        let dep = &nano.deployments[0];
        assert_eq!(dep.pricing.as_ref().unwrap().input_per_1m, 0.12);
    }
}
