use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

use chrono::{Datelike, Utc};
use rusqlite::params;
use serde_json::Value;
use uuid::Uuid;

use crate::ai_manager::secrets::resolve_secret;
use crate::ai_manager::types::{
    AiUsageRecord, AlertEvent, BudgetPolicy, CanonicalModel, ProviderQuotaSnapshot, QuotaScope,
    QuotaVerificationState, RecordUsageRequest, UpsertBudgetPolicyRequest, UsageGroupRow,
    UsageSummaryResponse,
};
use crate::db::CabinetDb;
use crate::error::{CoreError, CoreResult};
use crate::events::EventBus;

/// Estimate USD cost for a request from catalog pricing metadata (per 1M tokens).
pub fn estimate_cost_usd(
    models: &[CanonicalModel],
    provider_id: &str,
    model_id: &str,
    input_tokens: u64,
    output_tokens: u64,
    cached_input_tokens: u64,
) -> Option<f64> {
    for model in models {
        let model_match = model.id == model_id
            || model
                .deployments
                .iter()
                .any(|d| d.upstream_model_id == model_id || d.id == model_id);
        if !model_match {
            continue;
        }
        let dep = model
            .deployments
            .iter()
            .find(|d| d.provider_id == provider_id)
            .or_else(|| model.deployments.first());
        if let Some(pricing) = dep.and_then(|d| d.pricing.as_ref()) {
            let uncached_in = input_tokens.saturating_sub(cached_input_tokens) as f64;
            let cached_in = cached_input_tokens as f64;
            let cache_rate = pricing.cache_read_per_1m.unwrap_or(pricing.input_per_1m * 0.25);
            let cost = (uncached_in * pricing.input_per_1m
                + cached_in * cache_rate
                + (output_tokens as f64) * pricing.output_per_1m)
                / 1_000_000.0;
            return Some((cost * 1_000_000.0).round() / 1_000_000.0);
        }
    }
    None
}

pub fn record_usage(
    db: &CabinetDb,
    events: &EventBus,
    models: &[CanonicalModel],
    req: &RecordUsageRequest,
) -> CoreResult<AiUsageRecord> {
    let est_cost = estimate_cost_usd(
        models,
        &req.provider_id,
        &req.model_id,
        req.input_tokens,
        req.output_tokens,
        req.cached_input_tokens,
    );
    let record = AiUsageRecord {
        id: Uuid::new_v4().to_string(),
        provider_id: req.provider_id.clone(),
        deployment_id: req
            .deployment_id
            .clone()
            .unwrap_or_else(|| format!("{}::{}", req.provider_id, req.model_id)),
        model_id: req.model_id.clone(),
        agent_slug: req.agent_slug.clone(),
        cabinet_path: req.cabinet_path.clone(),
        task_type: req.task_type.clone(),
        input_tokens: req.input_tokens,
        output_tokens: req.output_tokens,
        cached_input_tokens: req.cached_input_tokens,
        estimated_cost_usd: est_cost,
        actual_cost_usd: req.actual_cost_usd,
        billing_type: req.billing_type.clone().unwrap_or_else(|| "unknown".into()),
        latency_ms: req.latency_ms,
        status: req.status.clone().unwrap_or_else(|| "completed".into()),
        fallback_from: req.fallback_from.clone(),
        request_id: req.request_id.clone(),
        created_at: Utc::now().to_rfc3339(),
    };

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO ai_usage_records (
               id, provider_id, deployment_id, model_id, agent_slug, cabinet_path, task_type,
               input_tokens, output_tokens, cached_input_tokens, estimated_cost_usd, actual_cost_usd,
               billing_type, latency_ms, status, fallback_from, request_id, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                record.id,
                record.provider_id,
                record.deployment_id,
                record.model_id,
                record.agent_slug,
                record.cabinet_path,
                record.task_type,
                record.input_tokens as i64,
                record.output_tokens as i64,
                record.cached_input_tokens as i64,
                record.estimated_cost_usd,
                record.actual_cost_usd,
                record.billing_type,
                record.latency_ms.map(|v| v as i64),
                record.status,
                record.fallback_from,
                record.request_id,
                record.created_at,
            ],
        )?;
        Ok(())
    })?;

    events.publish("ai_manager", "usage:recorded", Some(record.provider_id.clone()));
    let _ = evaluate_budgets_and_alerts(db, events);
    Ok(record)
}

