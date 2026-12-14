use std::path::Path;
use std::process::Command;
use std::time::Instant;

use serde_json::{Value, json};
use uuid::Uuid;

use crate::ai_manager::secrets::resolve_secret;
use crate::ai_manager::security::enforce_routing_policy;
use crate::ai_manager::types::{
    AiManagerConfigFile, AiProviderConfig, CanonicalModel, ExecutionKind, GatewayCompleteRequest,
    GatewayCompleteResponse, ModelDeployment, RecordUsageRequest, TestProviderResponse,
};
use crate::ai_manager::usage::{check_budget_allows_provider, record_usage};
use crate::db::CabinetDb;
use crate::error::{CoreError, CoreResult};
use crate::events::EventBus;

/// Check whether a candidate deployment satisfies the task's hard capability requirements
/// so automatic failover never silently degrades tool calling, vision, or structured output.
pub fn deployment_matches_requirements(
    model: &CanonicalModel,
    require_tools: bool,
    require_vision: bool,
    require_structured_output: bool,
) -> bool {
    if require_tools && !model.capabilities.tools {
        return false;
    }
    if require_vision && !model.capabilities.vision {
        return false;
    }
    if require_structured_output && !model.capabilities.structured_output {
        return false;
    }
    true
}

/// Resolve primary + capability-safe fallback deployments for a gateway request.
pub fn resolve_execution_candidates<'a>(
    config: &AiManagerConfigFile,
    models: &'a [CanonicalModel],
    req: &GatewayCompleteRequest,
) -> Vec<(&'a CanonicalModel, &'a ModelDeployment)> {
    let mut candidates: Vec<(&'a CanonicalModel, &'a ModelDeployment)> = Vec::new();

    // 1. Primary requested provider/model
    if let (Some(pid), Some(mid)) = (req.provider_id.as_deref(), req.model_id.as_deref()) {
        for model in models {
            for dep in &model.deployments {
                if dep.provider_id == pid
                    && (dep.upstream_model_id == mid || model.id == mid || dep.id == mid)
                {
                    candidates.push((model, dep));
                }
            }
        }
    } else if let Some(mid) = req.model_id.as_deref() {
        for model in models {
            for dep in &model.deployments {
                if dep.id == mid || model.id == mid || dep.upstream_model_id == mid {
                    candidates.push((model, dep));
                }
            }
        }
    }

    // 2. Append configured fallback chain deployments when `allow_fallback` is true
    if req.allow_fallback {
        let matching_chains = config.fallback_chains.iter().filter(|c| {
            req.task_profile.is_none()
                || c.task_profile.is_none()
                || c.task_profile == req.task_profile
        });
        for chain in matching_chains {
            for dep_id in &chain.deployment_ids {
                if candidates.iter().any(|(_, d)| d.id == *dep_id) {
                    continue;
                }
                for model in models {
                    if let Some(dep) = model.deployments.iter().find(|d| d.id == *dep_id) {
                        if !chain.require_capability_match
                            || deployment_matches_requirements(
                                model,
                                req.require_tools,
                                req.require_vision,
                                req.require_structured_output,
                            )
                        {
                            candidates.push((model, dep));
                        }
                    }
                }
            }
        }
    }

    candidates
}

