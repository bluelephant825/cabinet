pub mod petgraph_engine;
pub mod snapshots;

#[cfg(feature = "ladybug")]
pub mod ladybug_engine;

pub use snapshots::*;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::path_policy::resolve_content_path;

use crate::artifact::{AnalysisTable, EvidenceRef, StructuralObservation};

/// Version of the derived analytical index schema (distinct from canonical `wiki/graph.json`'s `schemaVersion`).
pub const GRAPH_INDEX_SCHEMA_VERSION: u32 = 1;

/// Maximum canonical `wiki/graph.json` size accepted (64 MiB, matching TS `store.ts`).
pub const MAX_GRAPH_BYTES: usize = 64 * 1024 * 1024;

/// Explicit resource and safety limits enforced across all graph analytical operations.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphBudgetConfig {
    /// Maximum wall-clock execution time for a single graph query (default: 10,000 ms; capped at 60,000 ms).
    #[serde(default = "default_max_execution_ms")]
    pub max_execution_ms: u64,
    /// Maximum estimated working memory budget in bytes (default: 256 MiB).
    #[serde(default = "default_max_memory_bytes")]
    pub max_memory_bytes: usize,
    /// Maximum visited nodes for BFS traversal / shortest-path expansion (default: 50,000).
    #[serde(default = "default_max_visited_nodes")]
    pub max_visited_nodes: usize,
    /// Maximum active nodes allowed for Brandes betweenness centrality (default: 20,000).
    #[serde(default = "default_betweenness_max_nodes")]
    pub betweenness_max_nodes: usize,
    /// Maximum Brandes pivots sampled when computing betweenness centrality (default: 400).
    #[serde(default = "default_betweenness_max_pivots")]
    pub betweenness_max_pivots: usize,
    /// Maximum node degree inspected in O(d^2) unlinked co-mention scans (default: 80).
    #[serde(default = "default_comention_max_degree")]
    pub comention_max_degree: usize,
    /// Maximum candidate node pairs evaluated in unlinked co-mention scans (default: 500,000).
    #[serde(default = "default_comention_max_pairs")]
    pub comention_max_pairs: usize,
}

fn default_max_execution_ms() -> u64 {
    10_000
}
fn default_max_memory_bytes() -> usize {
    256 * 1024 * 1024
}
fn default_max_visited_nodes() -> usize {
    50_000
}
fn default_betweenness_max_nodes() -> usize {
    20_000
}
fn default_betweenness_max_pivots() -> usize {
    400
}
fn default_comention_max_degree() -> usize {
    80
}
fn default_comention_max_pairs() -> usize {
    500_000
}

impl Default for GraphBudgetConfig {
    fn default() -> Self {
        Self {
            max_execution_ms: default_max_execution_ms(),
            max_memory_bytes: default_max_memory_bytes(),
            max_visited_nodes: default_max_visited_nodes(),
            betweenness_max_nodes: default_betweenness_max_nodes(),
            betweenness_max_pivots: default_betweenness_max_pivots(),
            comention_max_degree: default_comention_max_degree(),
            comention_max_pairs: default_comention_max_pairs(),
        }
    }
}

impl GraphBudgetConfig {
    pub fn clamped(mut self) -> Self {
        self.max_execution_ms = self.max_execution_ms.clamp(50, 60_000);
        self.max_memory_bytes = self.max_memory_bytes.clamp(1024 * 1024, 1024 * 1024 * 1024);
        self.max_visited_nodes = self.max_visited_nodes.clamp(10, 200_000);
        self.betweenness_max_nodes = self.betweenness_max_nodes.clamp(10, 50_000);
        self.betweenness_max_pivots = self.betweenness_max_pivots.clamp(1, 1_000);
        self.comention_max_degree = self.comention_max_degree.clamp(2, 250);
        self.comention_max_pairs = self.comention_max_pairs.clamp(100, 2_000_000);
        self
    }
}

