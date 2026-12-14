use crate::ai_manager::hardware::assess_model_fit;
use crate::ai_manager::security::{effective_privacy_mode, enforce_routing_policy};
use crate::ai_manager::types::{
    AiManagerConfigFile, BillingTier, CanonicalModel, ExecutionKind, FitStatus,
    HardwareBenchmarkRecord, HardwareProfile, ModelRecommendation, ModelRecommendationRequest,
    ModelRecommendationResponse, PrivacyRoutingMode, SelectionPreset, TaskProfile,
};
use crate::ai_manager::usage::check_budget_allows_provider;
use crate::db::CabinetDb;

/// Intelligent Model Selection Engine (Priority 6).
/// Answers: "Which is the most appropriate model for this task, given my hardware,
/// security requirements, provider availability, and remaining budget?"
pub fn recommend_models(
    db: &CabinetDb,
    config: &AiManagerConfigFile,
    models: &[CanonicalModel],
    hardware: &HardwareProfile,
    benchmarks: &[HardwareBenchmarkRecord],
    req: &ModelRecommendationRequest,
) -> ModelRecommendationResponse {
    let preset = req
        .preset
        .clone()
        .or_else(|| config.selection_preset.clone())
        .unwrap_or(SelectionPreset::Balanced);

    let mut effective_mode =
        effective_privacy_mode(&config.security_policy, req.cabinet_path.as_deref());
    if req.task_profile == TaskProfile::PrivateSensitive {
        effective_mode = PrivacyRoutingMode::LocalOnly;
    }

    let need_vision = req
        .require_vision
        .unwrap_or(req.task_profile == TaskProfile::VisionAndDocuments);
    let need_tools = req
        .require_tools
        .unwrap_or(req.task_profile == TaskProfile::CodingAndTools);
    let need_embeddings = req.task_profile == TaskProfile::Embeddings;
    let need_structured = req.require_structured_output.unwrap_or(false);
    let min_ctx = req.min_context_tokens.unwrap_or(match req.task_profile {
        TaskProfile::DeepResearchWriting => 64_000,
        TaskProfile::CodingAndTools => 32_000,
        _ => 4_096,
    });

    let mut scored: Vec<ModelRecommendation> = Vec::new();
    let mut excluded_count = 0usize;

    for model in models {
        // Hard capability filters
        if need_embeddings && !model.capabilities.embeddings {
            excluded_count += model.deployments.len();
            continue;
        }
        if !need_embeddings && !model.capabilities.text {
            excluded_count += model.deployments.len();
            continue;
        }
        if need_vision && !model.capabilities.vision {
            excluded_count += model.deployments.len();
            continue;
        }
        if need_tools && !model.capabilities.tools {
            excluded_count += model.deployments.len();
            continue;
        }
        if need_structured && !model.capabilities.structured_output {
            excluded_count += model.deployments.len();
            continue;
        }
        if model.context_window < min_ctx {
            excluded_count += model.deployments.len();
            continue;
        }

        // Compute hardware fit if open-weight
        let bench = benchmarks.iter().find(|b| {
            b.model_id == model.id
                || model
                    .deployments
                    .iter()
                    .any(|d| d.upstream_model_id == b.model_id)
        });
        let fit = if model.open_weight && model.parameter_billions.is_some() {
            Some(assess_model_fit(model, hardware, min_ctx.min(32_768), bench))
        } else {
            None
        };

        for dep in &model.deployments {
            // Hard privacy policy filter
            let policy_for_check = crate::ai_manager::types::SecurityPolicy {
                default_mode: effective_mode.clone(),
                ..config.security_policy.clone()
            };
            if enforce_routing_policy(
                &policy_for_check,
                &dep.provider_id,
                &dep.execution_kind,
                req.cabinet_path.as_deref(),
            )
            .is_err()
            {
                excluded_count += 1;
                continue;
            }

            // Hard hardware filter for local runtimes
            if dep.execution_kind == ExecutionKind::LocalRuntime {
                if let Some(ref f) = fit {
                    if f.status == FitStatus::CannotRun {
                        excluded_count += 1;
                        continue;
                    }
                }
            }

            // Hard budget cap filter
            if check_budget_allows_provider(db, &dep.provider_id, None, req.cabinet_path.as_deref())
                .ok()
                .flatten()
                .is_some()
            {
                excluded_count += 1;
                continue;
            }

            let mut score = 50.0f64;
            let mut reasons: Vec<String> = Vec::new();

            // 1. Live availability bonus
            if dep.available {
                score += 20.0;
                reasons.push("Provider is ready and authenticated".into());
            } else {
                score -= 12.0;
                reasons.push("Requires setup/credentials".into());
            }

            // 2. Task-specific capability alignment
            match req.task_profile {
                TaskProfile::DeepResearchWriting => {
                    if model.context_window >= 200_000 {
                        score += 18.0;
                        reasons.push(format!("{}K context window", model.context_window / 1024));
                    }
                    if model.capabilities.reasoning {
                        score += 12.0;
                        reasons.push("Strong reasoning capability".into());
                    }
                }
                TaskProfile::CodingAndTools => {
                    if model.capabilities.tools && model.capabilities.reasoning {
                        score += 18.0;
                        reasons.push("Tool-calling + reasoning".into());
                    }
                }
                TaskProfile::QuickClassification => {
                    if dep.billing_tier == BillingTier::FreeTier
                        || dep.billing_tier == BillingTier::Local
                    {
                        score += 18.0;
                        reasons.push("Zero-cost / free-tier eligible".into());
                    }
                    if model.parameter_billions.map(|p| p <= 15.0).unwrap_or(false)
                        || model.id.contains("flash")
                        || model.id.contains("mini")
                        || model.id.contains("haiku")
                    {
                        score += 14.0;
                        reasons.push("Low-latency fast tier".into());
                    }
                }
                TaskProfile::VisionAndDocuments => {
                    score += 15.0;
                    reasons.push("Native vision & document understanding".into());
                }
                TaskProfile::Embeddings => {
                    score += 20.0;
                    reasons.push("Dedicated embedding model".into());
                }
                TaskProfile::PrivateSensitive => {
                    score += 25.0;
                    reasons.push("100% on-device local execution".into());
                }
            }

            // 3. Hardware fit scoring for local deployments
            let mut hw_status = None;
            if dep.execution_kind == ExecutionKind::LocalRuntime {
                if let Some(ref f) = fit {
                    hw_status = Some(f.status.clone());
                    match f.status {
                        FitStatus::Benchmarked => {
                            score += 22.0;
                            reasons.push(format!(
                                "Benchmarked {:.0} tok/s on {}",
                                f.benchmarked_toks_per_sec.unwrap_or(f.estimated_toks_per_sec),
                                hardware.name
                            ));
                        }
                        FitStatus::Recommended => {
                            score += 15.0;
                            reasons.push(format!(
                                "Recommended for {} ({}, ~{:.0} tok/s)",
                                hardware.name, f.recommended_quantization, f.estimated_toks_per_sec
                            ));
                        }
                        FitStatus::CanRun => {
                            score += 4.0;
                            reasons.push("Runs locally with tight memory margin".into());
                        }
                        FitStatus::CannotRun => {}
                    }
                }
            }

            // 4. Cost & preset weighting
            let input_price = dep.pricing.as_ref().map(|p| p.input_per_1m);
            match preset {
                SelectionPreset::LowestCost => {
                    if dep.billing_tier == BillingTier::Local || input_price == Some(0.0) {
                        score += 25.0;
                        reasons.push("$0 inference cost".into());
                    } else if let Some(cost) = input_price {
                        score += (15.0 - cost * 2.0).clamp(-15.0, 15.0);
                    }
                }
                SelectionPreset::LocalFirst => {
                    if dep.execution_kind == ExecutionKind::LocalRuntime {
                        score += 30.0;
                        reasons.push("Local-first preference".into());
                    }
                }
                SelectionPreset::HighestQuality => {
                    if model.id.contains("opus")
                        || model.id.contains("gpt-5.4")
                        || model.id.contains("2.5-pro")
                        || model.id.contains("sonnet")
                        || model.parameter_billions.map(|p| p >= 27.0).unwrap_or(false)
                    {
                        score += 25.0;
                        reasons.push("Frontier / flagship quality tier".into());
                    }
                }
                SelectionPreset::Fastest => {
                    if dep.provider_id == "groq"
                        || model.id.contains("flash")
                        || model.id.contains("haiku")
                        || model.id.contains("mini")
                    {
                        score += 24.0;
                        reasons.push("High-throughput / low-latency endpoint".into());
                    }
                }
                SelectionPreset::Balanced => {
                    if let Some(cost) = input_price {
                        if cost <= 3.5 {
                            score += 8.0;
                        }
                    }
                }
            }

            scored.push(ModelRecommendation {
                model_id: model.id.clone(),
                model_name: model.name.clone(),
                deployment_id: dep.id.clone(),
                provider_id: dep.provider_id.clone(),
                execution_kind: dep.execution_kind.clone(),
                score: (score * 10.0).round() / 10.0,
                estimated_cost_per_1m_input: input_price,
                hardware_fit: hw_status,
                reasons,
            });
        }
    }

    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.deployment_id.cmp(&b.deployment_id))
    });

    let recommended = if scored.is_empty() {
        None
    } else {
        Some(scored.remove(0))
    };
    let alternatives = scored.into_iter().take(4).collect();

    ModelRecommendationResponse {
        task_profile: req.task_profile.clone(),
        preset,
        effective_privacy_mode: effective_mode,
        recommended,
        alternatives,
        excluded_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_manager::catalog::load_offline_snapshot;
    use crate::ai_manager::hardware::detect_local_hardware;

    #[test]
    fn enforces_local_only_and_vision_requirements_in_recommendations() {
        let db = CabinetDb::open_in_memory().unwrap();
        let cat = load_offline_snapshot().unwrap();
        let cfg = AiManagerConfigFile::default();
        let mut hw = detect_local_hardware();
        hw.total_ram_bytes = 32 * 1024 * 1024 * 1024;
        hw.available_ram_bytes = 24 * 1024 * 1024 * 1024;
        hw.gpu_vram_bytes = Some(24 * 1024 * 1024 * 1024);

        // PrivateSensitive forces local-only
        let priv_res = recommend_models(
            &db,
            &cfg,
            &cat.models,
            &hw,
            &[],
            &ModelRecommendationRequest {
                task_profile: TaskProfile::PrivateSensitive,
                preset: Some(SelectionPreset::Balanced),
                cabinet_path: None,
                hardware_profile_id: None,
                min_context_tokens: None,
                require_tools: None,
                require_vision: None,
                require_structured_output: None,
            },
        );
        assert_eq!(priv_res.effective_privacy_mode, PrivacyRoutingMode::LocalOnly);
        let top = priv_res.recommended.expect("should pick a local model");
        assert_eq!(top.execution_kind, ExecutionKind::LocalRuntime);

        // VisionAndDocuments excludes non-vision models
        let vis_res = recommend_models(
            &db,
            &cfg,
            &cat.models,
            &hw,
            &[],
            &ModelRecommendationRequest {
                task_profile: TaskProfile::VisionAndDocuments,
                preset: Some(SelectionPreset::LowestCost),
                cabinet_path: None,
                hardware_profile_id: None,
                min_context_tokens: None,
                require_tools: None,
                require_vision: Some(true),
                require_structured_output: None,
            },
        );
        let top_vis = vis_res.recommended.expect("should pick a vision model");
        let model = cat.models.iter().find(|m| m.id == top_vis.model_id).unwrap();
        assert!(model.capabilities.vision);
    }
}