/// Execute a prompt through the Unified AI Gateway (HTTP API or Local Runtime)
/// with fail-closed security policy checks, budget hard-cap enforcement, capability-safe
/// failover, and automatic SQLite usage ledger recording.
pub fn execute_gateway_completion(
    data_dir: &Path,
    db: &CabinetDb,
    events: &EventBus,
    config: &AiManagerConfigFile,
    providers: &[AiProviderConfig],
    models: &[CanonicalModel],
    req: &GatewayCompleteRequest,
) -> CoreResult<GatewayCompleteResponse> {
    if req.prompt.trim().is_empty() {
        return Err(CoreError::InvalidPath("Prompt cannot be empty".into()));
    }

    let candidates = resolve_execution_candidates(config, models, req);
    if candidates.is_empty() {
        return Err(CoreError::NotFound(
            "No matching model deployment found for gateway request".into(),
        ));
    }

    let mut primary_id: Option<String> = None;
    let mut last_error: Option<String> = None;

    for (idx, (model, dep)) in candidates.iter().enumerate() {
        if idx == 0 {
            primary_id = Some(dep.id.clone());
        }

        // 1. Fail-closed privacy routing policy check
        if let Err(_) = enforce_routing_policy(
            &config.security_policy,
            &dep.provider_id,
            &dep.execution_kind,
            req.cabinet_path.as_deref(),
        ) {
            last_error = Some(format!(
                "Blocked by privacy routing policy (`{}` disallowed in current mode)",
                dep.provider_id
            ));
            continue;
        }

        // 2. Budget hard-cap enforcement (`action_on_exhausted == "pause"`)
        if let Some(reason) = check_budget_allows_provider(
            db,
            &dep.provider_id,
            req.agent_slug.as_deref(),
            req.cabinet_path.as_deref(),
        )? {
            last_error = Some(reason);
            continue;
        }

        // 3. Only HTTP API / Local Runtime are executed directly here (CLI providers use AgentRunner)
        if dep.execution_kind == ExecutionKind::Cli {
            last_error = Some(format!(
                "Provider `{}` is a CLI provider; use /v1/agents/runs for CLI execution.",
                dep.provider_id
            ));
            continue;
        }

        let Some(provider_cfg) = providers.iter().find(|p| p.id == dep.provider_id) else {
            last_error = Some(format!("Unknown provider `{}`", dep.provider_id));
            continue;
        };

        let started = Instant::now();
        match dispatch_http_completion(data_dir, provider_cfg, dep, req) {
            Ok((content, input_tokens, output_tokens, cached_tokens)) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let request_id = Uuid::new_v4().to_string();
                let fallback_used = idx > 0;
                let fallback_from = if fallback_used {
                    primary_id.clone()
                } else {
                    None
                };

                let usage_rec = record_usage(
                    db,
                    events,
                    models,
                    &RecordUsageRequest {
                        provider_id: dep.provider_id.clone(),
                        deployment_id: Some(dep.id.clone()),
                        model_id: model.id.clone(),
                        agent_slug: req.agent_slug.clone(),
                        cabinet_path: req.cabinet_path.clone(),
                        task_type: req.task_profile.clone(),
                        input_tokens,
                        output_tokens,
                        cached_input_tokens: cached_tokens,
                        actual_cost_usd: None,
                        billing_type: Some(format!("{:?}", dep.billing_tier).to_ascii_lowercase()),
                        latency_ms: Some(latency_ms),
                        status: Some("completed".into()),
                        fallback_from: fallback_from.clone(),
                        request_id: Some(request_id.clone()),
                    },
                )?;

                if fallback_used {
                    events.publish("ai_manager", "gateway:fallback", Some(dep.id.clone()));
                }

                return Ok(GatewayCompleteResponse {
                    request_id,
                    provider_id: dep.provider_id.clone(),
                    deployment_id: dep.id.clone(),
                    model_id: model.id.clone(),
                    content,
                    input_tokens,
                    output_tokens,
                    cached_input_tokens: cached_tokens,
                    estimated_cost_usd: usage_rec.estimated_cost_usd,
                    latency_ms,
                    fallback_used,
                    fallback_from,
                    fallback_reason: if fallback_used { last_error } else { None },
                });
            }
            Err(err) => {
                last_error = Some(err.to_string());
                if !req.allow_fallback {
                    return Err(err);
                }
            }
        }
    }

    Err(CoreError::Internal(last_error.unwrap_or_else(|| {
        "All candidate deployments failed".into()
    })))
}