/// Runtime guard enforcing wall-clock timeout, memory budget, algorithm caps, and cooperative cancellation.
#[derive(Clone, Debug)]
pub struct GraphExecutionGuard {
    pub config: GraphBudgetConfig,
    started_at: Instant,
    cancelled: Arc<AtomicBool>,
}

impl Default for GraphExecutionGuard {
    fn default() -> Self {
        Self::new(GraphBudgetConfig::default(), Arc::new(AtomicBool::new(false)))
    }
}

impl GraphExecutionGuard {
    pub fn new(config: GraphBudgetConfig, cancelled: Arc<AtomicBool>) -> Self {
        Self {
            config: config.clamped(),
            started_at: Instant::now(),
            cancelled,
        }
    }

    pub fn with_timeout_ms(max_execution_ms: u64) -> Self {
        let mut cfg = GraphBudgetConfig::default();
        cfg.max_execution_ms = max_execution_ms;
        Self::new(cfg, Arc::new(AtomicBool::new(false)))
    }

    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancelled)
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    pub fn elapsed_ms(&self) -> u64 {
        self.started_at.elapsed().as_millis() as u64
    }

    pub fn check(&self, op: &str) -> CoreResult<()> {
        if self.is_cancelled() {
            return Err(CoreError::InvalidPath(format!(
                "Graph operation '{op}' was cancelled"
            )));
        }
        let elapsed = self.elapsed_ms();
        if elapsed > self.config.max_execution_ms {
            return Err(CoreError::InvalidPath(format!(
                "Graph operation '{op}' exceeded execution budget ({} ms > {} ms limit)",
                elapsed, self.config.max_execution_ms
            )));
        }
        Ok(())
    }

    pub fn check_memory(&self, estimated_bytes: usize, op: &str) -> CoreResult<()> {
        if estimated_bytes > self.config.max_memory_bytes {
            return Err(CoreError::InvalidPath(format!(
                "Graph operation '{op}' requires ~{:.1} MiB working memory, exceeding the {:.1} MiB budget. Narrow subgraphNodeIds or use a lighter metric.",
                estimated_bytes as f64 / (1024.0 * 1024.0),
                self.config.max_memory_bytes as f64 / (1024.0 * 1024.0),
            )));
        }
        Ok(())
    }

    pub fn check_visited(&self, visited: usize, op: &str) -> CoreResult<()> {
        if visited > self.config.max_visited_nodes {
            return Err(CoreError::InvalidPath(format!(
                "Graph operation '{op}' exceeded max visited nodes limit ({} > {})",
                visited, self.config.max_visited_nodes
            )));
        }
        Ok(())
    }

    /// Validate graph size and compute bounded Brandes pivot count for betweenness centrality.
    pub fn betweenness_pivots(&self, active_nodes: usize, edge_count: usize) -> CoreResult<usize> {
        if active_nodes > self.config.betweenness_max_nodes {
            return Err(CoreError::InvalidPath(format!(
                "Betweenness centrality is capped at {} active nodes (scope has {} nodes). Narrow subgraphNodeIds or use 'pagerank' / 'degree'.",
                self.config.betweenness_max_nodes, active_nodes
            )));
        }
        // Working vectors per Brandes run: pred + stack + sigma + dist + delta + queue + undirected_adj
        let estimated_bytes = active_nodes
            .saturating_mul(96)
            .saturating_add(edge_count.saturating_mul(32));
        self.check_memory(estimated_bytes, "graph_centrality:betweenness")?;
        let scaled = if active_nodes > 5_000 {
            self.config.betweenness_max_pivots.min(128)
        } else {
            self.config.betweenness_max_pivots
        };
        Ok(scaled.min(active_nodes).max(1))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, bincode::Encode, bincode::Decode)]
#[serde(rename_all = "camelCase")]
pub struct GraphEvidence {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_id: Option<String>,
    pub quote: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, bincode::Encode, bincode::Decode)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub id: String,
    #[serde(rename = "type")]
    pub node_type: String,
    pub name: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_type_override: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degree: Option<usize>,
    // Additive node-level provenance fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extractor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validation_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<GraphEvidence>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_version_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extracted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_version: Option<String>,
}