fn range_start_iso(range: &str) -> Option<String> {
    let now = Utc::now();
    match range {
        "today" => Some(format!("{:04}-{:02}-{:02}T00:00:00Z", now.year(), now.month(), now.day())),
        "month" => Some(format!("{:04}-{:02}-01T00:00:00Z", now.year(), now.month())),
        _ => None,
    }
}

pub fn usage_summary(db: &CabinetDb, range: &str) -> CoreResult<UsageSummaryResponse> {
    let since = range_start_iso(range);
    let records = list_usage_records(db, since.as_deref(), None, None, 5000)?;

    let mut total_requests = 0u64;
    let mut total_input = 0u64;
    let mut total_output = 0u64;
    let mut total_cached = 0u64;
    let mut total_est = 0.0f64;
    let mut total_act = 0.0f64;

    let mut by_provider: HashMap<String, UsageGroupRow> = HashMap::new();
    let mut by_model: HashMap<String, UsageGroupRow> = HashMap::new();
    let mut by_agent: HashMap<String, UsageGroupRow> = HashMap::new();
    let mut by_room: HashMap<String, UsageGroupRow> = HashMap::new();

    for rec in &records {
        total_requests += 1;
        total_input += rec.input_tokens;
        total_output += rec.output_tokens;
        total_cached += rec.cached_input_tokens;
        let est = rec.estimated_cost_usd.unwrap_or(0.0);
        let act = rec.actual_cost_usd.unwrap_or(est);
        total_est += est;
        total_act += act;

        accumulate_group(&mut by_provider, &rec.provider_id, &rec.provider_id, rec, est, act);
        accumulate_group(&mut by_model, &rec.model_id, &rec.model_id, rec, est, act);
        let agent_key = rec.agent_slug.as_deref().unwrap_or("direct");
        accumulate_group(&mut by_agent, agent_key, agent_key, rec, est, act);
        let room_key = rec.cabinet_path.as_deref().unwrap_or("root");
        accumulate_group(&mut by_room, room_key, room_key, rec, est, act);
    }

    let sort_desc = |map: HashMap<String, UsageGroupRow>| {
        let mut rows: Vec<UsageGroupRow> = map.into_values().collect();
        rows.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens));
        rows
    };

    Ok(UsageSummaryResponse {
        range: range.to_string(),
        total_requests,
        total_input_tokens: total_input,
        total_output_tokens: total_output,
        total_cached_tokens: total_cached,
        total_tokens: total_input + total_output,
        total_estimated_cost_usd: (total_est * 10000.0).round() / 10000.0,
        total_actual_cost_usd: (total_act * 10000.0).round() / 10000.0,
        by_provider: sort_desc(by_provider),
        by_model: sort_desc(by_model),
        by_agent: sort_desc(by_agent),
        by_room: sort_desc(by_room),
    })
}

fn accumulate_group(
    map: &mut HashMap<String, UsageGroupRow>,
    key: &str,
    label: &str,
    rec: &AiUsageRecord,
    est: f64,
    act: f64,
) {
    let entry = map.entry(key.to_string()).or_insert_with(|| UsageGroupRow {
        key: key.to_string(),
        label: label.to_string(),
        requests: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        total_tokens: 0,
        estimated_cost_usd: 0.0,
        actual_cost_usd: 0.0,
    });
    entry.requests += 1;
    entry.input_tokens += rec.input_tokens;
    entry.output_tokens += rec.output_tokens;
    entry.cached_input_tokens += rec.cached_input_tokens;
    entry.total_tokens += rec.input_tokens + rec.output_tokens;
    entry.estimated_cost_usd = ((entry.estimated_cost_usd + est) * 10000.0).round() / 10000.0;
    entry.actual_cost_usd = ((entry.actual_cost_usd + act) * 10000.0).round() / 10000.0;
}

