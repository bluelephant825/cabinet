use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::db::CabinetDb;
use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::events::EventBus;
use cabinet_core::search::SearchEngine;

use crate::artifact::{
    AnalysisArtifact, AnalysisCell, AnalysisConclusion, AnalysisInput, AnalysisSessionSummary,
    AnalysisStep, AnalysisTable, AnalysisVisualization, ArtifactStore, StructuralObservation,
    ToolDescriptor,
};
use crate::embeddings::{
    EmbeddingBudgetConfig, EmbeddingJobManager, EmbeddingJobStatus, EmbeddingStatusResponse,
    EmbeddingSyncRequest, embedding_index_path, list_embedding_providers, load_persisted_index,
};
use crate::export_ipynb::{
    ExportNotebookRequest, ExportNotebookResponse, NotebookDriftReport, check_notebook_drift,
    export_jupyter_notebook,
};
use crate::graph::petgraph_engine::PetgraphEngine;
use crate::graph::snapshots::{
    GraphSnapshotDiff, GraphSnapshotEntry, GraphSnapshotStore, RecoveredGraphSnapshot,
    SnapshotRetentionPolicy,
};
use crate::graph::{
    GraphBudgetConfig, GraphCentralityRequest, GraphCommunitiesRequest, GraphCompareRequest,
    GraphContradictionCascadeRequest, GraphEngine, GraphExecutionGuard, GraphIndexMeta,
    GraphKCoreRequest, GraphLinkCandidatesRequest, GraphOrphansRequest, GraphPatternsRequest,
    GraphPersonalizedPageRankRequest, GraphScopeFilter, GraphShortestPathRequest, GraphSyncReport,
    GraphTemporalRequest, GraphToolOutput, GraphTraverseRequest, WikiGraph,
    load_canonical_wiki_graph, load_canonical_wiki_graph_with_overrides,
};
use crate::report::{ExportReportRequest, ExportReportResponse, export_markdown_report};
use crate::retrieval::{
    DocReadExcerptRequest, DocSearchRequest, execute_doc_read_excerpt, execute_doc_search,
};
use crate::semantic::{
    GraphSemanticBridgesRequest, GraphSemanticClustersRequest, run_graph_semantic_bridges,
    run_graph_semantic_clusters,
};
use crate::tabular::{
    TabularAnomaliesRequest, TabularCorrelationRequest, TabularDistributionRequest,
    TabularExecutionOutput, TabularProfileRequest, TabularQueryRequest, TabularTimeseriesRequest,
    execute_anomalies, execute_correlation, execute_distribution, execute_profile, execute_query,
    execute_timeseries,
};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisStatusResponse {
    pub tabular_engine: String,
    pub default_graph_engine: String,
    pub available_graph_engines: Vec<String>,
    pub ladybug_compiled: bool,
    pub tool_count: usize,
    pub graph_budget: GraphBudgetConfig,
    pub snapshot_retention: SnapshotRetentionPolicy,
    #[serde(default)]
    pub synced_indexes: Vec<GraphIndexMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSyncRequest {
    /// Virtual path to canonical `wiki/graph.json` (defaults to `"wiki/graph.json"`).
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    /// Optional explicit backend (`"petgraph"` or `"ladybug"` when compiled with `ladybug` feature).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
}

fn default_graph_path() -> String {
    "wiki/graph.json".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteToolRequest {
    pub tool: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_path: Option<String>,
    /// Optional override for the graph backend (`"petgraph"` or `"ladybug"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_backend: Option<String>,
    /// Optional client-supplied run identifier so the caller can cancel an in-flight execution.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Optional per-request execution timeout override in milliseconds (clamped to 50..60_000 ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_execution_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteToolResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub step: AnalysisStep,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlannedStep {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub tool: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunInvestigationRequest {
    pub title: String,
    #[serde(default)]
    pub room_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub inputs: Vec<AnalysisInput>,
    pub steps: Vec<PlannedStep>,
    #[serde(default)]
    pub visualizations: Vec<AnalysisVisualization>,
    #[serde(default)]
    pub conclusions: Vec<AnalysisConclusion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_backend: Option<String>,
    /// Optional client-supplied run identifier so the caller can cancel an in-flight investigation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Optional per-investigation graph execution timeout override in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_execution_ms: Option<u64>,
}

struct ActiveRunLease {
    run_id: String,
    registry: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl Drop for ActiveRunLease {
    fn drop(&mut self) {
        if let Ok(mut map) = self.registry.lock() {
            map.remove(&self.run_id);
        }
    }
}

/// Transport-independent unified Analysis Orchestrator.
/// Can be called from `cabinetd` OpenAPI HTTP handlers, `AiManager` chat loops,
/// or a future `cabinet-analysis mcp` stdio server without duplicating logic.
#[derive(Clone)]
pub struct AnalysisOrchestrator {
    data_dir: PathBuf,
    db: CabinetDb,
    search: SearchEngine,
    events: EventBus,
    artifacts: ArtifactStore,
    snapshots: GraphSnapshotStore,
    embeddings: EmbeddingJobManager,
    engines: Arc<Mutex<HashMap<String, Box<dyn GraphEngine>>>>,
    default_graph_budget: GraphBudgetConfig,
    active_runs: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl AnalysisOrchestrator {
    pub fn new(
        data_dir: PathBuf,
        db: CabinetDb,
        search: SearchEngine,
        events: EventBus,
    ) -> Self {
        let artifacts = ArtifactStore::new(data_dir.clone(), db.clone());
        let snapshots = GraphSnapshotStore::new(&data_dir);
        Self {
            data_dir,
            db,
            search,
            events,
            artifacts,
            snapshots,
            embeddings: EmbeddingJobManager::new(),
            engines: Arc::new(Mutex::new(HashMap::new())),
            default_graph_budget: GraphBudgetConfig::default(),
            active_runs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn embedding_status(&self, graph_path: &str) -> CoreResult<EmbeddingStatusResponse> {
        let idx_path = embedding_index_path(&self.data_dir, graph_path);
        let persisted = load_persisted_index(&idx_path).ok().flatten();
        let disk_bytes = std::fs::metadata(&idx_path).map(|m| m.len()).unwrap_or(0);
        let (active_spec, item_count, est_mem, graph_fp) = match persisted {
            Some(p) => {
                let items = p.records.len();
                let mem = items * p.spec.dimensions * std::mem::size_of::<f32>() + items * 192;
                (Some(p.spec), items, mem, Some(p.graph_fingerprint))
            }
            None => (None, 0, 0, None),
        };
        Ok(EmbeddingStatusResponse {
            index_exists: active_spec.is_some(),
            active_spec,
            index_path: idx_path
                .strip_prefix(&self.data_dir)
                .ok()
                .map(|p| p.to_string_lossy().to_string()),
            item_count,
            index_size_bytes: disk_bytes,
            estimated_memory_bytes: est_mem,
            graph_fingerprint: graph_fp,
            cloud_embeddings_enabled_by_default: false,
            budget: EmbeddingBudgetConfig::default(),
            available_providers: list_embedding_providers(&self.data_dir),
            active_jobs: self.embeddings.list_jobs(),
        })
    }

    pub fn sync_embeddings(&self, req: &EmbeddingSyncRequest) -> CoreResult<EmbeddingJobStatus> {
        let (status, _) = self.embeddings.sync_graph_embeddings(&self.data_dir, req)?;
        Ok(status)
    }

    pub fn get_embedding_job(&self, job_id: &str) -> Option<EmbeddingJobStatus> {
        self.embeddings.get_job(job_id)
    }

    pub fn cancel_embedding_job(&self, job_id: &str) -> bool {
        self.embeddings.cancel_job(job_id)
    }

    pub fn graph_budget(&self) -> GraphBudgetConfig {
        self.default_graph_budget.clone()
    }

    /// Cooperatively cancel an active analysis run by `run_id`.
    /// Returns `true` if a matching active run was found and signalled.
    pub fn cancel_run(&self, run_id: &str) -> bool {
        if let Ok(map) = self.active_runs.lock() {
            if let Some(flag) = map.get(run_id) {
                flag.store(true, Ordering::Relaxed);
                return true;
            }
        }
        false
    }

    fn begin_run(
        &self,
        run_id: Option<&str>,
        max_execution_ms: Option<u64>,
    ) -> (GraphExecutionGuard, ActiveRunLease) {
        let id = run_id
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("run_{}", &Uuid::new_v4().to_string()[..8]));
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = self.active_runs.lock() {
            map.insert(id.clone(), Arc::clone(&flag));
        }
        let mut cfg = self.default_graph_budget.clone();
        if let Some(ms) = max_execution_ms {
            cfg.max_execution_ms = ms;
        }
        let guard = GraphExecutionGuard::new(cfg, flag);
        let lease = ActiveRunLease {
            run_id: id,
            registry: Arc::clone(&self.active_runs),
        };
        (guard, lease)
    }

    pub fn save_artifact(&self, artifact: &AnalysisArtifact) -> CoreResult<()> {
        self.artifacts.save(artifact)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn status(&self) -> CoreResult<AnalysisStatusResponse> {
        let mut available = vec!["petgraph".to_string()];
        let ladybug_compiled = cfg!(feature = "ladybug");
        if ladybug_compiled {
            available.push("ladybug".to_string());
        }
        let synced_indexes = self.list_synced_indexes()?;
        Ok(AnalysisStatusResponse {
            tabular_engine: "polars".to_string(),
            default_graph_engine: "petgraph".to_string(),
            available_graph_engines: available,
            ladybug_compiled,
            tool_count: self.list_tools().len(),
            graph_budget: self.default_graph_budget.clone(),
            snapshot_retention: self.snapshots.policy(),
            synced_indexes,
        })
    }

    pub fn list_tools(&self) -> Vec<ToolDescriptor> {
        vec![
            ToolDescriptor {
                name: "tabular_profile".into(),
                category: "tabular".into(),
                description: "Profile a room dataset (CSV, TSV, Parquet, JSON, NDJSON, Excel .xlsx/.xlsm via xlsx-sidecar without executing macros, Markdown table, or prior step:<id>) with schema, null rates, distinct counts, numeric stats, and sample rows.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["source"],
                    "properties": {
                        "source": {
                            "type": "object",
                            "required": ["path"],
                            "properties": {
                                "path": { "type": "string" },
                                "format": { "type": "string" },
                                "tableIndex": { "type": "integer" },
                                "sheet": { "type": "string" },
                                "sheets": { "type": "array", "items": { "type": "string" } },
                                "headerRow": { "type": "integer", "minimum": 0 }
                            }
                        },
                        "sampleRows": { "type": "integer", "minimum": 1, "maximum": 100 }
                    }
                }),
            },
            ToolDescriptor {
                name: "tabular_query".into(),
                category: "tabular".into(),
                description: "Run a validated Polars LazyFrame pipeline (select, filter, derive, join, groupBy, aggregates, sort, limit) over room datasets or prior step outputs (step:<id>).".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["source"],
                    "properties": {
                        "source": { "type": "object", "required": ["path"] },
                        "select": { "type": "array", "items": { "type": "string" } },
                        "filter": { "type": "array" },
                        "derive": { "type": "array" },
                        "join": { "type": "object" },
                        "groupBy": { "type": "array", "items": { "type": "string" } },
                        "aggregates": { "type": "array" },
                        "sort": { "type": "array" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 10000 }
                    }
                }),
            },
            ToolDescriptor {
                name: "tabular_distribution".into(),
                category: "tabular".into(),
                description: "Compute a numeric histogram or categorical frequency table for one column.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["source", "column"],
                    "properties": {
                        "source": { "type": "object", "required": ["path"] },
                        "column": { "type": "string" },
                        "bins": { "type": "integer", "minimum": 2, "maximum": 100 },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 200 }
                    }
                }),
            },
            ToolDescriptor {
                name: "tabular_correlation".into(),
                category: "tabular".into(),
                description: "Compute pairwise Pearson correlations across numeric columns.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["source"],
                    "properties": {
                        "source": { "type": "object", "required": ["path"] },
                        "columns": { "type": "array", "items": { "type": "string" } }
                    }
                }),
            },
            ToolDescriptor {
                name: "tabular_timeseries".into(),
                category: "tabular".into(),
                description: "Aggregate a numeric metric by day/week/month/quarter/year with optional rolling mean and period-over-period delta.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["source", "dateColumn", "valueColumn"],
                    "properties": {
                        "source": { "type": "object", "required": ["path"] },
                        "dateColumn": { "type": "string" },
                        "valueColumn": { "type": "string" },
                        "bucket": { "type": "string", "enum": ["day", "week", "month", "quarter", "year"] },
                        "agg": { "type": "string", "enum": ["sum", "mean", "count", "min", "max"] },
                        "rollingWindow": { "type": "integer", "minimum": 2 }
                    }
                }),
            },
            ToolDescriptor {
                name: "tabular_anomalies".into(),
                category: "tabular".into(),
                description: "Detect statistical outliers and rolling change-points in a numeric column using modified Z-score (MAD), Z-score, IQR fences, or rolling-window deviations.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["source", "column"],
                    "properties": {
                        "source": { "type": "object", "required": ["path"] },
                        "column": { "type": "string" },
                        "labelColumn": { "type": "string" },
                        "method": { "type": "string", "enum": ["modified_zscore", "zscore", "iqr", "rolling"] },
                        "threshold": { "type": "number" },
                        "rollingWindow": { "type": "integer", "minimum": 3, "maximum": 200 },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 500 }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_schema".into(),
                category: "graph".into(),
                description: "Inspect LLM Wiki knowledge graph node types, edge types, provenance breakdown, validation statuses, and community counts.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "graphPath": { "type": "string" },
                        "subgraphNodeIds": { "type": "array", "items": { "type": "string" } },
                        "includeInferred": { "type": "boolean" },
                        "minConfidence": { "type": "number" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_traverse".into(),
                category: "graph".into(),
                description: "Explore 1-4 hop relationships around a knowledge-graph entity, page, topic, or claim with traceable evidence quotes.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["node"],
                    "properties": {
                        "node": { "type": "string" },
                        "hops": { "type": "integer", "minimum": 1, "maximum": 4 },
                        "maxNodes": { "type": "integer", "minimum": 1, "maximum": 500 },
                        "graphPath": { "type": "string" },
                        "subgraphNodeIds": { "type": "array", "items": { "type": "string" } },
                        "includeInferred": { "type": "boolean" },
                        "minConfidence": { "type": "number" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_shortest_path".into(),
                category: "graph".into(),
                description: "Find the shortest typed connection chain between two nodes in the knowledge graph with supporting evidence quotes.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["from", "to"],
                    "properties": {
                        "from": { "type": "string" },
                        "to": { "type": "string" },
                        "includeClaims": { "type": "boolean" },
                        "graphPath": { "type": "string" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_centrality".into(),
                category: "graph".into(),
                description: "Rank influential or bridge nodes by degree, PageRank, Brandes betweenness centrality, or incoming-reference-to-supporting-source ratio.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "metric": { "type": "string", "enum": ["degree", "pagerank", "betweenness", "support_ratio"] },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "graphPath": { "type": "string" },
                        "subgraphNodeIds": { "type": "array", "items": { "type": "string" } }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_communities".into(),
                category: "graph".into(),
                description: "Summarize Louvain clusters, internal/external edge density, top hubs, and cross-community bridge counts.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "topK": { "type": "integer", "minimum": 1, "maximum": 100 },
                        "graphPath": { "type": "string" },
                        "subgraphNodeIds": { "type": "array", "items": { "type": "string" } }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_patterns".into(),
                category: "graph".into(),
                description: "Detect recurring structural motifs: active contradiction edges, co-mentioned-but-unlinked concept pairs, and claim-support chains.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "enum": ["contradictions", "unlinked_comentions", "claim_chains", "all"] },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 100 },
                        "graphPath": { "type": "string" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_orphans".into(),
                category: "graph".into(),
                description: "Identify isolated nodes with zero edges and content pages with zero incoming links.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "graphPath": { "type": "string" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_compare".into(),
                category: "graph".into(),
                description: "Compare two historical graph snapshots (from .cabinet-state/analysis/snapshots/), two communities, or two selected subgraphs for structural deltas, rank movers, and bridges.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "mode": { "type": "string", "enum": ["snapshots", "communities", "subgraphs"] },
                        "fromSnapshotId": { "type": "string" },
                        "toSnapshotId": { "type": "string" },
                        "communityA": { "type": "integer" },
                        "communityB": { "type": "integer" },
                        "groupANodeIds": { "type": "array", "items": { "type": "string" } },
                        "groupBNodeIds": { "type": "array", "items": { "type": "string" } },
                        "graphPath": { "type": "string" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_temporal_analysis".into(),
                category: "graph".into(),
                description: "Analyze knowledge graph growth and evolution over time by bucketing node/edge timestamps and mandatory historical snapshots into ECharts-ready timeline series.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "bucket": { "type": "string", "enum": ["day", "week", "month", "quarter", "year"] },
                        "includeSnapshots": { "type": "boolean" },
                        "graphPath": { "type": "string" },
                        "subgraphNodeIds": { "type": "array", "items": { "type": "string" } }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_link_candidates".into(),
                category: "graph".into(),
                description: "Predict potentially missing knowledge-graph links using Common Neighbors, Adamic-Adar, Jaccard coefficient, and Resource Allocation with shared-neighbor explanations.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "node": { "type": "string" },
                        "method": { "type": "string", "enum": ["combined", "adamic_adar", "common_neighbors", "jaccard", "resource_allocation"] },
                        "minShared": { "type": "integer", "minimum": 1 },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 100 },
                        "graphPath": { "type": "string" },
                        "subgraphNodeIds": { "type": "array", "items": { "type": "string" } }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_semantic_bridges".into(),
                category: "semantic".into(),
                description: "Discover candidate semantic bridges between structurally distant or disconnected concepts using Cabinet's local-first embedding index. Always returns hypotheses requiring user review accompanied by source evidence.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "graphPath": { "type": "string" },
                        "minSimilarity": { "type": "number", "minimum": 0.1, "maximum": 0.99 },
                        "minGraphDistance": { "type": "integer", "minimum": 2, "maximum": 12 },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 100 },
                        "scope": { "type": "object" },
                        "embeddingSelection": { "type": "object" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_semantic_clusters".into(),
                category: "semantic".into(),
                description: "Group semantically related documents, entities, and claims across differing terminology and structural graph communities using Cabinet's local-first embedding index.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "graphPath": { "type": "string" },
                        "similarityThreshold": { "type": "number", "minimum": 0.1, "maximum": 0.99 },
                        "minClusterSize": { "type": "integer", "minimum": 2, "maximum": 100 },
                        "maxClusters": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "scope": { "type": "object" },
                        "embeddingSelection": { "type": "object" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_personalized_pagerank".into(),
                category: "graph".into(),
                description: "Compute Personalized PageRank seeded from selected nodes, an active document path, or a selected subgraph to rank the most relevant surrounding concepts.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "graphPath": { "type": "string" },
                        "seedNodeIds": { "type": "array", "items": { "type": "string" } },
                        "seedPagePath": { "type": "string" },
                        "damping": { "type": "number", "minimum": 0.1, "maximum": 0.99 },
                        "maxIterations": { "type": "integer", "minimum": 5, "maximum": 100 },
                        "excludeSeeds": { "type": "boolean" },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "scope": { "type": "object" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_contradiction_cascade".into(),
                category: "graph".into(),
                description: "Trace downstream claims, entities, and pages that depend on contested, contradicted, or superseded sources (or hypothetical user-selected seed nodes) with fragility scores and cascade paths.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "graphPath": { "type": "string" },
                        "seedNodeIds": { "type": "array", "items": { "type": "string" } },
                        "maxDepth": { "type": "integer", "minimum": 1, "maximum": 8 },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "scope": { "type": "object" }
                    }
                }),
            },
            ToolDescriptor {
                name: "graph_k_core".into(),
                category: "graph".into(),
                description: "Run exact linear-time k-core decomposition to reveal the resilient innermost backbone core vs periphery shells of the knowledge graph.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "graphPath": { "type": "string" },
                        "minCore": { "type": "integer", "minimum": 0 },
                        "topK": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "scope": { "type": "object" }
                    }
                }),
            },
            ToolDescriptor {
                name: "doc_search".into(),
                category: "document".into(),
                description: "Full-text search across Cabinet markdown documents (SQLite FTS5) to retrieve supporting documents and excerpts.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "query": { "type": "string" },
                        "cabinet": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                    }
                }),
            },
            ToolDescriptor {
                name: "doc_read_excerpt".into(),
                category: "document".into(),
                description: "Read a bounded line excerpt from a room-confined markdown page or source document for verbatim evidence verification.".into(),
                read_only: true,
                input_schema: json!({
                    "type": "object",
                    "required": ["pagePath"],
                    "properties": {
                        "pagePath": { "type": "string" },
                        "needle": { "type": "string" },
                        "startLine": { "type": "integer", "minimum": 1 },
                        "maxLines": { "type": "integer", "minimum": 1, "maximum": 200 }
                    }
                }),
            },
        ]
    }

    fn resolve_backend_name(&self, requested: Option<&str>) -> CoreResult<&'static str> {
        match requested.unwrap_or("petgraph") {
            "petgraph" => Ok("petgraph"),
            "ladybug" => {
                #[cfg(feature = "ladybug")]
                {
                    Ok("ladybug")
                }
                #[cfg(not(feature = "ladybug"))]
                {
                    Err(CoreError::InvalidPath(
                        "LadybugDB backend is not enabled in this build (compile with `--features ladybug`); use 'petgraph' instead.".into(),
                    ))
                }
            }
            other => Err(CoreError::InvalidPath(format!(
                "Unknown graph backend '{other}'. Supported: petgraph{}",
                if cfg!(feature = "ladybug") {
                    ", ladybug"
                } else {
                    ""
                }
            ))),
        }
    }

    fn index_dir_for(&self, graph_path: &str, backend: &str) -> PathBuf {
        let slug = graph_path
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() {
                    c.to_ascii_lowercase()
                } else {
                    '_'
                }
            })
            .collect::<String>();
        self.data_dir
            .join(".cabinet-state")
            .join("analysis")
            .join(format!("{backend}_{slug}"))
    }

    /// Scan persisted `AnalysisArtifact`s under `.cabinet-state/analysis/artifacts/` and collect
    /// every referenced `snapshot_id` so automatic snapshot pruning protects reproducibility.
    pub fn collect_pinned_snapshot_ids(&self) -> HashSet<String> {
        let mut pinned = HashSet::new();
        let dir = self
            .data_dir
            .join(".cabinet-state")
            .join("analysis")
            .join("artifacts");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return pinned;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(art) = serde_json::from_str::<AnalysisArtifact>(&raw) else {
                continue;
            };
            for inp in &art.inputs {
                if let Some(ref sid) = inp.snapshot_id {
                    pinned.insert(sid.clone());
                }
            }
            for step in &art.steps {
                if let Some(sid) = step.params.get("fromSnapshotId").and_then(|v| v.as_str()) {
                    pinned.insert(sid.to_string());
                }
                if let Some(sid) = step.params.get("toSnapshotId").and_then(|v| v.as_str()) {
                    pinned.insert(sid.to_string());
                }
            }
        }
        pinned
    }

    /// Return the latest captured graph snapshot entry + relative preserved path for a room graph.
    pub fn latest_graph_snapshot_info(
        &self,
        graph_path: &str,
    ) -> CoreResult<Option<(GraphSnapshotEntry, String)>> {
        let (canonical, _) = load_canonical_wiki_graph(&self.data_dir, graph_path)?;
        let Some(latest) = self.snapshots.latest(&canonical.cabinet_id)? else {
            return Ok(None);
        };
        let rel = self
            .snapshots
            .relative_payload_path(&canonical.cabinet_id, &latest.file_name);
        Ok(Some((latest, rel)))
    }

    fn ensure_synced_engine(
        &self,
        graph_path: &str,
        backend_req: Option<&str>,
    ) -> CoreResult<(String, GraphSyncReport)> {
        let backend = self.resolve_backend_name(backend_req)?;
        let (canonical, overrides_hash, entity_overrides) =
            load_canonical_wiki_graph_with_overrides(&self.data_dir, graph_path)?;
        let key = format!("{backend}:{graph_path}");
        let idx_dir = self.index_dir_for(graph_path, backend);

        let mut guard = self.engines.lock().unwrap();
        if !guard.contains_key(&key) {
            let engine: Box<dyn GraphEngine> = match backend {
                #[cfg(feature = "ladybug")]
                "ladybug" => Box::new(crate::graph::ladybug_engine::LadybugEngine::open(&idx_dir)?),
                _ => Box::new(PetgraphEngine::open(&idx_dir)?),
            };
            guard.insert(key.clone(), engine);
        }
        let engine = guard.get_mut(&key).unwrap();
        let report = engine.sync(&canonical, &overrides_hash)?;
        drop(guard);

        // Mandatory compact, versioned historical snapshot under `.cabinet-state/analysis/snapshots/`
        // whenever `(inventoryFingerprint, overridesHash)` changes, protecting any snapshot pinned
        // by existing AnalysisArtifacts or exported notebooks from automatic pruning.
        let pinned_ids = self.collect_pinned_snapshot_ids();
        self.snapshots.capture_if_changed_with_pinned(
            &canonical,
            &overrides_hash,
            &entity_overrides,
            &pinned_ids,
        )?;

        self.record_graph_index_meta(&report.meta, &idx_dir)?;
        Ok((key, report))
    }

    pub fn list_graph_snapshots(&self, graph_path: &str) -> CoreResult<Vec<GraphSnapshotEntry>> {
        let (canonical, _) = load_canonical_wiki_graph(&self.data_dir, graph_path)?;
        self.snapshots.list(&canonical.cabinet_id)
    }

    pub fn diff_graph_snapshots(
        &self,
        graph_path: &str,
        from_snapshot_id: &str,
        to_snapshot_id: &str,
    ) -> CoreResult<GraphSnapshotDiff> {
        let (canonical, _) = load_canonical_wiki_graph(&self.data_dir, graph_path)?;
        self.snapshots
            .diff(&canonical.cabinet_id, from_snapshot_id, to_snapshot_id)
    }

    pub fn recover_graph_snapshot(
        &self,
        graph_path: &str,
        snapshot_id: &str,
    ) -> CoreResult<WikiGraph> {
        let (canonical, _) = load_canonical_wiki_graph(&self.data_dir, graph_path)?;
        self.snapshots.recover(&canonical.cabinet_id, snapshot_id)
    }

    pub fn recover_graph_snapshot_full(
        &self,
        graph_path: &str,
        snapshot_id: &str,
    ) -> CoreResult<RecoveredGraphSnapshot> {
        let (canonical, _) = load_canonical_wiki_graph(&self.data_dir, graph_path)?;
        self.snapshots
            .recover_full(&canonical.cabinet_id, snapshot_id)
    }

    pub fn export_session_report(
        &self,
        session_id: &str,
        req: &ExportReportRequest,
    ) -> CoreResult<ExportReportResponse> {
        let artifact = self
            .artifacts
            .load(session_id)?
            .ok_or_else(|| CoreError::NotFound(format!("Analysis session '{session_id}' not found")))?;
        let out = export_markdown_report(&self.data_dir, &artifact, req)?;
        self.events
            .publish("files", "page:written", Some(out.path.clone()));
        Ok(out)
    }

    pub fn export_session_notebook(
        &self,
        session_id: &str,
        req: &ExportNotebookRequest,
    ) -> CoreResult<ExportNotebookResponse> {
        let artifact = self
            .artifacts
            .load(session_id)?
            .ok_or_else(|| CoreError::NotFound(format!("Analysis session '{session_id}' not found")))?;
        let out = export_jupyter_notebook(&self.data_dir, &artifact, &self.snapshots, req)?;
        self.events
            .publish("files", "page:written", Some(out.path.clone()));
        Ok(out)
    }

    pub fn check_notebook_drift(&self, notebook_path: &str) -> CoreResult<NotebookDriftReport> {
        check_notebook_drift(&self.data_dir, notebook_path)
    }

    /// Compare two mandatory historical graph snapshots (either explicitly provided or the two most recent).
    fn compare_graph_snapshots_step(
        &self,
        gpath: &str,
        req: &GraphCompareRequest,
    ) -> CoreResult<GraphToolOutput> {
        let (canonical, _) = load_canonical_wiki_graph(&self.data_dir, gpath)?;
        let list = self.snapshots.list(&canonical.cabinet_id)?;
        if list.len() < 2 {
            return Err(CoreError::InvalidPath(
                "Snapshot comparison requires at least 2 captured historical snapshots for this cabinet.".into(),
            ));
        }
        let to_id = req
            .to_snapshot_id
            .clone()
            .unwrap_or_else(|| list[0].snapshot_id.clone());
        let from_id = req
            .from_snapshot_id
            .clone()
            .unwrap_or_else(|| list[1].snapshot_id.clone());

        let diff = self.snapshots.diff(&canonical.cabinet_id, &from_id, &to_id)?;
        let snap_from = self.snapshots.recover_full(&canonical.cabinet_id, &from_id)?;
        let snap_to = self.snapshots.recover_full(&canonical.cabinet_id, &to_id)?;

        // Compute top degree rank movers between snapshots
        let deg_from: HashMap<&str, i64> = snap_from
            .graph
            .nodes
            .iter()
            .map(|n| (n.id.as_str(), n.degree.unwrap_or(0) as i64))
            .collect();
        let mut movers: Vec<(String, String, i64, i64, i64)> = snap_to
            .graph
            .nodes
            .iter()
            .filter_map(|n| {
                let d_to = n.degree.unwrap_or(0) as i64;
                let d_from = *deg_from.get(n.id.as_str()).unwrap_or(&0);
                let delta = d_to - d_from;
                if delta != 0 {
                    Some((n.id.clone(), n.name.clone(), d_from, d_to, delta))
                } else {
                    None
                }
            })
            .collect();
        movers.sort_by(|a, b| b.4.abs().cmp(&a.4.abs()).then_with(|| a.0.cmp(&b.0)));
        movers.truncate(15);

        let mut rows = vec![
            vec![
                AnalysisCell::String("added_nodes".into()),
                AnalysisCell::Int(diff.added_nodes as i64),
            ],
            vec![
                AnalysisCell::String("updated_nodes".into()),
                AnalysisCell::Int(diff.updated_nodes as i64),
            ],
            vec![
                AnalysisCell::String("removed_nodes".into()),
                AnalysisCell::Int(diff.removed_nodes as i64),
            ],
            vec![
                AnalysisCell::String("added_edges".into()),
                AnalysisCell::Int(diff.added_edges as i64),
            ],
            vec![
                AnalysisCell::String("updated_edges".into()),
                AnalysisCell::Int(diff.updated_edges as i64),
            ],
            vec![
                AnalysisCell::String("removed_edges".into()),
                AnalysisCell::Int(diff.removed_edges as i64),
            ],
            vec![
                AnalysisCell::String("overrides_changed".into()),
                AnalysisCell::Int(if diff.overrides_changed { 1 } else { 0 }),
            ],
        ];
        for (k, v) in &diff.node_type_delta {
            rows.push(vec![
                AnalysisCell::String(format!("node_type_delta:{k}")),
                AnalysisCell::Int(*v),
            ]);
        }
        for (k, v) in &diff.edge_type_delta {
            rows.push(vec![
                AnalysisCell::String(format!("edge_type_delta:{k}")),
                AnalysisCell::Int(*v),
            ]);
        }

        let table = AnalysisTable {
            columns: vec!["metric".into(), "delta".into()],
            column_types: vec!["String".into(), "Int64".into()],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Snapshot diff ({from_id} -> {to_id}): +{} / ~{} / -{} nodes, +{} / ~{} / -{} edges (overrides changed: {}).",
                diff.added_nodes,
                diff.updated_nodes,
                diff.removed_nodes,
                diff.added_edges,
                diff.updated_edges,
                diff.removed_edges,
                diff.overrides_changed
            ),
            metrics: Some(serde_json::to_value(&diff).unwrap_or(Value::Null)),
            evidence_ids: Vec::new(),
        };

        Ok(GraphToolOutput {
            engine_name: "snapshots".into(),
            table,
            data: json!({
                "mode": "snapshots",
                "diff": diff,
                "fromOverrideCount": snap_from.entity_overrides.len(),
                "toOverrideCount": snap_to.entity_overrides.len(),
                "degreeMovers": movers.into_iter().map(|(id, name, d0, d1, d)| json!({
                    "id": id, "name": name, "fromDegree": d0, "toDegree": d1, "delta": d
                })).collect::<Vec<_>>(),
            }),
            observations: vec![obs],
            evidence: Vec::new(),
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    pub fn sync_graph(&self, req: &GraphSyncRequest) -> CoreResult<GraphSyncReport> {
        let (_, report) = self.ensure_synced_engine(&req.graph_path, req.backend.as_deref())?;
        self.events
            .publish("analysis", "graph_index:synced", Some(req.graph_path.clone()));
        Ok(report)
    }

    fn record_graph_index_meta(&self, meta: &GraphIndexMeta, index_dir: &Path) -> CoreResult<()> {
        let rel = index_dir
            .strip_prefix(&self.data_dir)
            .unwrap_or(index_dir)
            .to_string_lossy()
            .replace('\\', "/");
        let pk = format!("{}:{}", meta.backend, meta.cabinet_id);
        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO analysis_graph_indexes
                    (cabinet_id, backend, index_schema_version, canonical_schema_version, inventory_fingerprint, overrides_hash, graph_generated_at, last_sync_mode, node_count, edge_count, index_path, synced_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(cabinet_id) DO UPDATE SET
                    backend = excluded.backend,
                    index_schema_version = excluded.index_schema_version,
                    canonical_schema_version = excluded.canonical_schema_version,
                    inventory_fingerprint = excluded.inventory_fingerprint,
                    overrides_hash = excluded.overrides_hash,
                    graph_generated_at = excluded.graph_generated_at,
                    last_sync_mode = excluded.last_sync_mode,
                    node_count = excluded.node_count,
                    edge_count = excluded.edge_count,
                    index_path = excluded.index_path,
                    synced_at = excluded.synced_at",
                params![
                    pk,
                    meta.backend,
                    meta.index_schema_version as i64,
                    meta.canonical_schema_version as i64,
                    meta.inventory_fingerprint,
                    meta.overrides_hash,
                    meta.graph_generated_at,
                    meta.last_sync_mode,
                    meta.node_count as i64,
                    meta.edge_count as i64,
                    rel,
                    meta.synced_at,
                ],
            )?;
            Ok(())
        })
    }

    fn list_synced_indexes(&self) -> CoreResult<Vec<GraphIndexMeta>> {
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT cabinet_id, backend, index_schema_version, canonical_schema_version,
                        inventory_fingerprint, overrides_hash, graph_generated_at, last_sync_mode,
                        node_count, edge_count, synced_at
                 FROM analysis_graph_indexes
                 ORDER BY synced_at DESC",
            )?;
            let iter = stmt.query_map([], |r| {
                let raw_id: String = r.get(0)?;
                let cabinet_id = raw_id
                    .split_once(':')
                    .map(|(_, rest)| rest.to_string())
                    .unwrap_or(raw_id);
                Ok(GraphIndexMeta {
                    cabinet_id,
                    backend: r.get(1)?,
                    index_schema_version: r.get::<_, i64>(2)?.max(0) as u32,
                    canonical_schema_version: r.get::<_, i64>(3)?.max(0) as u32,
                    inventory_fingerprint: r.get(4)?,
                    overrides_hash: r.get(5)?,
                    graph_generated_at: r.get(6)?,
                    last_sync_mode: r.get(7)?,
                    node_count: r.get::<_, i64>(8)?.max(0) as usize,
                    edge_count: r.get::<_, i64>(9)?.max(0) as usize,
                    synced_at: r.get(10)?,
                })
            })?;
            let mut out = Vec::new();
            for item in iter {
                out.push(item?);
            }
            Ok(out)
        })
    }

    fn build_tabular_step(
        id: String,
        tool: &str,
        params: Value,
        start: Instant,
        executed_at: String,
        out: TabularExecutionOutput,
    ) -> AnalysisStep {
        let truncated = out.table.truncated;
        AnalysisStep {
            id,
            tool: tool.into(),
            engine: "polars".into(),
            params,
            duration_ms: start.elapsed().as_millis() as u64,
            executed_at,
            precision: Some(if truncated { "truncated" } else { "exact" }.into()),
            approximation_reason: if truncated {
                Some(format!(
                    "Tabular preview truncated to {} of {} rows.",
                    out.table.rows.len(),
                    out.table.total_rows
                ))
            } else {
                None
            },
            table: Some(out.table),
            data: out.data,
            observations: out.observations,
            evidence: out.evidence,
            caveats: out.caveats,
        }
    }

    fn build_graph_step(
        id: String,
        tool: &str,
        params: Value,
        start: Instant,
        executed_at: String,
        out: GraphToolOutput,
    ) -> AnalysisStep {
        AnalysisStep {
            id,
            tool: tool.into(),
            engine: out.engine_name,
            params,
            duration_ms: start.elapsed().as_millis() as u64,
            executed_at,
            precision: Some(out.precision),
            approximation_reason: out.approximation_reason,
            table: Some(out.table),
            data: Some(out.data),
            observations: out.observations,
            evidence: out.evidence,
            caveats: out.caveats,
        }
    }

    fn execute_single_step(
        &self,
        tool: &str,
        params_val: Value,
        step_id: Option<String>,
        prior_tables: &HashMap<String, AnalysisTable>,
        graph_backend: Option<&str>,
        exec_guard: &GraphExecutionGuard,
    ) -> CoreResult<AnalysisStep> {
        exec_guard.check(tool)?;
        let start = Instant::now();
        let id = step_id.unwrap_or_else(|| format!("step_{}", &Uuid::new_v4().to_string()[..8]));
        let executed_at = Utc::now().to_rfc3339();

        match tool {
            "tabular_profile" => {
                let req: TabularProfileRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid tabular_profile params: {e}")))?;
                let out = execute_profile(&self.data_dir, &req, prior_tables)?;
                Ok(Self::build_tabular_step(id, tool, params_val, start, executed_at, out))
            }
            "tabular_query" => {
                let req: TabularQueryRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid tabular_query params: {e}")))?;
                let out = execute_query(&self.data_dir, &req, prior_tables)?;
                Ok(Self::build_tabular_step(id, tool, params_val, start, executed_at, out))
            }
            "tabular_distribution" => {
                let req: TabularDistributionRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid tabular_distribution params: {e}")))?;
                let out = execute_distribution(&self.data_dir, &req, prior_tables)?;
                Ok(Self::build_tabular_step(id, tool, params_val, start, executed_at, out))
            }
            "tabular_correlation" => {
                let req: TabularCorrelationRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid tabular_correlation params: {e}")))?;
                let out = execute_correlation(&self.data_dir, &req, prior_tables)?;
                Ok(Self::build_tabular_step(id, tool, params_val, start, executed_at, out))
            }
            "tabular_timeseries" => {
                let req: TabularTimeseriesRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid tabular_timeseries params: {e}")))?;
                let out = execute_timeseries(&self.data_dir, &req, prior_tables)?;
                Ok(Self::build_tabular_step(id, tool, params_val, start, executed_at, out))
            }
            "tabular_anomalies" => {
                let req: TabularAnomaliesRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid tabular_anomalies params: {e}")))?;
                let out = execute_anomalies(&self.data_dir, &req, prior_tables)?;
                Ok(Self::build_tabular_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_schema" => {
                let scope: GraphScopeFilter = if params_val.is_null() {
                    GraphScopeFilter::default()
                } else {
                    serde_json::from_value(params_val.clone())
                        .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_schema params: {e}")))?
                };
                let gpath = scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().schema(&scope, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_traverse" => {
                let req: GraphTraverseRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_traverse params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().traverse(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_shortest_path" => {
                let req: GraphShortestPathRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_shortest_path params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().shortest_path(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_centrality" => {
                let req: GraphCentralityRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_centrality params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().centrality(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_communities" => {
                let req: GraphCommunitiesRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_communities params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().communities(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_patterns" => {
                let req: GraphPatternsRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_patterns params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().patterns(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_orphans" => {
                let req: GraphOrphansRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_orphans params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().orphans(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_compare" => {
                let req: GraphCompareRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_compare params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let out = if req.mode == "snapshots" {
                    self.compare_graph_snapshots_step(gpath, &req)?
                } else {
                    let guard = self.engines.lock().unwrap();
                    guard.get(&key).unwrap().compare_regions(&req, exec_guard)?
                };
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_temporal_analysis" => {
                let req: GraphTemporalRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_temporal_analysis params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let mut out = {
                    let guard = self.engines.lock().unwrap();
                    guard.get(&key).unwrap().temporal_analysis(&req, exec_guard)?
                };
                if req.include_snapshots {
                    if let Ok((canonical, _)) = load_canonical_wiki_graph(&self.data_dir, gpath) {
                        if let Ok(snaps) = self.snapshots.list(&canonical.cabinet_id) {
                            if let Some(obj) = out.data.as_object_mut() {
                                obj.insert(
                                    "snapshots".into(),
                                    serde_json::to_value(&snaps).unwrap_or(Value::Array(Vec::new())),
                                );
                            }
                        }
                    }
                }
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_link_candidates" => {
                let req: GraphLinkCandidatesRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_link_candidates params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or("wiki/graph.json");
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().link_candidates(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_semantic_bridges" => {
                let mut req: GraphSemanticBridgesRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_semantic_bridges params: {e}")))?;
                if let Some(ref gp) = req.scope.graph_path {
                    if req.graph_path == "wiki/graph.json" && !gp.is_empty() {
                        req.graph_path = gp.clone();
                    }
                }
                let out = run_graph_semantic_bridges(&self.data_dir, &self.embeddings, &req, exec_guard)?;
                Ok(AnalysisStep {
                    id,
                    tool: tool.into(),
                    engine: "local-embeddings".into(),
                    params: params_val,
                    duration_ms: start.elapsed().as_millis() as u64,
                    executed_at,
                    precision: Some(out.precision),
                    approximation_reason: out.approximation_reason,
                    table: Some(out.table),
                    data: Some(out.summary_meta),
                    observations: out.observations,
                    evidence: out.evidence,
                    caveats: out.warnings,
                })
            }
            "graph_semantic_clusters" => {
                let mut req: GraphSemanticClustersRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_semantic_clusters params: {e}")))?;
                if let Some(ref gp) = req.scope.graph_path {
                    if req.graph_path == "wiki/graph.json" && !gp.is_empty() {
                        req.graph_path = gp.clone();
                    }
                }
                let out = run_graph_semantic_clusters(&self.data_dir, &self.embeddings, &req, exec_guard)?;
                Ok(AnalysisStep {
                    id,
                    tool: tool.into(),
                    engine: "local-embeddings".into(),
                    params: params_val,
                    duration_ms: start.elapsed().as_millis() as u64,
                    executed_at,
                    precision: Some(out.precision),
                    approximation_reason: out.approximation_reason,
                    table: Some(out.table),
                    data: Some(out.summary_meta),
                    observations: out.observations,
                    evidence: out.evidence,
                    caveats: out.warnings,
                })
            }
            "graph_personalized_pagerank" => {
                let req: GraphPersonalizedPageRankRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_personalized_pagerank params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or(&req.graph_path);
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().personalized_pagerank(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_contradiction_cascade" => {
                let req: GraphContradictionCascadeRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_contradiction_cascade params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or(&req.graph_path);
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().contradiction_cascade(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "graph_k_core" => {
                let req: GraphKCoreRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid graph_k_core params: {e}")))?;
                let gpath = req.scope.graph_path.as_deref().unwrap_or(&req.graph_path);
                let (key, _) = self.ensure_synced_engine(gpath, graph_backend)?;
                let guard = self.engines.lock().unwrap();
                let out = guard.get(&key).unwrap().k_core(&req, exec_guard)?;
                Ok(Self::build_graph_step(id, tool, params_val, start, executed_at, out))
            }
            "doc_search" => {
                let req: DocSearchRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid doc_search params: {e}")))?;
                let out = execute_doc_search(&self.search, &req)?;
                Ok(AnalysisStep {
                    id,
                    tool: tool.into(),
                    engine: "fts5".into(),
                    params: params_val,
                    duration_ms: start.elapsed().as_millis() as u64,
                    executed_at,
                    precision: Some("exact".into()),
                    approximation_reason: None,
                    table: Some(out.table),
                    data: Some(out.data),
                    observations: out.observations,
                    evidence: out.evidence,
                    caveats: Vec::new(),
                })
            }
            "doc_read_excerpt" => {
                let req: DocReadExcerptRequest = serde_json::from_value(params_val.clone())
                    .map_err(|e| CoreError::InvalidPath(format!("Invalid doc_read_excerpt params: {e}")))?;
                let out = execute_doc_read_excerpt(&self.data_dir, &req)?;
                Ok(AnalysisStep {
                    id,
                    tool: tool.into(),
                    engine: "filesystem".into(),
                    params: params_val,
                    duration_ms: start.elapsed().as_millis() as u64,
                    executed_at,
                    precision: Some("exact".into()),
                    approximation_reason: None,
                    table: Some(out.table),
                    data: Some(out.data),
                    observations: out.observations,
                    evidence: out.evidence,
                    caveats: Vec::new(),
                })
            }
            other => Err(CoreError::InvalidPath(format!(
                "Unknown analysis tool '{other}'. Call GET /v1/analysis/tools for supported tools."
            ))),
        }
    }

    pub fn execute_tool(&self, req: ExecuteToolRequest) -> CoreResult<ExecuteToolResponse> {
        let mut prior_tables: HashMap<String, AnalysisTable> = HashMap::new();
        let mut loaded_artifact = if let Some(ref sid) = req.session_id {
            let art = self.artifacts.load(sid)?.ok_or_else(|| {
                CoreError::NotFound(format!("Analysis session '{sid}' not found"))
            })?;
            for step in &art.steps {
                if let Some(ref tbl) = step.table {
                    prior_tables.insert(step.id.clone(), tbl.clone());
                }
            }
            Some(art)
        } else {
            None
        };

        let (exec_guard, _lease) =
            self.begin_run(req.run_id.as_deref(), req.max_execution_ms);
        let step = self.execute_single_step(
            &req.tool,
            req.params,
            req.step_id,
            &prior_tables,
            req.graph_backend.as_deref(),
            &exec_guard,
        )?;

        if let Some(ref mut art) = loaded_artifact {
            art.push_step(step.clone());
            self.artifacts.save(art)?;
            self.events
                .publish("analysis", "session:updated", Some(art.id.clone()));
        }

        Ok(ExecuteToolResponse {
            session_id: loaded_artifact.map(|a| a.id),
            step,
        })
    }

    /// Execute a multi-step analytical investigation chaining Graph, Document
    /// Retrieval, and Polars operations in sequence and persist the resulting
    /// portable `AnalysisArtifact`.
    pub fn run_investigation(&self, req: RunInvestigationRequest) -> CoreResult<AnalysisArtifact> {
        if req.steps.is_empty() || req.steps.len() > 32 {
            return Err(CoreError::InvalidPath(
                "Investigation must contain between 1 and 32 planned steps".into(),
            ));
        }
        let mut artifact =
            AnalysisArtifact::new(req.room_path, req.title, req.conversation_id, req.inputs);
        let mut prior_tables: HashMap<String, AnalysisTable> = HashMap::new();

        let (exec_guard, _lease) =
            self.begin_run(req.run_id.as_deref(), req.max_execution_ms);
        for planned in req.steps {
            let step = self.execute_single_step(
                &planned.tool,
                planned.params,
                planned.id,
                &prior_tables,
                req.graph_backend.as_deref(),
                &exec_guard,
            )?;
            if let Some(ref tbl) = step.table {
                prior_tables.insert(step.id.clone(), tbl.clone());
            }
            artifact.push_step(step);
        }

        artifact.visualizations = req.visualizations;
        artifact.conclusions = req.conclusions;
        self.artifacts.save(&artifact)?;
        self.events
            .publish("analysis", "session:created", Some(artifact.id.clone()));
        Ok(artifact)
    }

    pub fn list_sessions(
        &self,
        room_path: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<AnalysisSessionSummary>> {
        self.artifacts.list(room_path, limit)
    }

    pub fn get_session(&self, id: &str) -> CoreResult<Option<AnalysisArtifact>> {
        self.artifacts.load(id)
    }

    pub fn delete_session(&self, id: &str) -> CoreResult<bool> {
        let deleted = self.artifacts.delete(id)?;
        if deleted {
            self.events
                .publish("analysis", "session:deleted", Some(id.to_string()));
        }
        Ok(deleted)
    }

    pub fn inspect_xlsx_workbook(&self, virtual_path: &str) -> CoreResult<crate::XlsxWorkbookInfo> {
        crate::xlsx::inspect_xlsx_workbook(&self.data_dir, virtual_path)
    }

    pub fn save_session_chart_to_page(
        &self,
        session_id: &str,
        req: &crate::SaveChartToPageRequest,
    ) -> CoreResult<crate::SaveChartToPageResponse> {
        let artifact = self
            .artifacts
            .load(session_id)?
            .ok_or_else(|| CoreError::NotFound(format!("Analysis session '{session_id}' not found")))?;
        let out = crate::report::save_chart_to_page(&self.data_dir, &artifact, req)?;
        self.events
            .publish("files", "tree:changed", Some(out.path.clone()));
        Ok(out)
    }

    pub fn update_session_visualization(
        &self,
        session_id: &str,
        visualization_id: &str,
        req: &crate::UpdateVisualizationRequest,
    ) -> CoreResult<crate::AnalysisVisualization> {
        let mut artifact = self
            .artifacts
            .load(session_id)?
            .ok_or_else(|| CoreError::NotFound(format!("Analysis session '{session_id}' not found")))?;
        let viz = artifact
            .visualizations
            .iter_mut()
            .find(|v| v.id == visualization_id)
            .ok_or_else(|| {
                CoreError::NotFound(format!(
                    "Visualization '{visualization_id}' not found in session '{session_id}'"
                ))
            })?;
        viz.echarts_option = Some(req.echarts_option.clone());
        if let Some(ref title) = req.title {
            if !title.trim().is_empty() {
                viz.title = title.trim().to_string();
            }
        } else if let Some(spec_title) = req
            .echarts_option
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            viz.title = spec_title.to_string();
        }
        if let Some(ref ct) = req.chart_type {
            if !ct.trim().is_empty() {
                viz.chart_type = ct.trim().to_string();
            }
        } else if let Some(spec_type) = req
            .echarts_option
            .get("type")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            viz.chart_type = spec_type.to_string();
        }
        let updated = viz.clone();
        self.artifacts.save(&artifact)?;
        self.events
            .publish("analysis", "session:updated", Some(artifact.id.clone()));
        Ok(updated)
    }
}