impl GraphNode {
    pub fn display_type(&self) -> String {
        if let Some(ref ov) = self.entity_type_override {
            return ov.clone();
        }
        if let Some(ref et) = self.entity_type {
            return et.clone();
        }
        self.node_type.clone()
    }

    pub fn effective_timestamp(&self) -> Option<&str> {
        self.updated_at
            .as_deref()
            .or(self.extracted_at.as_deref())
            .or(self.created_at.as_deref())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, bincode::Encode, bincode::Decode)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
    #[serde(rename = "type")]
    pub edge_type: String,
    #[serde(default = "default_direction")]
    pub direction: String,
    #[serde(default = "default_provenance")]
    pub provenance: String,
    #[serde(default)]
    pub extractor: String,
    #[serde(default = "default_confidence")]
    pub confidence: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<GraphEvidence>>,
    // Additive edge-level provenance fields
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub validation_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extracted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_version: Option<String>,
}

fn default_direction() -> String {
    "forward".to_string()
}

fn default_provenance() -> String {
    "explicit".to_string()
}

fn default_confidence() -> f64 {
    1.0
}

impl GraphEdge {
    pub fn key(&self) -> String {
        format!("{}\t{}\t{}", self.source, self.target, self.edge_type)
    }

    pub fn specificity(&self) -> i32 {
        match self.edge_type.as_str() {
            "contradicts" => 6,
            "builds_on" => 5,
            "exemplifies" | "part_of" | "authored_by" => 4,
            "cites" | "supported_by" | "asserts" => 3,
            "related" | "similar_to" => 2,
            _ => 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, bincode::Encode, bincode::Decode)]
#[serde(rename_all = "camelCase")]
pub struct GraphLayer {
    pub id: String,
    pub name: String,
    pub node_ids: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema, bincode::Encode, bincode::Decode)]
#[serde(rename_all = "camelCase")]
pub struct WikiGraphStats {
    #[serde(default)]
    pub nodes: usize,
    #[serde(default)]
    pub edges: usize,
    #[serde(default)]
    pub by_node_type: BTreeMap<String, usize>,
    #[serde(default)]
    pub by_edge_type: BTreeMap<String, usize>,
    #[serde(default)]
    pub explicit_edges: usize,
    #[serde(default)]
    pub inferred_edges: usize,
    #[serde(default)]
    pub unresolved_links: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, bincode::Encode, bincode::Decode)]
#[serde(rename_all = "camelCase")]
pub struct WikiGraph {
    pub schema_version: u32,
    pub kind: String,
    pub cabinet_id: String,
    pub generated_at: String,
    pub job_id: String,
    pub inventory_fingerprint: String,
    #[serde(default)]
    pub stats: WikiGraphStats,
    #[serde(default)]
    pub warnings: Vec<String>,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    #[serde(default)]
    pub layers: Vec<GraphLayer>,
}

