-- 009_ai_manager.sql
-- Cabinet AI Manager: usage ledger, provider quotas, budgets, alerts,
-- hardware profiles/benchmarks, and security scan records.

CREATE TABLE IF NOT EXISTS ai_usage_records (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  agent_slug TEXT,
  cabinet_path TEXT,
  task_type TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL,
  actual_cost_usd REAL,
  billing_type TEXT NOT NULL DEFAULT 'unknown',
  latency_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'completed',
  fallback_from TEXT,
  request_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_created_at ON ai_usage_records(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_provider ON ai_usage_records(provider_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_agent ON ai_usage_records(agent_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_room ON ai_usage_records(cabinet_path, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_provider_quotas (
  provider_id TEXT PRIMARY KEY,
  verification_state TEXT NOT NULL DEFAULT 'unavailable',
  scope TEXT NOT NULL DEFAULT 'cabinet_only',
  billing_tier TEXT NOT NULL DEFAULT 'unknown',
  remaining_credits_usd REAL,
  used_credits_usd REAL,
  limit_credits_usd REAL,
  requests_used INTEGER,
  requests_limit INTEGER,
  tokens_used INTEGER,
  tokens_limit INTEGER,
  period_reset_at TEXT,
  raw_summary TEXT,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_budget_policies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_id TEXT,
  monthly_limit_usd REAL,
  warning_pct INTEGER NOT NULL DEFAULT 80,
  low_credit_threshold_usd REAL,
  action_on_exhausted TEXT NOT NULL DEFAULT 'warn',
  fallback_deployment_id TEXT,
  require_confirmation INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_alert_events (
  id TEXT PRIMARY KEY,
  policy_id TEXT,
  provider_id TEXT,
  severity TEXT NOT NULL DEFAULT 'warning',
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_alerts_created_at ON ai_alert_events(created_at DESC);

CREATE TABLE IF NOT EXISTS ai_hardware_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'local',
  endpoint_url TEXT,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  cpu_model TEXT NOT NULL,
  cpu_cores INTEGER NOT NULL,
  total_ram_bytes INTEGER NOT NULL,
  available_ram_bytes INTEGER NOT NULL,
  gpu_vendor TEXT,
  gpu_name TEXT,
  gpu_vram_bytes INTEGER,
  unified_memory INTEGER NOT NULL DEFAULT 0,
  memory_bandwidth_gbps REAL,
  backends_json TEXT NOT NULL DEFAULT '[]',
  last_probed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_hardware_benchmarks (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  quantization TEXT,
  context_length INTEGER NOT NULL,
  prompt_toks_per_sec REAL,
  decode_toks_per_sec REAL NOT NULL,
  memory_bytes INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_benchmarks_profile_model ON ai_hardware_benchmarks(profile_id, model_id);

CREATE TABLE IF NOT EXISTS ai_security_scans (
  id TEXT PRIMARY KEY,
  target_key TEXT NOT NULL,
  scanner TEXT NOT NULL,
  format TEXT NOT NULL,
  status TEXT NOT NULL,
  findings_json TEXT NOT NULL DEFAULT '[]',
  provenance_status TEXT NOT NULL DEFAULT 'not_applicable',
  provenance_identity TEXT,
  scanned_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_security_scans_target ON ai_security_scans(target_key, scanned_at DESC);
