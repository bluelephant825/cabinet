use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::db::CabinetDb;
use cabinet_core::error::{CoreError, CoreResult};

pub const ANALYSIS_ARTIFACT_SCHEMA_VERSION: u32 = 1;

/// Scalar value inside a normalized tabular result (`AnalysisTable`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(untagged)]
pub enum AnalysisCell {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    String(String),
}

/// Engine- and renderer-independent tabular projection shared across Polars,
/// GraphEngine projections, ECharts specs, and notebook/report exporters.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisTable {
    pub columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub column_types: Vec<String>,
    pub rows: Vec<Vec<AnalysisCell>>,
    pub total_rows: usize,
    pub truncated: bool,
}

impl AnalysisTable {
    pub fn empty() -> Self {
        Self {
            columns: Vec::new(),
            column_types: Vec::new(),
            rows: Vec::new(),
            total_rows: 0,
            truncated: false,
        }
    }
}

/// Traceable provenance link connecting an observation or conclusion back to
/// underlying graph nodes, edges, wiki pages, raw sources, or dataset files.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceRef {
    pub id: String,
    /// `"graph_node" | "graph_edge" | "document" | "dataset" | "source"`
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dataset_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validation_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extractor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
}

/// Deterministic structural or statistical observation emitted by an engine
/// (explicitly separated from LLM semantic interpretation).
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StructuralObservation {
    pub id: String,
    /// `"tabular" | "graph_structure" | "document_match" | "caveat"`
    pub category: String,
    pub statement: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence_ids: Vec<String>,
}

/// Semantic conclusion authored by the LLM, explicitly grounded in prior step
/// IDs and traceable evidence references.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisConclusion {
    pub id: String,
    pub summary: String,
    #[serde(default)]
    pub supporting_step_ids: Vec<String>,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncertainty_notes: Option<String>,
}

/// Renderer-agnostic chart intent paired with an optional ECharts option config
/// (data is kept separate via `sourceStepId` / `table` so artifacts stay portable).
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisVisualization {
    pub id: String,
    pub title: String,
    pub chart_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_step_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub echarts_option: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bindings: Option<Value>,
}

/// Input scope attached to an analytical investigation.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisInput {
    /// `"dataset" | "wiki_graph" | "subgraph" | "document"`
    pub kind: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// Content hash (SHA-256 hex) of the original input file at investigation time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    /// Exact historical graph snapshot ID used during the investigation (for `wiki_graph`/`subgraph`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    /// Entity-overrides hash active when the graph was analysed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides_hash: Option<String>,
    /// Relative path under `.cabinet-state/analysis/` to the preserved immutable copy (dataset `.zst` or graph snapshot `.graph.json.zst`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserved_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subgraph_node_ids: Vec<String>,
}

/// Single executed analytical step inside an investigation.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisStep {
    pub id: String,
    pub tool: String,
    pub engine: String,
    pub params: Value,
    pub duration_ms: u64,
    pub executed_at: String,
    /// `"exact" | "approximate" | "truncated"` — distinguishes exact deterministic results from sampled/capped runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precision: Option<String>,
    /// Human-readable explanation when `precision` is `"approximate"` or `"truncated"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approximation_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<AnalysisTable>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub observations: Vec<StructuralObservation>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<EvidenceRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub caveats: Vec<String>,
}

/// Portable, engine- and renderer-independent Analysis Artifact persisted on disk.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisArtifact {
    pub schema_version: u32,
    pub id: String,
    pub room_path: String,
    pub title: String,
    /// Full, untruncated original research question/prompt authored by the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    /// Ordered list of all user prompts asked in this investigation session.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub inputs: Vec<AnalysisInput>,
    #[serde(default)]
    pub steps: Vec<AnalysisStep>,
    #[serde(default)]
    pub evidence: Vec<EvidenceRef>,
    #[serde(default)]
    pub observations: Vec<StructuralObservation>,
    #[serde(default)]
    pub visualizations: Vec<AnalysisVisualization>,
    #[serde(default)]
    pub conclusions: Vec<AnalysisConclusion>,
}

impl AnalysisArtifact {
    pub fn new(
        room_path: String,
        title: String,
        conversation_id: Option<String>,
        inputs: Vec<AnalysisInput>,
    ) -> Self {
        let now = Utc::now().to_rfc3339();
        Self {
            schema_version: ANALYSIS_ARTIFACT_SCHEMA_VERSION,
            id: Uuid::new_v4().to_string(),
            room_path,
            title,
            question: None,
            prompts: Vec::new(),
            conversation_id,
            created_at: now.clone(),
            updated_at: now,
            inputs,
            steps: Vec::new(),
            evidence: Vec::new(),
            observations: Vec::new(),
            visualizations: Vec::new(),
            conclusions: Vec::new(),
        }
    }

    pub fn push_step(&mut self, step: AnalysisStep) {
        self.updated_at = Utc::now().to_rfc3339();
        for ev in &step.evidence {
            if !self.evidence.iter().any(|existing| existing.id == ev.id) {
                self.evidence.push(ev.clone());
            }
        }
        self.observations.extend(step.observations.clone());
        self.steps.push(step);
    }
}

/// Lightweight summary returned by session listing endpoints.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisSessionSummary {
    pub id: String,
    pub room_path: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub step_count: usize,
    pub evidence_count: usize,
    pub created_at: String,
    pub updated_at: String,
}