/// Metadata recorded on every derived analytical graph index under `.cabinet-state/analysis/`.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, bincode::Encode, bincode::Decode)]
#[serde(rename_all = "camelCase")]
pub struct GraphIndexMeta {
    pub index_schema_version: u32,
    pub canonical_schema_version: u32,
    pub cabinet_id: String,
    pub inventory_fingerprint: String,
    pub overrides_hash: String,
    pub graph_generated_at: String,
    pub backend: String,
    /// `"full" | "incremental" | "noop"`
    pub last_sync_mode: String,
    pub node_count: usize,
    pub edge_count: usize,
    pub synced_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSyncReport {
    pub meta: GraphIndexMeta,
    pub duration_ms: u64,
    pub added_nodes: usize,
    pub updated_nodes: usize,
    pub removed_nodes: usize,
    pub added_edges: usize,
    pub updated_edges: usize,
    pub removed_edges: usize,
}

/// Computed structural diff between a previously indexed canonical graph and an updated one.
#[derive(Debug, Clone, Default)]
pub struct GraphDelta {
    pub added_nodes: Vec<GraphNode>,
    pub updated_nodes: Vec<GraphNode>,
    pub removed_node_ids: Vec<String>,
    pub added_edges: Vec<GraphEdge>,
    pub updated_edges: Vec<GraphEdge>,
    pub removed_edge_keys: Vec<(String, String, String)>,
}

impl GraphDelta {
    pub fn compute(previous: &WikiGraph, current: &WikiGraph) -> Self {
        let prev_nodes: HashMap<&str, &GraphNode> =
            previous.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let curr_nodes: HashMap<&str, &GraphNode> =
            current.nodes.iter().map(|n| (n.id.as_str(), n)).collect();

        let mut added_nodes = Vec::new();
        let mut updated_nodes = Vec::new();
        let mut removed_node_ids = Vec::new();

        for (id, node) in &curr_nodes {
            match prev_nodes.get(id) {
                None => added_nodes.push((*node).clone()),
                Some(old) if *old != *node => updated_nodes.push((*node).clone()),
                _ => {}
            }
        }
        for id in prev_nodes.keys() {
            if !curr_nodes.contains_key(id) {
                removed_node_ids.push((*id).to_string());
            }
        }

        let prev_edges: HashMap<String, &GraphEdge> =
            previous.edges.iter().map(|e| (e.key(), e)).collect();
        let curr_edges: HashMap<String, &GraphEdge> =
            current.edges.iter().map(|e| (e.key(), e)).collect();

        let mut added_edges = Vec::new();
        let mut updated_edges = Vec::new();
        let mut removed_edge_keys = Vec::new();

        for (k, edge) in &curr_edges {
            match prev_edges.get(k) {
                None => added_edges.push((*edge).clone()),
                Some(old) if *old != *edge => updated_edges.push((*edge).clone()),
                _ => {}
            }
        }
        for (k, old_edge) in &prev_edges {
            if !curr_edges.contains_key(k) {
                removed_edge_keys.push((
                    old_edge.source.clone(),
                    old_edge.target.clone(),
                    old_edge.edge_type.clone(),
                ));
            }
        }

        Self {
            added_nodes,
            updated_nodes,
            removed_node_ids,
            added_edges,
            updated_edges,
            removed_edge_keys,
        }
    }

    pub fn total_changes(&self) -> usize {
        self.added_nodes.len()
            + self.updated_nodes.len()
            + self.removed_node_ids.len()
            + self.added_edges.len()
            + self.updated_edges.len()
            + self.removed_edge_keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.total_changes() == 0
    }
}

/// Optional subgraph / confidence scope shared by every graph analytical tool.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphScopeFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_path: Option<String>,
    #[serde(default)]
    pub subgraph_node_ids: Vec<String>,
    #[serde(default = "default_true")]
    pub include_inferred: bool,
    #[serde(default)]
    pub min_confidence: f64,
    #[serde(default)]
    pub node_types: Vec<String>,
    #[serde(default)]
    pub edge_types: Vec<String>,
}

impl Default for GraphScopeFilter {
    fn default() -> Self {
        Self {
            graph_path: None,
            subgraph_node_ids: Vec::new(),
            include_inferred: true,
            min_confidence: 0.0,
            node_types: Vec::new(),
            edge_types: Vec::new(),
        }
    }
}

fn default_true() -> bool {
    true
}

impl GraphScopeFilter {
    pub fn subgraph_set(&self) -> Option<HashSet<&str>> {
        if self.subgraph_node_ids.is_empty() {
            None
        } else {
            Some(self.subgraph_node_ids.iter().map(|s| s.as_str()).collect())
        }
    }

    pub fn edge_allowed(&self, edge: &GraphEdge) -> bool {
        if edge.provenance == "inferred"
            && (!self.include_inferred || edge.confidence < self.min_confidence)
        {
            return false;
        }
        if !self.edge_types.is_empty() && !self.edge_types.iter().any(|t| t == &edge.edge_type) {
            return false;
        }
        true
    }