pub fn list_usage_records(
    db: &CabinetDb,
    since_iso: Option<&str>,
    provider_id: Option<&str>,
    agent_slug: Option<&str>,
    limit: usize,
) -> CoreResult<Vec<AiUsageRecord>> {
    let capped = limit.clamp(1, 5000) as i64;
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, provider_id, deployment_id, model_id, agent_slug, cabinet_path, task_type,
                    input_tokens, output_tokens, cached_input_tokens, estimated_cost_usd, actual_cost_usd,
                    billing_type, latency_ms, status, fallback_from, request_id, created_at
             FROM ai_usage_records
             WHERE (?1 IS NULL OR created_at >= ?1)
               AND (?2 IS NULL OR provider_id = ?2)
               AND (?3 IS NULL OR agent_slug = ?3)
             ORDER BY created_at DESC
             LIMIT ?4",
        )?;
        let rows = stmt
            .query_map(params![since_iso, provider_id, agent_slug, capped], |r| {
                Ok(AiUsageRecord {
                    id: r.get(0)?,
                    provider_id: r.get(1)?,
                    deployment_id: r.get(2)?,
                    model_id: r.get(3)?,
                    agent_slug: r.get(4)?,
                    cabinet_path: r.get(5)?,
                    task_type: r.get(6)?,
                    input_tokens: r.get::<_, i64>(7)?.max(0) as u64,
                    output_tokens: r.get::<_, i64>(8)?.max(0) as u64,
                    cached_input_tokens: r.get::<_, i64>(9)?.max(0) as u64,
                    estimated_cost_usd: r.get(10)?,
                    actual_cost_usd: r.get(11)?,
                    billing_type: r.get(12)?,
                    latency_ms: r.get::<_, Option<i64>>(13)?.map(|v| v.max(0) as u64),
                    status: r.get(14)?,
                    fallback_from: r.get(15)?,
                    request_id: r.get(16)?,
                    created_at: r.get(17)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

pub fn upsert_provider_quota(db: &CabinetDb, snap: &ProviderQuotaSnapshot) -> CoreResult<()> {
    let v_state = match snap.verification_state {
        QuotaVerificationState::Verified => "verified",
        QuotaVerificationState::Estimated => "estimated",
        QuotaVerificationState::Unavailable => "unavailable",
    };
    let scope = match snap.scope {
        QuotaScope::AccountTotal => "account_total",
        QuotaScope::CabinetOnly => "cabinet_only",
    };
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO ai_provider_quotas (
               provider_id, verification_state, scope, billing_tier,
               remaining_credits_usd, used_credits_usd, limit_credits_usd,
               requests_used, requests_limit, tokens_used, tokens_limit,
               period_reset_at, raw_summary, synced_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(provider_id) DO UPDATE SET
               verification_state = excluded.verification_state,
               scope = excluded.scope,
               billing_tier = excluded.billing_tier,
               remaining_credits_usd = excluded.remaining_credits_usd,
               used_credits_usd = excluded.used_credits_usd,
               limit_credits_usd = excluded.limit_credits_usd,
               requests_used = excluded.requests_used,
               requests_limit = excluded.requests_limit,
               tokens_used = excluded.tokens_used,
               tokens_limit = excluded.tokens_limit,
               period_reset_at = excluded.period_reset_at,
               raw_summary = excluded.raw_summary,
               synced_at = excluded.synced_at",
            params![
                snap.provider_id,
                v_state,
                scope,
                snap.billing_tier,
                snap.remaining_credits_usd,
                snap.used_credits_usd,
                snap.limit_credits_usd,
                snap.requests_used.map(|v| v as i64),
                snap.requests_limit.map(|v| v as i64),
                snap.tokens_used.map(|v| v as i64),
                snap.tokens_limit.map(|v| v as i64),
                snap.period_reset_at,
                snap.raw_summary,
                snap.synced_at,
            ],
        )?;
        Ok(())
    })
}

pub fn list_provider_quotas(db: &CabinetDb) -> CoreResult<Vec<ProviderQuotaSnapshot>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT provider_id, verification_state, scope, billing_tier,
                    remaining_credits_usd, used_credits_usd, limit_credits_usd,
                    requests_used, requests_limit, tokens_used, tokens_limit,
                    period_reset_at, raw_summary, synced_at
             FROM ai_provider_quotas
             ORDER BY provider_id ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                let vs: String = r.get(1)?;
                let sc: String = r.get(2)?;
                Ok(ProviderQuotaSnapshot {
                    provider_id: r.get(0)?,
                    verification_state: match vs.as_str() {
                        "verified" => QuotaVerificationState::Verified,
                        "estimated" => QuotaVerificationState::Estimated,
                        _ => QuotaVerificationState::Unavailable,
                    },
                    scope: match sc.as_str() {
                        "account_total" => QuotaScope::AccountTotal,
                        _ => QuotaScope::CabinetOnly,
                    },
                    billing_tier: r.get(3)?,
                    remaining_credits_usd: r.get(4)?,
                    used_credits_usd: r.get(5)?,
                    limit_credits_usd: r.get(6)?,
                    requests_used: r.get::<_, Option<i64>>(7)?.map(|v| v.max(0) as u64),
                    requests_limit: r.get::<_, Option<i64>>(8)?.map(|v| v.max(0) as u64),
                    tokens_used: r.get::<_, Option<i64>>(9)?.map(|v| v.max(0) as u64),
                    tokens_limit: r.get::<_, Option<i64>>(10)?.map(|v| v.max(0) as u64),
                    period_reset_at: r.get(11)?,
                    raw_summary: r.get(12)?,
                    synced_at: r.get(13)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

/// Synchronize official provider balances where supported, and compute explicit
/// `Estimated` / `Unavailable` snapshots for providers that do not expose balance APIs.
pub fn sync_provider_quotas(
    data_dir: &Path,
    db: &CabinetDb,
    events: &EventBus,
) -> CoreResult<Vec<ProviderQuotaSnapshot>> {
    let monthly = usage_summary(db, "month")?;
    let mut results = Vec::new();
    let now = Utc::now().to_rfc3339();

    // 1. OpenRouter (`GET /api/v1/credits` returns official account-total credit balance)
    if let Some((api_key, _)) = resolve_secret(data_dir, "OPENROUTER_API_KEY") {
        let snap = sync_openrouter_credits(&api_key, &now).unwrap_or_else(|| {
            estimated_snapshot_from_ledger("openrouter", "prepaid", &monthly, &now, "OpenRouter credits endpoint unreachable; showing Cabinet-estimated spend.")
        });
        upsert_provider_quota(db, &snap)?;
        results.push(snap);
    }

    // 2. OpenAI API (`OPENAI_API_KEY`) — standard keys cannot query org billing; surface honest Estimated state
    if resolve_secret(data_dir, "OPENAI_API_KEY").is_some() {
        let snap = estimated_snapshot_from_ledger(
            "openai-api",
            "pay_as_you_go",
            &monthly,
            &now,
            "Cabinet-recorded consumption only (OpenAI account balance requires an Organization Admin key).",
        );
        upsert_provider_quota(db, &snap)?;
        results.push(snap);
    }

    // 3. Anthropic API (`ANTHROPIC_API_KEY`)
    if resolve_secret(data_dir, "ANTHROPIC_API_KEY").is_some() {
        let snap = estimated_snapshot_from_ledger(
            "anthropic-api",
            "pay_as_you_go",
            &monthly,
            &now,
            "Cabinet-recorded consumption only (Anthropic organization cost API requires an Admin key).",
        );
        upsert_provider_quota(db, &snap)?;
        results.push(snap);
    }

    // 4. Google AI Studio (`GEMINI_API_KEY` or `GOOGLE_AI_API_KEY`)
    if resolve_secret(data_dir, "GEMINI_API_KEY").is_some()
        || resolve_secret(data_dir, "GOOGLE_AI_API_KEY").is_some()
    {
        let snap = estimated_snapshot_from_ledger(
            "google-ai",
            "free_tier",
            &monthly,
            &now,
            "Estimated from Cabinet requests (Google AI Studio does not expose a live credit balance endpoint).",
        );
        upsert_provider_quota(db, &snap)?;
        results.push(snap);
    }

    // 5. Groq (`GROQ_API_KEY`)
    if resolve_secret(data_dir, "GROQ_API_KEY").is_some() {
        let snap = estimated_snapshot_from_ledger(
            "groq",
            "free_tier",
            &monthly,
            &now,
            "Tracked from Cabinet usage and response rate-limit headers.",
        );
        upsert_provider_quota(db, &snap)?;
        results.push(snap);
    }

    // Ensure any provider with recorded usage in the ledger appears even if no balance API exists
    for row in &monthly.by_provider {
        if !results.iter().any(|r| r.provider_id == row.key) {
            let snap = estimated_snapshot_from_ledger(
                &row.key,
                if row.key == "ollama" || row.key == "mlx-lm" || row.key == "llama-cpp" {
                    "local"
                } else {
                    "subscription"
                },
                &monthly,
                &now,
                "Cabinet-recorded consumption only.",
            );
            upsert_provider_quota(db, &snap)?;
            results.push(snap);
        }
    }

    let _ = evaluate_budgets_and_alerts(db, events);
    events.publish("ai_manager", "quotas:synced", None);
    list_provider_quotas(db)
}

fn sync_openrouter_credits(api_key: &str, now: &str) -> Option<ProviderQuotaSnapshot> {
    let out = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "--max-time",
            "6",
            "-H",
            &format!("Authorization: Bearer {api_key}"),
            "https://openrouter.ai/api/v1/credits",
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let val: Value = serde_json::from_slice(&out.stdout).ok()?;
    let data = val.get("data")?;
    let total_credits = data.get("total_credits").and_then(Value::as_f64)?;
    let total_usage = data.get("total_usage").and_then(Value::as_f64).unwrap_or(0.0);
    let remaining = (total_credits - total_usage).max(0.0);
    Some(ProviderQuotaSnapshot {
        provider_id: "openrouter".into(),
        verification_state: QuotaVerificationState::Verified,
        scope: QuotaScope::AccountTotal,
        billing_tier: "prepaid".into(),
        remaining_credits_usd: Some((remaining * 10000.0).round() / 10000.0),
        used_credits_usd: Some((total_usage * 10000.0).round() / 10000.0),
        limit_credits_usd: Some((total_credits * 10000.0).round() / 10000.0),
        requests_used: None,
        requests_limit: None,
        tokens_used: None,
        tokens_limit: None,
        period_reset_at: None,
        raw_summary: Some(format!(
            "Verified OpenRouter account balance: ${remaining:.2} remaining of ${total_credits:.2} (account total — may include other apps using this key)."
        )),
        synced_at: now.to_string(),
    })
}

fn estimated_snapshot_from_ledger(
    provider_id: &str,
    billing_tier: &str,
    monthly: &UsageSummaryResponse,
    now: &str,
    note: &str,
) -> ProviderQuotaSnapshot {
    let row = monthly.by_provider.iter().find(|r| r.key == provider_id);
    ProviderQuotaSnapshot {
        provider_id: provider_id.to_string(),
        verification_state: if row.is_some() {
            QuotaVerificationState::Estimated
        } else {
            QuotaVerificationState::Unavailable
        },
        scope: QuotaScope::CabinetOnly,
        billing_tier: billing_tier.to_string(),
        remaining_credits_usd: None,
        used_credits_usd: row.map(|r| r.estimated_cost_usd),
        limit_credits_usd: None,
        requests_used: row.map(|r| r.requests),
        requests_limit: None,
        tokens_used: row.map(|r| r.total_tokens),
        tokens_limit: None,
        period_reset_at: None,
        raw_summary: Some(note.to_string()),
        synced_at: now.to_string(),
    }
}

// ===== Budget Policies & Alerts =====

pub fn list_budget_policies(db: &CabinetDb) -> CoreResult<Vec<BudgetPolicy>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, name, scope_type, scope_id, monthly_limit_usd, warning_pct,
                    low_credit_threshold_usd, action_on_exhausted, fallback_deployment_id,
                    require_confirmation, enabled, created_at, updated_at
             FROM ai_budget_policies
             ORDER BY created_at ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BudgetPolicy {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    scope_type: r.get(2)?,
                    scope_id: r.get(3)?,
                    monthly_limit_usd: r.get(4)?,
                    warning_pct: r.get::<_, i64>(5)?.clamp(1, 100) as u32,
                    low_credit_threshold_usd: r.get(6)?,
                    action_on_exhausted: r.get(7)?,
                    fallback_deployment_id: r.get(8)?,
                    require_confirmation: r.get::<_, i64>(9)? != 0,
                    enabled: r.get::<_, i64>(10)? != 0,
                    created_at: r.get(11)?,
                    updated_at: r.get(12)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

pub fn upsert_budget_policy(
    db: &CabinetDb,
    req: &UpsertBudgetPolicyRequest,
) -> CoreResult<BudgetPolicy> {
    let name = req.name.trim();
    if name.is_empty() {
        return Err(CoreError::InvalidPath("Budget policy name is required".into()));
    }
    let id = req
        .id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let now = Utc::now().to_rfc3339();
    let policy = BudgetPolicy {
        id,
        name: name.to_string(),
        scope_type: req.scope_type.clone(),
        scope_id: req.scope_id.clone(),
        monthly_limit_usd: req.monthly_limit_usd,
        warning_pct: req.warning_pct.clamp(1, 100),
        low_credit_threshold_usd: req.low_credit_threshold_usd,
        action_on_exhausted: req.action_on_exhausted.clone(),
        fallback_deployment_id: req.fallback_deployment_id.clone(),
        require_confirmation: req.require_confirmation,
        enabled: req.enabled,
        created_at: now.clone(),
        updated_at: now,
    };

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO ai_budget_policies (
               id, name, scope_type, scope_id, monthly_limit_usd, warning_pct,
               low_credit_threshold_usd, action_on_exhausted, fallback_deployment_id,
               require_confirmation, enabled, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               scope_type = excluded.scope_type,
               scope_id = excluded.scope_id,
               monthly_limit_usd = excluded.monthly_limit_usd,
               warning_pct = excluded.warning_pct,
               low_credit_threshold_usd = excluded.low_credit_threshold_usd,
               action_on_exhausted = excluded.action_on_exhausted,
               fallback_deployment_id = excluded.fallback_deployment_id,
               require_confirmation = excluded.require_confirmation,
               enabled = excluded.enabled,
               updated_at = excluded.updated_at",
            params![
                policy.id,
                policy.name,
                policy.scope_type,
                policy.scope_id,
                policy.monthly_limit_usd,
                policy.warning_pct as i64,
                policy.low_credit_threshold_usd,
                policy.action_on_exhausted,
                policy.fallback_deployment_id,
                if policy.require_confirmation { 1 } else { 0 },
                if policy.enabled { 1 } else { 0 },
                policy.created_at,
                policy.updated_at,
            ],
        )?;
        Ok(())
    })?;

    Ok(policy)
}

pub fn delete_budget_policy(db: &CabinetDb, id: &str) -> CoreResult<bool> {
    db.with_conn(|conn| {
        let deleted = conn.execute("DELETE FROM ai_budget_policies WHERE id = ?1", params![id])?;
        Ok(deleted > 0)
    })
}

pub fn list_alerts(db: &CabinetDb, limit: usize) -> CoreResult<Vec<AlertEvent>> {
    let capped = limit.clamp(1, 200) as i64;
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, policy_id, provider_id, severity, title, message, acknowledged, created_at
             FROM ai_alert_events
             ORDER BY created_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![capped], |r| {
                Ok(AlertEvent {
                    id: r.get(0)?,
                    policy_id: r.get(1)?,
                    provider_id: r.get(2)?,
                    severity: r.get(3)?,
                    title: r.get(4)?,
                    message: r.get(5)?,
                    acknowledged: r.get::<_, i64>(6)? != 0,
                    created_at: r.get(7)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

pub fn acknowledge_alert(db: &CabinetDb, id: &str) -> CoreResult<bool> {
    db.with_conn(|conn| {
        let updated = conn.execute(
            "UPDATE ai_alert_events SET acknowledged = 1 WHERE id = ?1",
            params![id],
        )?;
        Ok(updated > 0)
    })
}

/// Evaluate active budget policies against monthly spend and provider balances,
/// creating deduplicated alerts when thresholds are crossed.
pub fn evaluate_budgets_and_alerts(db: &CabinetDb, events: &EventBus) -> CoreResult<Vec<AlertEvent>> {
    let policies = list_budget_policies(db)?;
    let monthly = usage_summary(db, "month")?;
    let quotas = list_provider_quotas(db)?;
    let existing = list_alerts(db, 100)?;
    let mut created = Vec::new();

    for policy in policies.iter().filter(|p| p.enabled) {
        let spend = match policy.scope_type.as_str() {
            "provider" => policy
                .scope_id
                .as_deref()
                .and_then(|pid| monthly.by_provider.iter().find(|r| r.key == pid))
                .map(|r| r.actual_cost_usd)
                .unwrap_or(0.0),
            "agent" => policy
                .scope_id
                .as_deref()
                .and_then(|slug| monthly.by_agent.iter().find(|r| r.key == slug))
                .map(|r| r.actual_cost_usd)
                .unwrap_or(0.0),
            "room" => policy
                .scope_id
                .as_deref()
                .and_then(|room| monthly.by_room.iter().find(|r| r.key == room))
                .map(|r| r.actual_cost_usd)
                .unwrap_or(0.0),
            _ => monthly.total_actual_cost_usd,
        };

        if let Some(limit) = policy.monthly_limit_usd.filter(|l| *l > 0.0) {
            let pct = (spend / limit) * 100.0;
            if pct >= 100.0 {
                let title = format!("Budget exceeded: {}", policy.name);
                if !existing.iter().any(|a| !a.acknowledged && a.policy_id.as_deref() == Some(&policy.id) && a.severity == "critical") {
                    let ev = insert_alert(
                        db,
                        Some(&policy.id),
                        policy.scope_id.as_deref(),
                        "critical",
                        &title,
                        &format!("Monthly spend (${spend:.2}) exceeded limit (${limit:.2}). Action: {}.", policy.action_on_exhausted),
                    )?;
                    events.publish("ai_manager", "alert:created", Some(ev.id.clone()));
                    created.push(ev);
                }
            } else if pct >= policy.warning_pct as f64 {
                let title = format!("Budget warning ({}%): {}", policy.warning_pct, policy.name);
                if !existing.iter().any(|a| !a.acknowledged && a.policy_id.as_deref() == Some(&policy.id) && a.severity == "warning") {
                    let ev = insert_alert(
                        db,
                        Some(&policy.id),
                        policy.scope_id.as_deref(),
                        "warning",
                        &title,
                        &format!("Monthly spend (${spend:.2}) reached {:.0}% of ${limit:.2} limit.", pct),
                    )?;
                    events.publish("ai_manager", "alert:created", Some(ev.id.clone()));
                    created.push(ev);
                }
            }
        }

        if let Some(low_thresh) = policy.low_credit_threshold_usd {
            for q in &quotas {
                if let Some(rem) = q.remaining_credits_usd {
                    if rem < low_thresh
                        && (policy.scope_type != "provider"
                            || policy.scope_id.as_deref() == Some(&q.provider_id))
                    {
                        let title = format!("Low credits on {}", q.provider_id);
                        if !existing.iter().any(|a| !a.acknowledged && a.provider_id.as_deref() == Some(&q.provider_id) && a.title == title) {
                            let ev = insert_alert(
                                db,
                                Some(&policy.id),
                                Some(&q.provider_id),
                                "warning",
                                &title,
                                &format!("Remaining credits (${rem:.2}) fell below threshold (${low_thresh:.2})."),
                            )?;
                            events.publish("ai_manager", "alert:created", Some(ev.id.clone()));
                            created.push(ev);
                        }
                    }
                }
            }
        }
    }

    Ok(created)
}

/// Check whether a provider is currently paused by a hard budget cap (`action_on_exhausted == "pause"`).
pub fn check_budget_allows_provider(
    db: &CabinetDb,
    provider_id: &str,
    agent_slug: Option<&str>,
    cabinet_path: Option<&str>,
) -> CoreResult<Option<String>> {
    let policies = list_budget_policies(db)?;
    let monthly = usage_summary(db, "month")?;
    for policy in policies.iter().filter(|p| p.enabled && p.action_on_exhausted == "pause") {
        let Some(limit) = policy.monthly_limit_usd.filter(|l| *l > 0.0) else {
            continue;
        };
        let applies = match policy.scope_type.as_str() {
            "global" => true,
            "provider" => policy.scope_id.as_deref() == Some(provider_id),
            "agent" => agent_slug.is_some() && policy.scope_id.as_deref() == agent_slug,
            "room" => cabinet_path.is_some() && policy.scope_id.as_deref() == cabinet_path,
            _ => false,
        };
        if !applies {
            continue;
        }
        let spend = match policy.scope_type.as_str() {
            "provider" => monthly
                .by_provider
                .iter()
                .find(|r| r.key == provider_id)
                .map(|r| r.actual_cost_usd)
                .unwrap_or(0.0),
            "agent" => agent_slug
                .and_then(|s| monthly.by_agent.iter().find(|r| r.key == s))
                .map(|r| r.actual_cost_usd)
                .unwrap_or(0.0),
            "room" => cabinet_path
                .and_then(|rm| monthly.by_room.iter().find(|r| r.key == rm))
                .map(|r| r.actual_cost_usd)
                .unwrap_or(0.0),
            _ => monthly.total_actual_cost_usd,
        };
        if spend >= limit {
            return Ok(Some(format!(
                "Paused by budget policy `{}`: monthly spend ${spend:.2} >= limit ${limit:.2}",
                policy.name
            )));
        }
    }
    Ok(None)
}

fn insert_alert(
    db: &CabinetDb,
    policy_id: Option<&str>,
    provider_id: Option<&str>,
    severity: &str,
    title: &str,
    message: &str,
) -> CoreResult<AlertEvent> {
    let ev = AlertEvent {
        id: Uuid::new_v4().to_string(),
        policy_id: policy_id.map(str::to_string),
        provider_id: provider_id.map(str::to_string),
        severity: severity.to_string(),
        title: title.to_string(),
        message: message.to_string(),
        acknowledged: false,
        created_at: Utc::now().to_rfc3339(),
    };
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO ai_alert_events (id, policy_id, provider_id, severity, title, message, acknowledged, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
            params![
                ev.id,
                ev.policy_id,
                ev.provider_id,
                ev.severity,
                ev.title,
                ev.message,
                ev.created_at,
            ],
        )?;
        Ok(())
    })?;
    Ok(ev)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_manager::catalog::load_offline_snapshot;

    #[test]
    fn records_usage_estimates_costs_and_triggers_budget_alerts() {
        let db = CabinetDb::open_in_memory().unwrap();
        let events = EventBus::new(32);
        let cat = load_offline_snapshot().unwrap();

        upsert_budget_policy(
            &db,
            &UpsertBudgetPolicyRequest {
                id: None,
                name: "Monthly Cap".into(),
                scope_type: "global".into(),
                scope_id: None,
                monthly_limit_usd: Some(5.0),
                warning_pct: 80,
                low_credit_threshold_usd: None,
                action_on_exhausted: "pause".into(),
                fallback_deployment_id: None,
                require_confirmation: false,
                enabled: true,
            },
        )
        .unwrap();

        // 1M input + 200K output on Claude Sonnet 4.6 ($3/1M in + $15/1M out = $3 + $3 = $6 > $5 cap)
        let rec = record_usage(
            &db,
            &events,
            &cat.models,
            &RecordUsageRequest {
                provider_id: "anthropic-api".into(),
                deployment_id: None,
                model_id: "claude-sonnet-4-6".into(),
                agent_slug: Some("researcher".into()),
                cabinet_path: Some("My Study".into()),
                task_type: Some("deep_research_writing".into()),
                input_tokens: 1_000_000,
                output_tokens: 200_000,
                cached_input_tokens: 0,
                actual_cost_usd: None,
                billing_type: Some("pay_as_you_go".into()),
                latency_ms: Some(1200),
                status: Some("completed".into()),
                fallback_from: None,
                request_id: Some("req-1".into()),
            },
        )
        .unwrap();
        assert_eq!(rec.estimated_cost_usd, Some(6.0));

        let summary = usage_summary(&db, "month").unwrap();
        assert_eq!(summary.total_requests, 1);
        assert_eq!(summary.total_tokens, 1_200_000);
        assert_eq!(summary.total_estimated_cost_usd, 6.0);

        let alerts = list_alerts(&db, 10).unwrap();
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].severity, "critical");

        let block = check_budget_allows_provider(&db, "anthropic-api", Some("researcher"), None).unwrap();
        assert!(block.is_some());
    }
}