/// Transport-agnostic tool descriptor suitable for both `AiManager` tool calling
/// and future MCP stdio exposure.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolDescriptor {
    pub name: String,
    /// `"tabular" | "graph" | "document"`
    pub category: String,
    pub description: String,
    pub read_only: bool,
    pub input_schema: Value,
}

/// Atomic file + SQLite index store for Analysis Artifacts under
/// `<data_dir>/.cabinet-state/analysis/artifacts/`.
#[derive(Clone)]
pub struct ArtifactStore {
    data_dir: PathBuf,
    db: CabinetDb,
}

impl ArtifactStore {
    pub fn new(data_dir: PathBuf, db: CabinetDb) -> Self {
        Self { data_dir, db }
    }

    fn artifacts_dir(&self) -> PathBuf {
        self.data_dir
            .join(".cabinet-state")
            .join("analysis")
            .join("artifacts")
    }

    fn artifact_path(&self, id: &str) -> CoreResult<PathBuf> {
        if id.is_empty()
            || id.len() > 128
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(CoreError::InvalidPath(format!(
                "Invalid analysis session id: {id}"
            )));
        }
        Ok(self.artifacts_dir().join(format!("{id}.json")))
    }

    pub fn save(&self, artifact: &AnalysisArtifact) -> CoreResult<()> {
        let dir = self.artifacts_dir();
        fs::create_dir_all(&dir)?;
        let target = self.artifact_path(&artifact.id)?;
        let tmp = dir.join(format!(".{}.tmp", Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(artifact)
            .map_err(|e| CoreError::Internal(format!("Serialize analysis artifact failed: {e}")))?;
        fs::write(&tmp, &bytes)?;
        fs::rename(&tmp, &target)?;

        let rel_path = target
            .strip_prefix(&self.data_dir)
            .unwrap_or(&target)
            .to_string_lossy()
            .replace('\\', "/");

        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO analysis_sessions
                    (id, room_path, title, conversation_id, artifact_path, step_count, evidence_count, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(id) DO UPDATE SET
                    room_path = excluded.room_path,
                    title = excluded.title,
                    conversation_id = excluded.conversation_id,
                    artifact_path = excluded.artifact_path,
                    step_count = excluded.step_count,
                    evidence_count = excluded.evidence_count,
                    updated_at = excluded.updated_at",
                params![
                    artifact.id,
                    artifact.room_path,
                    artifact.title,
                    artifact.conversation_id,
                    rel_path,
                    artifact.steps.len() as i64,
                    artifact.evidence.len() as i64,
                    artifact.created_at,
                    artifact.updated_at,
                ],
            )?;
            Ok(())
        })?;
        Ok(())
    }

    pub fn load(&self, id: &str) -> CoreResult<Option<AnalysisArtifact>> {
        let target = self.artifact_path(id)?;
        if !target.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&target)?;
        let parsed: AnalysisArtifact = serde_json::from_str(&raw)
            .map_err(|e| CoreError::Internal(format!("Corrupt analysis artifact {id}: {e}")))?;
        Ok(Some(parsed))
    }

    pub fn list(
        &self,
        room_path: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<AnalysisSessionSummary>> {
        let cap = limit.clamp(1, 200) as i64;
        self.db.with_conn(|conn| {
            let mut rows_out = Vec::new();
            if let Some(room) = room_path {
                let mut stmt = conn.prepare(
                    "SELECT id, room_path, title, conversation_id, step_count, evidence_count, created_at, updated_at
                     FROM analysis_sessions
                     WHERE room_path = ?1
                     ORDER BY updated_at DESC
                     LIMIT ?2",
                )?;
                let iter = stmt.query_map(params![room, cap], map_summary_row)?;
                for row in iter {
                    rows_out.push(row?);
                }
            } else {
                let mut stmt = conn.prepare(
                    "SELECT id, room_path, title, conversation_id, step_count, evidence_count, created_at, updated_at
                     FROM analysis_sessions
                     ORDER BY updated_at DESC
                     LIMIT ?1",
                )?;
                let iter = stmt.query_map(params![cap], map_summary_row)?;
                for row in iter {
                    rows_out.push(row?);
                }
            }
            Ok(rows_out)
        })
    }

    pub fn delete(&self, id: &str) -> CoreResult<bool> {
        let target = self.artifact_path(id)?;
        let existed_file = if target.exists() {
            fs::remove_file(&target)?;
            true
        } else {
            false
        };
        let deleted_rows = self.db.with_conn(|conn| {
            let count = conn.execute("DELETE FROM analysis_sessions WHERE id = ?1", params![id])?;
            Ok(count)
        })?;
        Ok(existed_file || deleted_rows > 0)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn exists(&self, id: &str) -> CoreResult<bool> {
        let target = self.artifact_path(id)?;
        if target.exists() {
            return Ok(true);
        }
        self.db.with_conn(|conn| {
            let found: Option<String> = conn
                .query_row(
                    "SELECT id FROM analysis_sessions WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(found.is_some())
        })
    }
}

fn map_summary_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AnalysisSessionSummary> {
    Ok(AnalysisSessionSummary {
        id: r.get(0)?,
        room_path: r.get(1)?,
        title: r.get(2)?,
        conversation_id: r.get(3)?,
        step_count: r.get::<_, i64>(4)?.max(0) as usize,
        evidence_count: r.get::<_, i64>(5)?.max(0) as usize,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}
