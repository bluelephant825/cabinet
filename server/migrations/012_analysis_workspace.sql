-- Phase 0 unified data & knowledge-graph analysis workspace tables.
-- Artifacts themselves are stored atomically as portable JSON under
-- `<data_dir>/.cabinet-state/analysis/artifacts/<id>.json`; these tables
-- provide fast room-scoped listing, lookup, and derived-index tracking.

CREATE TABLE IF NOT EXISTS analysis_sessions (
  id TEXT PRIMARY KEY,
  room_path TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  conversation_id TEXT,
  artifact_path TEXT NOT NULL,
  step_count INTEGER NOT NULL DEFAULT 0,
  evidence_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_analysis_sessions_room_updated
  ON analysis_sessions(room_path, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_analysis_sessions_conversation
  ON analysis_sessions(conversation_id);

CREATE TABLE IF NOT EXISTS analysis_graph_indexes (
  cabinet_id TEXT PRIMARY KEY,
  backend TEXT NOT NULL,
  index_schema_version INTEGER NOT NULL,
  canonical_schema_version INTEGER NOT NULL,
  inventory_fingerprint TEXT NOT NULL,
  overrides_hash TEXT NOT NULL,
  graph_generated_at TEXT NOT NULL,
  last_sync_mode TEXT NOT NULL,
  node_count INTEGER NOT NULL DEFAULT 0,
  edge_count INTEGER NOT NULL DEFAULT 0,
  index_path TEXT NOT NULL,
  synced_at TEXT NOT NULL
);