    pub fn node_allowed(&self, node: &GraphNode, subgraph: Option<&HashSet<&str>>) -> bool {
        if let Some(set) = subgraph {
            if !set.contains(node.id.as_str()) {
                return false;
            }
        }
        if !self.node_types.is_empty() {
            let dt = node.display_type();
            if !self
                .node_types
                .iter()
                .any(|t| t == &node.node_type || t == &dt)
            {
                return false;
            }
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphTraverseRequest {
    pub node: String,
    #[serde(default = "default_hops")]
    pub hops: usize,
    #[serde(default = "default_max_nodes")]
    pub max_nodes: usize,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

fn default_hops() -> usize {
    2
}

fn default_max_nodes() -> usize {
    100
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphShortestPathRequest {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub include_claims: bool,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphCentralityRequest {
    /// `"degree" | "pagerank" | "betweenness" | "support_ratio"`
    #[serde(default = "default_centrality_metric")]
    pub metric: String,
    #[serde(default = "default_top_k_graph")]
    pub top_k: usize,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

fn default_centrality_metric() -> String {
    "pagerank".to_string()
}

fn default_top_k_graph() -> usize {
    20
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphCommunitiesRequest {
    #[serde(default = "default_top_k_graph")]
    pub top_k: usize,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphPatternsRequest {
    /// `"contradictions" | "unlinked_comentions" | "claim_chains" | "all"`
    #[serde(default = "default_pattern_kind")]
    pub pattern: String,
    #[serde(default = "default_top_k_graph")]
    pub top_k: usize,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

fn default_pattern_kind() -> String {
    "all".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphOrphansRequest {
    #[serde(default = "default_top_k_graph")]
    pub limit: usize,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphCompareRequest {
    /// `"snapshots" | "subgraphs" | "communities"`
    #[serde(default = "default_compare_mode")]
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_snapshot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_snapshot_id: Option<String>,
    #[serde(default)]
    pub group_a_node_ids: Vec<String>,
    #[serde(default)]
    pub group_b_node_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_a: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_b: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_a: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_b: Option<i64>,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

fn default_compare_mode() -> String {
    "communities".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphTemporalRequest {
    /// `"day" | "week" | "month" | "quarter" | "year"`
    #[serde(default = "default_temporal_bucket")]
    pub bucket: String,
    #[serde(default = "default_true")]
    pub include_snapshots: bool,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

fn default_temporal_bucket() -> String {
    "month".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphLinkCandidatesRequest {
    /// Optional focus node ID/name; when omitted, scans all eligible scoped pairs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// `"combined" | "adamic_adar" | "common_neighbors" | "jaccard" | "resource_allocation"`
    #[serde(default = "default_link_method")]
    pub method: String,
    #[serde(default = "default_min_shared")]
    pub min_shared: usize,
    #[serde(default = "default_top_k_graph")]
    pub top_k: usize,
    #[serde(flatten)]
    pub scope: GraphScopeFilter,
}

fn default_link_method() -> String {
    "combined".to_string()
}

fn default_graph_path() -> String {
    "wiki/graph.json".to_string()
}

fn default_min_shared() -> usize {
    2
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphPersonalizedPageRankRequest {
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    /// Explicit seed node IDs or node names/queries.
    #[serde(default)]
    pub seed_node_ids: Vec<String>,
    /// Optional active document virtual path (auto-resolves its graph node as a seed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed_page_path: Option<String>,
    /// Damping factor (default: 0.85; clamped to 0.1..0.99).
    #[serde(default = "default_ppr_damping")]
    pub damping: f64,
    /// Power-iteration cap (default: 40; clamped to 5..100).
    #[serde(default = "default_ppr_max_iters")]
    pub max_iterations: usize,
    /// Exclude seed nodes from the returned top-K ranking (default: false).
    #[serde(default)]
    pub exclude_seeds: bool,
    #[serde(default = "default_ppr_top_k")]
    pub top_k: usize,
    #[serde(default)]
    pub scope: GraphScopeFilter,
}

fn default_ppr_damping() -> f64 {
    0.85
}
fn default_ppr_max_iters() -> usize {
    40
}
fn default_ppr_top_k() -> usize {
    25
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphContradictionCascadeRequest {
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    /// Optional explicit contested/superseded seed node IDs (for "what-if" sensitivity analysis).
    /// When empty, automatically detects all contradicted, contested, disputed, or superseded nodes/edges.
    #[serde(default)]
    pub seed_node_ids: Vec<String>,
    /// Maximum downstream propagation depth from contested roots (default: 4; clamped to 1..8).
    #[serde(default = "default_cascade_max_depth")]
    pub max_depth: usize,
    #[serde(default = "default_cascade_top_k")]
    pub top_k: usize,
    #[serde(default)]
    pub scope: GraphScopeFilter,
}

fn default_cascade_max_depth() -> usize {
    4
}
fn default_cascade_top_k() -> usize {
    30
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphKCoreRequest {
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    /// Optional minimum k-core shell filter (returns only nodes with core_number >= minCore).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_core: Option<usize>,
    #[serde(default = "default_kcore_top_k")]
    pub top_k: usize,
    #[serde(default)]
    pub scope: GraphScopeFilter,
}

fn default_kcore_top_k() -> usize {
    50
}

/// Standardized output returned by every `GraphEngine` query operation.
pub struct GraphToolOutput {
    pub engine_name: String,
    pub table: AnalysisTable,
    pub data: Value,
    pub observations: Vec<StructuralObservation>,
    pub evidence: Vec<EvidenceRef>,
    pub caveats: Vec<String>,
    /// `"exact" | "approximate" | "truncated"`
    pub precision: String,
    pub approximation_reason: Option<String>,
}

/// Transport- and vendor-independent analytical graph engine contract.
/// Implemented by `PetgraphEngine` (default bundled engine with `bincode` cache)
/// and `LadybugEngine` (optional experimental `--features ladybug` Cargo feature).
pub trait GraphEngine: Send + Sync {
    fn backend_name(&self) -> &'static str;

    fn meta(&self) -> Option<GraphIndexMeta>;

    /// Sync the derived analytical index from the canonical `WikiGraph`.
    /// Uses incremental updates when a compatible prior index exists and the
    /// delta is small, falling back to an atomic full rebuild otherwise.
    fn sync(&mut self, graph: &WikiGraph, overrides_hash: &str) -> CoreResult<GraphSyncReport>;

    fn schema(
        &self,
        scope: &GraphScopeFilter,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn traverse(
        &self,
        req: &GraphTraverseRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn shortest_path(
        &self,
        req: &GraphShortestPathRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn centrality(
        &self,
        req: &GraphCentralityRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn communities(
        &self,
        req: &GraphCommunitiesRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn patterns(
        &self,
        req: &GraphPatternsRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn orphans(
        &self,
        req: &GraphOrphansRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn compare_regions(
        &self,
        req: &GraphCompareRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn temporal_analysis(
        &self,
        req: &GraphTemporalRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn link_candidates(
        &self,
        req: &GraphLinkCandidatesRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn personalized_pagerank(
        &self,
        req: &GraphPersonalizedPageRankRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn contradiction_cascade(
        &self,
        req: &GraphContradictionCascadeRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
    fn k_core(
        &self,
        req: &GraphKCoreRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput>;
}

/// Build traceable `EvidenceRef`s from a `GraphNode`'s provenance metadata.
pub fn node_evidence_refs(node: &GraphNode) -> Vec<EvidenceRef> {
    let mut out = Vec::new();
    if let Some(ref evs) = node.evidence {
        for (idx, ev) in evs.iter().enumerate() {
            out.push(EvidenceRef {
                id: format!("ev:node:{}:{idx}", node.id),
                kind: "graph_node".into(),
                node_id: Some(node.id.clone()),
                edge_key: None,
                page_path: ev.page_path.clone().or_else(|| node.page_path.clone()),
                dataset_path: None,
                source_id: ev.source_id.clone().or_else(|| node.source_id.clone()),
                version_id: ev.version_id.clone().or_else(|| node.source_version_id.clone()),
                quote: Some(ev.quote.clone()),
                confidence: node.confidence,
                provenance: node.provenance.clone(),
                validation_status: node.validation_status.clone(),
                extractor: node.extractor.clone(),
                timestamp: node.effective_timestamp().map(str::to_string),
            });
        }
    }
    if out.is_empty() && (node.page_path.is_some() || node.source_id.is_some()) {
        out.push(EvidenceRef {
            id: format!("ev:node:{}", node.id),
            kind: "graph_node".into(),
            node_id: Some(node.id.clone()),
            edge_key: None,
            page_path: node.page_path.clone(),
            dataset_path: None,
            source_id: node.source_id.clone(),
            version_id: node.source_version_id.clone(),
            quote: None,
            confidence: node.confidence.or(Some(1.0)),
            provenance: node.provenance.clone().or_else(|| Some("explicit".into())),
            validation_status: node
                .validation_status
                .clone()
                .or_else(|| Some("deterministic".into())),
            extractor: node.extractor.clone(),
            timestamp: node.effective_timestamp().map(str::to_string),
        });
    }
    out
}

/// Build traceable `EvidenceRef`s from a `GraphEdge`'s provenance metadata.
pub fn edge_evidence_refs(edge: &GraphEdge) -> Vec<EvidenceRef> {
    let key = edge.key();
    let mut out = Vec::new();
    if let Some(ref evs) = edge.evidence {
        for (idx, ev) in evs.iter().enumerate() {
            out.push(EvidenceRef {
                id: format!("ev:edge:{key}:{idx}"),
                kind: "graph_edge".into(),
                node_id: None,
                edge_key: Some(key.clone()),
                page_path: ev.page_path.clone(),
                dataset_path: None,
                source_id: ev.source_id.clone(),
                version_id: ev.version_id.clone(),
                quote: Some(ev.quote.clone()),
                confidence: Some(edge.confidence),
                provenance: Some(edge.provenance.clone()),
                validation_status: edge.validation_status.clone(),
                extractor: Some(edge.extractor.clone()),
                timestamp: edge.extracted_at.clone().or_else(|| edge.source_date.clone()),
            });
        }
    }
    if out.is_empty() {
        out.push(EvidenceRef {
            id: format!("ev:edge:{key}"),
            kind: "graph_edge".into(),
            node_id: None,
            edge_key: Some(key),
            page_path: None,
            dataset_path: None,
            source_id: None,
            version_id: None,
            quote: edge.description.clone(),
            confidence: Some(edge.confidence),
            provenance: Some(edge.provenance.clone()),
            validation_status: edge.validation_status.clone(),
            extractor: Some(edge.extractor.clone()),
            timestamp: edge.extracted_at.clone().or_else(|| edge.source_date.clone()),
        });
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EntityTypeOverrideEntry {
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub entity_type: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntityOverridesFile {
    schema_version: u32,
    cabinet_id: String,
    overrides: Vec<EntityTypeOverrideEntry>,
}

/// Load canonical `wiki/graph.json` from disk, applying user entity overrides if present,
/// and return `(effective_graph, overrides_hash, active_overrides)` so historical snapshots
/// can independently reconstruct both the effective graph and override state.
pub fn load_canonical_wiki_graph_with_overrides(
    data_dir: &Path,
    graph_virtual_path: &str,
) -> CoreResult<(WikiGraph, String, Vec<EntityTypeOverrideEntry>)> {
    let resolved = resolve_content_path(data_dir, graph_virtual_path)?;
    if !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Canonical Wiki graph not found at {graph_virtual_path}"
        )));
    }
    let meta = fs::metadata(&resolved)?;
    if meta.len() as usize > MAX_GRAPH_BYTES {
        return Err(CoreError::InvalidPath(
            "Wiki graph exceeds 64 MiB safety limit".into(),
        ));
    }
    let raw = fs::read_to_string(&resolved)?;
    let mut graph: WikiGraph = serde_json::from_str(&raw)
        .map_err(|e| CoreError::InvalidPath(format!("Invalid wiki/graph.json: {e}")))?;
    if graph.kind != "cabinet-wiki-graph" || graph.schema_version != 1 {
        return Err(CoreError::InvalidPath(format!(
            "Unsupported Wiki graph kind/schemaVersion: {} / {}",
            graph.kind, graph.schema_version
        )));
    }

    // Apply user entity-type overrides from `.cabinet-state/llm-wiki/graph/entity-types.json` if present.
    let overrides_path = data_dir
        .join(".cabinet-state")
        .join("llm-wiki")
        .join("graph")
        .join("entity-types.json");
    let mut overrides_hash = "none".to_string();
    let mut active_overrides: Vec<EntityTypeOverrideEntry> = Vec::new();
    if overrides_path.is_file() {
        if let Ok(ov_raw) = fs::read_to_string(&overrides_path) {
            overrides_hash = simple_fnv1a_hex(ov_raw.as_bytes());
            if let Ok(parsed) = serde_json::from_str::<EntityOverridesFile>(&ov_raw) {
                if parsed.schema_version == 1 && parsed.cabinet_id == graph.cabinet_id {
                    let by_id: HashMap<&str, &str> = parsed
                        .overrides
                        .iter()
                        .map(|o| (o.node_id.as_str(), o.entity_type.as_str()))
                        .collect();
                    for node in &mut graph.nodes {
                        if let Some(ov_type) = by_id.get(node.id.as_str()) {
                            node.entity_type_override = Some((*ov_type).to_string());
                            node.validation_status = Some("user-override".to_string());
                        }
                    }
                    active_overrides = parsed.overrides;
                }
            }
        }
    }

    Ok((graph, overrides_hash, active_overrides))
}

/// Load canonical `wiki/graph.json` from disk (applying user entity overrides if present)
/// and return `(WikiGraph, overrides_hash)`.
pub fn load_canonical_wiki_graph(
    data_dir: &Path,
    graph_virtual_path: &str,
) -> CoreResult<(WikiGraph, String)> {
    let (graph, overrides_hash, _) =
        load_canonical_wiki_graph_with_overrides(data_dir, graph_virtual_path)?;
    Ok((graph, overrides_hash))
}

pub fn simple_fnv1a_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

/// Resolve a node query (by exact id, case-insensitive name, alias, pagePath, or page stem).
pub fn resolve_node_id<'a>(nodes: &'a [GraphNode], raw_query: &str) -> Option<&'a GraphNode> {
    let trimmed = raw_query
        .trim()
        .trim_start_matches("[[")
        .trim_end_matches("]]")
        .split('|')
        .next()
        .unwrap_or("")
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(exact) = nodes
        .iter()
        .find(|n| n.id == trimmed || n.id.to_ascii_lowercase() == lower)
    {
        return Some(exact);
    }
    let priority = |t: &str| match t {
        "page" => 0,
        "entity" => 1,
        "topic" => 2,
        "source" => 3,
        _ => 4,
    };
    let mut ranked: Vec<&GraphNode> = nodes.iter().collect();
    ranked.sort_by(|a, b| {
        priority(&a.node_type)
            .cmp(&priority(&b.node_type))
            .then_with(|| b.degree.unwrap_or(0).cmp(&a.degree.unwrap_or(0)))
            .then_with(|| a.id.cmp(&b.id))
    });
    for node in &ranked {
        if node.name.to_ascii_lowercase() == lower {
            return Some(node);
        }
        if let Some(ref aliases) = node.aliases {
            if aliases.iter().any(|a| a.to_ascii_lowercase() == lower) {
                return Some(node);
            }
        }
        if let Some(ref path) = node.page_path {
            let pl = path.to_ascii_lowercase();
            if pl == lower || pl == format!("{lower}.md") {
                return Some(node);
            }
        }
        if let Some(stem) = node.id.strip_prefix("page:") {
            let sl = stem.to_ascii_lowercase();
            let base = sl.rsplit('/').next().unwrap_or("");
            if sl == lower || base == lower {
                return Some(node);
            }
        }
    }
    None
}