fn dispatch_http_completion(
    data_dir: &Path,
    provider: &AiProviderConfig,
    dep: &ModelDeployment,
    req: &GatewayCompleteRequest,
) -> CoreResult<(String, u64, u64, u64)> {
    let base_url = dep
        .endpoint_url
        .as_deref()
        .or(provider.api_base_url.as_deref())
        .ok_or_else(|| {
            CoreError::Internal(format!("Provider `{}` has no apiBaseUrl", provider.id))
        })?
        .trim_end_matches('/');

    let api_key = provider
        .api_key_env_var
        .as_deref()
        .and_then(|k| resolve_secret(data_dir, k))
        .map(|(v, _)| v);

    if provider.execution_kind == ExecutionKind::HttpApi && api_key.is_none() {
        return Err(CoreError::Unauthorized);
    }

    let max_tokens = req.max_tokens.unwrap_or(1024);

    match provider.protocol.as_str() {
        "anthropic" => {
            let key = api_key.unwrap_or_default();
            let mut body = json!({
                "model": dep.upstream_model_id,
                "max_tokens": max_tokens,
                "messages": [{ "role": "user", "content": req.prompt }],
            });
            if let Some(sys) = req.system_prompt.as_deref().filter(|s| !s.is_empty()) {
                body["system"] = json!(sys);
            }
            let url = format!("{base_url}/messages");
            let val = curl_post_json(
                &url,
                &[
                    ("x-api-key", &key),
                    ("anthropic-version", "2023-06-01"),
                    ("Content-Type", "application/json"),
                ],
                &body,
            )?;
            let content = val
                .pointer("/content/0/text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let in_tok = val.pointer("/usage/input_tokens").and_then(Value::as_u64).unwrap_or(0);
            let out_tok = val.pointer("/usage/output_tokens").and_then(Value::as_u64).unwrap_or(0);
            let cache_tok = val
                .pointer("/usage/cache_read_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Ok((content, in_tok, out_tok, cache_tok))
        }
        "gemini" => {
            let key = api_key.unwrap_or_default();
            let url = format!(
                "{base_url}/models/{}:generateContent?key={key}",
                dep.upstream_model_id
            );
            let mut body = json!({
                "contents": [{ "role": "user", "parts": [{ "text": req.prompt }] }],
                "generationConfig": { "maxOutputTokens": max_tokens }
            });
            if let Some(sys) = req.system_prompt.as_deref().filter(|s| !s.is_empty()) {
                body["systemInstruction"] = json!({ "parts": [{ "text": sys }] });
            }
            let val = curl_post_json(&url, &[("Content-Type", "application/json")], &body)?;
            let content = val
                .pointer("/candidates/0/content/parts/0/text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let in_tok = val
                .pointer("/usageMetadata/promptTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let out_tok = val
                .pointer("/usageMetadata/candidatesTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cache_tok = val
                .pointer("/usageMetadata/cachedContentTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Ok((content, in_tok, out_tok, cache_tok))
        }
        _ => {
            // OpenAI-compatible (`/chat/completions` — OpenAI, OpenRouter, Groq, Ollama, MLX, llama.cpp, LM Studio, custom)
            let url = format!("{base_url}/chat/completions");
            let mut messages = Vec::new();
            if let Some(sys) = req.system_prompt.as_deref().filter(|s| !s.is_empty()) {
                messages.push(json!({ "role": "system", "content": sys }));
            }
            messages.push(json!({ "role": "user", "content": req.prompt }));
            let mut body = json!({
                "model": dep.upstream_model_id,
                "messages": messages,
                "max_tokens": max_tokens,
            });
            if let Some(temp) = req.temperature {
                body["temperature"] = json!(temp);
            }
            let auth_header = api_key.map(|k| format!("Bearer {k}"));
            let mut headers: Vec<(&str, &str)> = vec![("Content-Type", "application/json")];
            if let Some(auth) = auth_header.as_deref() {
                headers.push(("Authorization", auth));
            }
            if provider.id == "openrouter" {
                headers.push(("HTTP-Referer", "https://runcabinet.com"));
                headers.push(("X-Title", "Cabinet AI Manager"));
            }
            let val = curl_post_json(&url, &headers, &body)?;
            let content = val
                .pointer("/choices/0/message/content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let in_tok = val.pointer("/usage/prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
            let out_tok = val
                .pointer("/usage/completion_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cache_tok = val
                .pointer("/usage/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Ok((content, in_tok, out_tok, cache_tok))
        }
    }
}

fn curl_post_json(url: &str, headers: &[(&str, &str)], body: &Value) -> CoreResult<Value> {
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args(["-sS", "--max-time", "60", "-X", "POST", "-w", "\n%{http_code}"]);
    for (k, v) in headers {
        cmd.args(["-H", &format!("{k}: {v}")]);
    }
    cmd.args(["-d", &body.to_string(), url]);

    let out = cmd
        .output()
        .map_err(|e| CoreError::Internal(format!("HTTP request failed: {e}")))?;
    if !out.status.success() {
        return Err(CoreError::Internal(format!(
            "Transport error: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let (json_part, status_line) = text.rsplit_once('\n').unwrap_or((&text, "200"));
    let status_code: u16 = status_line.trim().parse().unwrap_or(500);
    let parsed: Value = serde_json::from_str(json_part).unwrap_or_else(|_| json!({ "raw": json_part }));
    if status_code >= 400 {
        let msg = parsed
            .pointer("/error/message")
            .and_then(Value::as_str)
            .or_else(|| parsed.get("error").and_then(Value::as_str))
            .unwrap_or(json_part);
        return Err(CoreError::Internal(format!("HTTP {status_code}: {msg}")));
    }
    Ok(parsed)
}

/// Live connectivity + auth test for a direct HTTP API or local runtime provider.
pub fn test_provider_connection(
    data_dir: &Path,
    provider: &AiProviderConfig,
) -> TestProviderResponse {
    let started = Instant::now();
    let Some(base_url) = provider.api_base_url.as_deref() else {
        return TestProviderResponse {
            provider_id: provider.id.clone(),
            ok: provider.reachable,
            latency_ms: started.elapsed().as_millis() as u64,
            status: if provider.reachable { "ready".into() } else { "not_installed".into() },
            message: if provider.reachable {
                "CLI binary detected on PATH.".into()
            } else {
                "CLI binary not found on PATH.".into()
            },
            discovered_models: provider.model_count.unwrap_or(0),
        };
    };

    let api_key = provider
        .api_key_env_var
        .as_deref()
        .and_then(|k| resolve_secret(data_dir, k))
        .map(|(v, _)| v);

    if provider.execution_kind == ExecutionKind::HttpApi && api_key.is_none() {
        return TestProviderResponse {
            provider_id: provider.id.clone(),
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            status: "auth_required".into(),
            message: format!(
                "No credential stored for {}. Add it in Credentials to connect.",
                provider.api_key_env_var.as_deref().unwrap_or("this provider")
            ),
            discovered_models: 0,
        };
    }

    let trimmed = base_url.trim_end_matches('/');
    let (probe_url, auth_header) = match provider.protocol.as_str() {
        "anthropic" => (
            format!("{trimmed}/models"),
            api_key.as_deref().map(|k| ("x-api-key", k.to_string())),
        ),
        "gemini" => (
            format!("{trimmed}/models?key={}", api_key.as_deref().unwrap_or("")),
            None,
        ),
        _ => (
            if provider.id == "ollama" {
                "http://127.0.0.1:11434/api/tags".to_string()
            } else {
                format!("{trimmed}/models")
            },
            api_key.as_deref().map(|k| ("Authorization", format!("Bearer {k}"))),
        ),
    };

    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args(["-sS", "--max-time", "8", "-w", "\n%{http_code}"]);
    if let Some((hk, hv)) = &auth_header {
        cmd.args(["-H", &format!("{hk}: {hv}")]);
    }
    if provider.protocol == "anthropic" {
        cmd.args(["-H", "anthropic-version: 2023-06-01"]);
    }
    cmd.arg(&probe_url);

    let latency_ms = started.elapsed().as_millis() as u64;
    match cmd.output() {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let (body, code_str) = text.rsplit_once('\n').unwrap_or((&text, "0"));
            let code: u16 = code_str.trim().parse().unwrap_or(0);
            if (200..300).contains(&code) {
                let count = serde_json::from_str::<Value>(body)
                    .ok()
                    .and_then(|v| {
                        v.get("data")
                            .or_else(|| v.get("models"))
                            .and_then(Value::as_array)
                            .map(|a| a.len())
                    })
                    .unwrap_or(0);
                TestProviderResponse {
                    provider_id: provider.id.clone(),
                    ok: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status: "pass".into(),
                    message: format!("Connected (HTTP {code}). Discovered {count} live models."),
                    discovered_models: count,
                }
            } else if code == 401 || code == 403 {
                TestProviderResponse {
                    provider_id: provider.id.clone(),
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status: "auth_required".into(),
                    message: format!("Authentication failed (HTTP {code}). Check API key permissions."),
                    discovered_models: 0,
                }
            } else {
                TestProviderResponse {
                    provider_id: provider.id.clone(),
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status: "error".into(),
                    message: format!("Provider returned HTTP {code}."),
                    discovered_models: 0,
                }
            }
        }
        Ok(out) => TestProviderResponse {
            provider_id: provider.id.clone(),
            ok: false,
            latency_ms,
            status: "unreachable".into(),
            message: String::from_utf8_lossy(&out.stderr).trim().to_string(),
            discovered_models: 0,
        },
        Err(e) => TestProviderResponse {
            provider_id: provider.id.clone(),
            ok: false,
            latency_ms,
            status: "error".into(),
            message: format!("Probe failed: {e}"),
            discovered_models: 0,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_manager::catalog::load_offline_snapshot;
    use crate::ai_manager::types::FallbackChain;

    #[test]
    fn capability_safe_failover_skips_incompatible_models() {
        let cat = load_offline_snapshot().unwrap();
        let mut cfg = AiManagerConfigFile::default();
        cfg.fallback_chains.push(FallbackChain {
            id: "chain-1".into(),
            name: "Tool fallback".into(),
            task_profile: None,
            deployment_ids: vec![
                // DeepSeek R1 7B has tools=false — must be skipped when require_tools=true
                "ollama::deepseek-r1:7b".into(),
                // Qwen3 8B has tools=true — must be kept
                "ollama::qwen3:8b".into(),
            ],
            require_capability_match: true,
        });

        let req = GatewayCompleteRequest {
            prompt: "hi".into(),
            system_prompt: None,
            provider_id: Some("anthropic-api".into()),
            model_id: Some("claude-sonnet-4-6".into()),
            task_profile: None,
            agent_slug: None,
            cabinet_path: None,
            max_tokens: None,
            temperature: None,
            require_tools: true,
            require_vision: false,
            require_structured_output: false,
            allow_fallback: true,
        };

        let candidates = resolve_execution_candidates(&cfg, &cat.models, &req);
        let ids: Vec<&str> = candidates.iter().map(|(_, d)| d.id.as_str()).collect();
        assert_eq!(ids, vec!["anthropic-api::claude-sonnet-4-6", "ollama::qwen3:8b"]);
    }
}
