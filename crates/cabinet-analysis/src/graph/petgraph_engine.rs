use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::Utc;
use petgraph::Direction;
use petgraph::graph::{DiGraph, EdgeIndex, NodeIndex};
use petgraph::visit::EdgeRef;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use cabinet_core::error::{CoreError, CoreResult};

use crate::artifact::{AnalysisCell, AnalysisTable, StructuralObservation};
use crate::graph::{
    GRAPH_INDEX_SCHEMA_VERSION, GraphCentralityRequest, GraphCommunitiesRequest,
    GraphCompareRequest, GraphContradictionCascadeRequest, GraphDelta, GraphEdge, GraphEngine,
    GraphExecutionGuard, GraphIndexMeta, GraphKCoreRequest, GraphLinkCandidatesRequest, GraphNode,
    GraphOrphansRequest, GraphPatternsRequest, GraphPersonalizedPageRankRequest, GraphScopeFilter,
    GraphShortestPathRequest, GraphSyncReport, GraphTemporalRequest, GraphToolOutput,
    GraphTraverseRequest, WikiGraph, edge_evidence_refs, node_evidence_refs, resolve_node_id,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PetgraphCacheMode {
    /// Legacy full JSON file (`petgraph-index.json`).
    Json,
    /// Compact binary bincode file (`petgraph-index.bin`) — fast full-graph cold load.
    Bincode,
    /// WAL-mode SQLite adjacency cache (`petgraph-index.sqlite`) — O(delta) incremental persistence.
    Sqlite,
}

#[derive(Serialize, Deserialize, bincode::Encode, bincode::Decode)]
struct PersistedPetgraphSnapshot {
    meta: GraphIndexMeta,
    graph: WikiGraph,
}

/// Pure-Rust analytical graph engine backed by `petgraph::DiGraph`.
/// Always available (zero C++ dependencies) and serves as Cabinet's default
/// graph engine.
pub struct PetgraphEngine {
    index_dir: PathBuf,
    cache_mode: PetgraphCacheMode,
    graph: DiGraph<GraphNode, GraphEdge>,
    node_idx: HashMap<String, NodeIndex>,
    edge_idx: HashMap<String, EdgeIndex>,
    canonical_cache: Option<WikiGraph>,
    meta: Option<GraphIndexMeta>,
}

impl PetgraphEngine {
    pub fn open(index_dir: impl AsRef<Path>) -> CoreResult<Self> {
        Self::open_with_mode(index_dir, PetgraphCacheMode::Bincode)
    }

    pub fn open_with_mode(
        index_dir: impl AsRef<Path>,
        cache_mode: PetgraphCacheMode,
    ) -> CoreResult<Self> {
        let dir = index_dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir)?;
        let mut engine = Self {
            index_dir: dir,
            cache_mode,
            graph: DiGraph::new(),
            node_idx: HashMap::new(),
            edge_idx: HashMap::new(),
            canonical_cache: None,
            meta: None,
        };
        engine.try_load_persisted();
        Ok(engine)
    }

    pub fn new_in_memory() -> Self {
        Self {
            index_dir: PathBuf::new(),
            cache_mode: PetgraphCacheMode::Bincode,
            graph: DiGraph::new(),
            node_idx: HashMap::new(),
            edge_idx: HashMap::new(),
            canonical_cache: None,
            meta: None,
        }
    }

    fn json_snapshot_path(&self) -> PathBuf {
        self.index_dir.join("petgraph-index.json")
    }

    fn bin_snapshot_path(&self) -> PathBuf {
        self.index_dir.join("petgraph-index.bin")
    }

    fn sqlite_cache_path(&self) -> PathBuf {
        self.index_dir.join("petgraph-index.sqlite")
    }

    fn open_sqlite_cache(&self) -> CoreResult<Connection> {
        let conn = Connection::open(self.sqlite_cache_path())?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;
             CREATE TABLE IF NOT EXISTS pg_meta (
                 k TEXT PRIMARY KEY,
                 v BLOB NOT NULL
             );
             CREATE TABLE IF NOT EXISTS pg_nodes (
                 id TEXT PRIMARY KEY,
                 payload BLOB NOT NULL
             );
             CREATE TABLE IF NOT EXISTS pg_edges (
                 edge_key TEXT PRIMARY KEY,
                 payload BLOB NOT NULL
             );",
        )?;
        Ok(conn)
    }

    fn try_load_persisted(&mut self) {
        if self.index_dir.as_os_str().is_empty() {
            return;
        }
        match self.cache_mode {
            PetgraphCacheMode::Json => {
                let path = self.json_snapshot_path();
                let Ok(raw) = fs::read_to_string(&path) else {
                    return;
                };
                let Ok(snap) = serde_json::from_str::<PersistedPetgraphSnapshot>(&raw) else {
                    return;
                };
                if snap.meta.index_schema_version != GRAPH_INDEX_SCHEMA_VERSION {
                    return;
                }
                self.rebuild_from_canonical(&snap.graph);
                self.canonical_cache = Some(snap.graph);
                self.meta = Some(snap.meta);
            }
            PetgraphCacheMode::Bincode => {
                let path = self.bin_snapshot_path();
                let Ok(bytes) = fs::read(&path) else {
                    return;
                };
                let Ok((snap, _)) = bincode::decode_from_slice::<PersistedPetgraphSnapshot, _>(
                    &bytes,
                    bincode::config::standard(),
                ) else {
                    return;
                };
                if snap.meta.index_schema_version != GRAPH_INDEX_SCHEMA_VERSION {
                    return;
                }
                self.rebuild_from_canonical(&snap.graph);
                self.canonical_cache = Some(snap.graph);
                self.meta = Some(snap.meta);
            }
            PetgraphCacheMode::Sqlite => {
                if !self.sqlite_cache_path().is_file() {
                    return;
                }
                let Ok(conn) = self.open_sqlite_cache() else {
                    return;
                };
                let Ok(meta_blob) = conn.query_row(
                    "SELECT v FROM pg_meta WHERE k = 'meta'",
                    [],
                    |r| r.get::<_, Vec<u8>>(0),
                ) else {
                    return;
                };
                let Ok((meta, _)) = bincode::decode_from_slice::<GraphIndexMeta, _>(
                    &meta_blob,
                    bincode::config::standard(),
                ) else {
                    return;
                };
                if meta.index_schema_version != GRAPH_INDEX_SCHEMA_VERSION {
                    return;
                }
                let Ok(header_blob) = conn.query_row(
                    "SELECT v FROM pg_meta WHERE k = 'header'",
                    [],
                    |r| r.get::<_, Vec<u8>>(0),
                ) else {
                    return;
                };
                let Ok((mut graph, _)) = bincode::decode_from_slice::<WikiGraph, _>(
                    &header_blob,
                    bincode::config::standard(),
                ) else {
                    return;
                };
                let Ok(mut node_stmt) = conn.prepare("SELECT payload FROM pg_nodes") else {
                    return;
                };
                let Ok(node_rows) = node_stmt.query_map([], |r| r.get::<_, Vec<u8>>(0)) else {
                    return;
                };
                for row in node_rows.flatten() {
                    if let Ok((n, _)) = bincode::decode_from_slice::<GraphNode, _>(
                        &row,
                        bincode::config::standard(),
                    ) {
                        graph.nodes.push(n);
                    }
                }
                let Ok(mut edge_stmt) = conn.prepare("SELECT payload FROM pg_edges") else {
                    return;
                };
                let Ok(edge_rows) = edge_stmt.query_map([], |r| r.get::<_, Vec<u8>>(0)) else {
                    return;
                };
                for row in edge_rows.flatten() {
                    if let Ok((e, _)) = bincode::decode_from_slice::<GraphEdge, _>(
                        &row,
                        bincode::config::standard(),
                    ) {
                        graph.edges.push(e);
                    }
                }
                self.rebuild_from_canonical(&graph);
                self.canonical_cache = Some(graph);
                self.meta = Some(meta);
            }
        }
    }

    fn persist_full(&self) -> CoreResult<()> {
        if self.index_dir.as_os_str().is_empty() {
            return Ok(());
        }
        let (Some(meta), Some(graph)) = (&self.meta, &self.canonical_cache) else {
            return Ok(());
        };
        fs::create_dir_all(&self.index_dir)?;
        match self.cache_mode {
            PetgraphCacheMode::Json => {
                let snap = PersistedPetgraphSnapshot {
                    meta: meta.clone(),
                    graph: graph.clone(),
                };
                let tmp = self.index_dir.join(format!(".petgraph-{}.tmp", Uuid::new_v4()));
                let bytes = serde_json::to_vec(&snap).map_err(|e| {
                    CoreError::Internal(format!("Serialize petgraph JSON index failed: {e}"))
                })?;
                fs::write(&tmp, &bytes)?;
                fs::rename(&tmp, self.json_snapshot_path())?;
            }
            PetgraphCacheMode::Bincode => {
                let snap = PersistedPetgraphSnapshot {
                    meta: meta.clone(),
                    graph: graph.clone(),
                };
                let tmp = self.index_dir.join(format!(".petgraph-{}.tmp", Uuid::new_v4()));
                let bytes = bincode::encode_to_vec(&snap, bincode::config::standard())
                    .map_err(|e| {
                        CoreError::Internal(format!("Encode petgraph bincode index failed: {e}"))
                    })?;
                fs::write(&tmp, &bytes)?;
                fs::rename(&tmp, self.bin_snapshot_path())?;
            }
            PetgraphCacheMode::Sqlite => {
                let mut conn = self.open_sqlite_cache()?;
                let tx = conn.transaction()?;
                tx.execute("DELETE FROM pg_nodes", [])?;
                tx.execute("DELETE FROM pg_edges", [])?;
                {
                    let mut nstmt =
                        tx.prepare_cached("INSERT INTO pg_nodes (id, payload) VALUES (?1, ?2)")?;
                    for node in &graph.nodes {
                        let blob =
                            bincode::encode_to_vec(node, bincode::config::standard())
                                .map_err(|e| CoreError::Internal(e.to_string()))?;
                        nstmt.execute(params![node.id, blob])?;
                    }
                    let mut estmt = tx.prepare_cached(
                        "INSERT INTO pg_edges (edge_key, payload) VALUES (?1, ?2)",
                    )?;
                    for edge in &graph.edges {
                        let blob =
                            bincode::encode_to_vec(edge, bincode::config::standard())
                                .map_err(|e| CoreError::Internal(e.to_string()))?;
                        estmt.execute(params![edge.key(), blob])?;
                    }
                }
                let mut header = graph.clone();
                header.nodes.clear();
                header.edges.clear();
                let header_blob =
                    bincode::encode_to_vec(&header, bincode::config::standard())
                        .map_err(|e| CoreError::Internal(e.to_string()))?;
                let meta_blob = bincode::encode_to_vec(meta, bincode::config::standard())
                    .map_err(|e| CoreError::Internal(e.to_string()))?;
                tx.execute(
                    "INSERT OR REPLACE INTO pg_meta (k, v) VALUES ('header', ?1)",
                    params![header_blob],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO pg_meta (k, v) VALUES ('meta', ?1)",
                    params![meta_blob],
                )?;
                tx.commit()?;
            }
        }
        Ok(())
    }

    fn persist_incremental(&self, delta: &GraphDelta) -> CoreResult<()> {
        if self.index_dir.as_os_str().is_empty() {
            return Ok(());
        }
        if self.cache_mode != PetgraphCacheMode::Sqlite {
            return self.persist_full();
        }
        let (Some(meta), Some(graph)) = (&self.meta, &self.canonical_cache) else {
            return Ok(());
        };
        let mut conn = self.open_sqlite_cache()?;
        let tx = conn.transaction()?;
        {
            if !delta.removed_edge_keys.is_empty() {
                let mut del_e =
                    tx.prepare_cached("DELETE FROM pg_edges WHERE edge_key = ?1")?;
                for (s, t, et) in &delta.removed_edge_keys {
                    del_e.execute(params![format!("{s}\t{t}\t{et}")])?;
                }
            }
            if !delta.removed_node_ids.is_empty() {
                let mut del_n = tx.prepare_cached("DELETE FROM pg_nodes WHERE id = ?1")?;
                for id in &delta.removed_node_ids {
                    del_n.execute(params![id])?;
                }
            }
            if !delta.added_nodes.is_empty() || !delta.updated_nodes.is_empty() {
                let mut up_n = tx.prepare_cached(
                    "INSERT OR REPLACE INTO pg_nodes (id, payload) VALUES (?1, ?2)",
                )?;
                for node in delta.added_nodes.iter().chain(delta.updated_nodes.iter()) {
                    let blob = bincode::encode_to_vec(node, bincode::config::standard())
                        .map_err(|e| CoreError::Internal(e.to_string()))?;
                    up_n.execute(params![node.id, blob])?;
                }
            }
            if !delta.added_edges.is_empty() || !delta.updated_edges.is_empty() {
                let mut up_e = tx.prepare_cached(
                    "INSERT OR REPLACE INTO pg_edges (edge_key, payload) VALUES (?1, ?2)",
                )?;
                for edge in delta.added_edges.iter().chain(delta.updated_edges.iter()) {
                    let blob = bincode::encode_to_vec(edge, bincode::config::standard())
                        .map_err(|e| CoreError::Internal(e.to_string()))?;
                    up_e.execute(params![edge.key(), blob])?;
                }
            }
        }
        let mut header = graph.clone();
        header.nodes.clear();
        header.edges.clear();
        let header_blob = bincode::encode_to_vec(&header, bincode::config::standard())
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let meta_blob = bincode::encode_to_vec(meta, bincode::config::standard())
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        tx.execute(
            "INSERT OR REPLACE INTO pg_meta (k, v) VALUES ('header', ?1)",
            params![header_blob],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO pg_meta (k, v) VALUES ('meta', ?1)",
            params![meta_blob],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn rebuild_from_canonical(&mut self, canonical: &WikiGraph) {
        self.graph.clear();
        self.node_idx.clear();
        self.edge_idx.clear();

        for node in &canonical.nodes {
            let idx = self.graph.add_node(node.clone());
            self.node_idx.insert(node.id.clone(), idx);
        }
        for edge in &canonical.edges {
            if let (Some(&s), Some(&t)) = (self.node_idx.get(&edge.source), self.node_idx.get(&edge.target)) {
                let eidx = self.graph.add_edge(s, t, edge.clone());
                self.edge_idx.insert(edge.key(), eidx);
            }
        }
    }

    fn apply_delta(&mut self, delta: &GraphDelta) {
        // 1. Remove deleted edges first
        for (src, dst, etype) in &delta.removed_edge_keys {
            let key = format!("{src}\t{dst}\t{etype}");
            if let Some(eidx) = self.edge_idx.remove(&key) {
                self.graph.remove_edge(eidx);
                // `DiGraph::remove_edge` swaps the last edge index into `eidx`; refresh map if needed.
                self.rebuild_edge_index_map();
            }
        }

        // 2. Remove deleted nodes (note: DiGraph::remove_node swaps last node index, so refresh maps if any removed)
        let mut removed_any_node = false;
        for id in &delta.removed_node_ids {
            if let Some(idx) = self.node_idx.remove(id) {
                self.graph.remove_node(idx);
                removed_any_node = true;
            }
        }
        if removed_any_node {
            self.rebuild_index_maps();
        }

        // 3. Add new nodes & update modified nodes
        for node in &delta.added_nodes {
            if !self.node_idx.contains_key(&node.id) {
                let idx = self.graph.add_node(node.clone());
                self.node_idx.insert(node.id.clone(), idx);
            }
        }
        for node in &delta.updated_nodes {
            if let Some(&idx) = self.node_idx.get(&node.id) {
                self.graph[idx] = node.clone();
            }
        }

        // 4. Add new edges & update modified edges
        for edge in &delta.added_edges {
            let key = edge.key();
            if !self.edge_idx.contains_key(&key) {
                if let (Some(&s), Some(&t)) = (self.node_idx.get(&edge.source), self.node_idx.get(&edge.target)) {
                    let eidx = self.graph.add_edge(s, t, edge.clone());
                    self.edge_idx.insert(key, eidx);
                }
            }
        }
        for edge in &delta.updated_edges {
            let key = edge.key();
            if let Some(&eidx) = self.edge_idx.get(&key) {
                self.graph[eidx] = edge.clone();
            }
        }
    }

    fn rebuild_edge_index_map(&mut self) {
        self.edge_idx.clear();
        for eidx in self.graph.edge_indices() {
            if let Some(w) = self.graph.edge_weight(eidx) {
                self.edge_idx.insert(w.key(), eidx);
            }
        }
    }

    fn rebuild_index_maps(&mut self) {
        self.node_idx.clear();
        for nidx in self.graph.node_indices() {
            if let Some(w) = self.graph.node_weight(nidx) {
                self.node_idx.insert(w.id.clone(), nidx);
            }
        }
        self.rebuild_edge_index_map();
    }

    fn all_nodes_vec(&self) -> Vec<GraphNode> {
        self.graph.node_weights().cloned().collect()
    }

    fn resolve_node(&self, raw: &str) -> Option<(NodeIndex, &GraphNode)> {
        if let Some(&idx) = self.node_idx.get(raw) {
            return Some((idx, &self.graph[idx]));
        }
        let nodes = self.all_nodes_vec();
        let matched = resolve_node_id(&nodes, raw)?;
        let &idx = self.node_idx.get(&matched.id)?;
        Some((idx, &self.graph[idx]))
    }
}

impl GraphEngine for PetgraphEngine {
    fn backend_name(&self) -> &'static str {
        "petgraph"
    }

    fn meta(&self) -> Option<GraphIndexMeta> {
        self.meta.clone()
    }

    fn sync(&mut self, canonical: &WikiGraph, overrides_hash: &str) -> CoreResult<GraphSyncReport> {
        let start = Instant::now();

        if let Some(ref existing_meta) = self.meta {
            if existing_meta.index_schema_version == GRAPH_INDEX_SCHEMA_VERSION
                && existing_meta.canonical_schema_version == canonical.schema_version
                && existing_meta.cabinet_id == canonical.cabinet_id
                && existing_meta.inventory_fingerprint == canonical.inventory_fingerprint
                && existing_meta.overrides_hash == overrides_hash
            {
                let mut m = existing_meta.clone();
                m.last_sync_mode = "noop".into();
                return Ok(GraphSyncReport {
                    meta: m,
                    duration_ms: start.elapsed().as_millis() as u64,
                    added_nodes: 0,
                    updated_nodes: 0,
                    removed_nodes: 0,
                    added_edges: 0,
                    updated_edges: 0,
                    removed_edges: 0,
                });
            }
        }

        let (mode, added_n, updated_n, removed_n, added_e, updated_e, removed_e, inc_delta) =
            if let Some(ref prev) = self.canonical_cache {
                let delta = GraphDelta::compute(prev, canonical);
                let total_size = (prev.nodes.len() + prev.edges.len()).max(1);
                let change_ratio = delta.total_changes() as f64 / total_size as f64;
                if change_ratio <= 0.25 && delta.removed_node_ids.len() <= 500 {
                    let counts = (
                        delta.added_nodes.len(),
                        delta.updated_nodes.len(),
                        delta.removed_node_ids.len(),
                        delta.added_edges.len(),
                        delta.updated_edges.len(),
                        delta.removed_edge_keys.len(),
                    );
                    self.apply_delta(&delta);
                    ("incremental", counts.0, counts.1, counts.2, counts.3, counts.4, counts.5, Some(delta))
                } else {
                    self.rebuild_from_canonical(canonical);
                    ("full", canonical.nodes.len(), 0, 0, canonical.edges.len(), 0, 0, None)
                }
            } else {
                self.rebuild_from_canonical(canonical);
                ("full", canonical.nodes.len(), 0, 0, canonical.edges.len(), 0, 0, None)
            };

        let meta = GraphIndexMeta {
            index_schema_version: GRAPH_INDEX_SCHEMA_VERSION,
            canonical_schema_version: canonical.schema_version,
            cabinet_id: canonical.cabinet_id.clone(),
            inventory_fingerprint: canonical.inventory_fingerprint.clone(),
            overrides_hash: overrides_hash.to_string(),
            graph_generated_at: canonical.generated_at.clone(),
            backend: self.backend_name().to_string(),
            last_sync_mode: mode.to_string(),
            node_count: self.graph.node_count(),
            edge_count: self.graph.edge_count(),
            synced_at: Utc::now().to_rfc3339(),
        };

        self.canonical_cache = Some(canonical.clone());
        self.meta = Some(meta.clone());
        if let Some(ref delta) = inc_delta {
            self.persist_incremental(delta)?;
        } else {
            self.persist_full()?;
        }

        Ok(GraphSyncReport {
            meta,
            duration_ms: start.elapsed().as_millis() as u64,
            added_nodes: added_n,
            updated_nodes: updated_n,
            removed_nodes: removed_n,
            added_edges: added_e,
            updated_edges: updated_e,
            removed_edges: removed_e,
        })
    }

    fn schema(
        &self,
        scope: &GraphScopeFilter,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_schema")?;
        let sub = scope.subgraph_set();
        let mut allowed_ids: HashSet<&str> = HashSet::new();
        let mut by_node_type: BTreeMap<String, usize> = BTreeMap::new();
        let mut by_validation: BTreeMap<String, usize> = BTreeMap::new();
        let mut communities: HashSet<i64> = HashSet::new();
        let mut nodes_with_evidence = 0usize;

        for node in self.graph.node_weights() {
            if !scope.node_allowed(node, sub.as_ref()) {
                continue;
            }
            allowed_ids.insert(node.id.as_str());
            *by_node_type.entry(node.display_type()).or_insert(0) += 1;
            let vs = node
                .validation_status
                .clone()
                .unwrap_or_else(|| "unspecified".into());
            *by_validation.entry(vs).or_insert(0) += 1;
            if let Some(c) = node.community {
                communities.insert(c);
            }
            if node.evidence.as_ref().map(|e| !e.is_empty()).unwrap_or(false) {
                nodes_with_evidence += 1;
            }
        }

        let mut by_edge_type: BTreeMap<String, usize> = BTreeMap::new();
        let mut explicit_edges = 0usize;
        let mut inferred_edges = 0usize;
        let mut edges_with_evidence = 0usize;
        for edge in self.graph.edge_weights() {
            if !allowed_ids.contains(edge.source.as_str())
                || !allowed_ids.contains(edge.target.as_str())
                || !scope.edge_allowed(edge)
            {
                continue;
            }
            *by_edge_type.entry(edge.edge_type.clone()).or_insert(0) += 1;
            if edge.provenance == "explicit" {
                explicit_edges += 1;
            } else {
                inferred_edges += 1;
            }
            if edge.evidence.as_ref().map(|e| !e.is_empty()).unwrap_or(false) {
                edges_with_evidence += 1;
            }
        }

        let mut rows = Vec::new();
        for (k, v) in &by_node_type {
            rows.push(vec![
                AnalysisCell::String("node".into()),
                AnalysisCell::String(k.clone()),
                AnalysisCell::Int(*v as i64),
            ]);
        }
        for (k, v) in &by_edge_type {
            rows.push(vec![
                AnalysisCell::String("edge".into()),
                AnalysisCell::String(k.clone()),
                AnalysisCell::Int(*v as i64),
            ]);
        }

        let table = AnalysisTable {
            columns: vec!["element".into(), "type".into(), "count".into()],
            column_types: vec!["String".into(), "String".into(), "Int64".into()],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        let total_nodes = allowed_ids.len();
        let total_edges = explicit_edges + inferred_edges;
        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Graph scope has {} nodes, {} edges ({} explicit, {} inferred) across {} communities.",
                total_nodes,
                total_edges,
                explicit_edges,
                inferred_edges,
                communities.len()
            ),
            metrics: Some(json!({
                "nodes": total_nodes,
                "edges": total_edges,
                "explicitEdges": explicit_edges,
                "inferredEdges": inferred_edges,
                "communities": communities.len(),
                "nodesWithEvidence": nodes_with_evidence,
                "edgesWithEvidence": edges_with_evidence,
            })),
            evidence_ids: Vec::new(),
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "meta": self.meta,
                "nodes": total_nodes,
                "edges": total_edges,
                "explicitEdges": explicit_edges,
                "inferredEdges": inferred_edges,
                "communities": communities.len(),
                "byNodeType": by_node_type,
                "byEdgeType": by_edge_type,
                "byValidationStatus": by_validation,
                "nodesWithEvidence": nodes_with_evidence,
                "edgesWithEvidence": edges_with_evidence,
            }),
            observations: vec![obs],
            evidence: Vec::new(),
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn traverse(
        &self,
        req: &GraphTraverseRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_traverse")?;
        let Some((root_idx, root_node)) = self.resolve_node(&req.node) else {
            return Err(CoreError::NotFound(format!(
                "Graph node '{}' not found",
                req.node
            )));
        };
        let hops = req.hops.clamp(1, 4);
        let max_nodes = req.max_nodes.clamp(1, 500).min(guard.config.max_visited_nodes);
        let sub = req.scope.subgraph_set();

        let mut visited_depth: HashMap<NodeIndex, usize> = HashMap::new();
        visited_depth.insert(root_idx, 0);
        let mut queue: VecDeque<(NodeIndex, usize)> = VecDeque::new();
        queue.push_back((root_idx, 0));

        let mut collected_edges: Vec<(&GraphEdge, usize, &str)> = Vec::new();
        let mut seen_edge_keys: HashSet<String> = HashSet::new();
        let mut expansions = 0usize;

        while let Some((curr, depth)) = queue.pop_front() {
            expansions += 1;
            if expansions % 64 == 0 {
                guard.check("graph_traverse")?;
            }
            if depth >= hops || visited_depth.len() >= max_nodes {
                continue;
            }
            for dir in [Direction::Outgoing, Direction::Incoming] {
                let dir_label = if dir == Direction::Outgoing {
                    "outgoing"
                } else {
                    "incoming"
                };
                for eref in self.graph.edges_directed(curr, dir) {
                    let edge = eref.weight();
                    if !req.scope.edge_allowed(edge) {
                        continue;
                    }
                    let neighbor = if dir == Direction::Outgoing {
                        eref.target()
                    } else {
                        eref.source()
                    };
                    let n_node = &self.graph[neighbor];
                    if !req.scope.node_allowed(n_node, sub.as_ref()) {
                        continue;
                    }
                    let key = edge.key();
                    if seen_edge_keys.insert(key) {
                        collected_edges.push((edge, depth + 1, dir_label));
                    }
                    if !visited_depth.contains_key(&neighbor) && visited_depth.len() < max_nodes {
                        visited_depth.insert(neighbor, depth + 1);
                        queue.push_back((neighbor, depth + 1));
                    }
                }
            }
        }

        let mut evidence = node_evidence_refs(root_node);
        let mut rows = Vec::with_capacity(collected_edges.len());
        let mut inferred_count = 0usize;
        for (edge, hop, dir_label) in &collected_edges {
            if edge.provenance == "inferred" {
                inferred_count += 1;
            }
            evidence.extend(edge_evidence_refs(edge));
            let s_name = self
                .node_idx
                .get(&edge.source)
                .map(|&i| self.graph[i].name.as_str())
                .unwrap_or(edge.source.as_str());
            let t_name = self
                .node_idx
                .get(&edge.target)
                .map(|&i| self.graph[i].name.as_str())
                .unwrap_or(edge.target.as_str());
            rows.push(vec![
                AnalysisCell::Int(*hop as i64),
                AnalysisCell::String((*dir_label).into()),
                AnalysisCell::String(edge.source.clone()),
                AnalysisCell::String(s_name.into()),
                AnalysisCell::String(edge.edge_type.clone()),
                AnalysisCell::String(edge.target.clone()),
                AnalysisCell::String(t_name.into()),
                AnalysisCell::String(edge.provenance.clone()),
                AnalysisCell::Float(edge.confidence),
            ]);
        }

        let table = AnalysisTable {
            columns: vec![
                "hop".into(),
                "direction".into(),
                "source_id".into(),
                "source_name".into(),
                "edge_type".into(),
                "target_id".into(),
                "target_name".into(),
                "provenance".into(),
                "confidence".into(),
            ],
            column_types: vec![
                "Int64".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "Float64".into(),
            ],
            total_rows: rows.len(),
            rows,
            truncated: visited_depth.len() >= max_nodes,
        };

        let nodes_out: Vec<&GraphNode> = visited_depth.keys().map(|&i| &self.graph[i]).collect();
        let edges_out: Vec<&GraphEdge> = collected_edges.iter().map(|(e, _, _)| *e).collect();
        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Traversed {}-hop neighborhood around '{}' ({}): reached {} nodes and {} edges ({} inferred).",
                hops,
                root_node.name,
                root_node.id,
                nodes_out.len(),
                edges_out.len(),
                inferred_count
            ),
            metrics: Some(json!({
                "rootId": root_node.id,
                "hops": hops,
                "reachedNodes": nodes_out.len(),
                "edges": edges_out.len(),
                "inferredEdges": inferred_count,
            })),
            evidence_ids: evidence.iter().take(20).map(|e| e.id.clone()).collect(),
        };

        let mut caveats = Vec::new();
        if inferred_count > 0 {
            caveats.push(format!(
                "{inferred_count} of {} traversed edges are LLM-inferred; verify quotes and confidence.",
                edges_out.len()
            ));
        }

        let truncated = table.truncated;
        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "root": root_node,
                "hops": hops,
                "nodes": nodes_out,
                "edges": edges_out,
            }),
            observations: vec![obs],
            evidence,
            caveats,
            precision: if truncated {
                "truncated".into()
            } else {
                "exact".into()
            },
            approximation_reason: if truncated {
                Some(format!("Traversal stopped at maxNodes={max_nodes} limit."))
            } else {
                None
            },
        })
    }

    fn shortest_path(
        &self,
        req: &GraphShortestPathRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_shortest_path")?;
        let Some((from_idx, from_node)) = self.resolve_node(&req.from) else {
            return Err(CoreError::NotFound(format!(
                "Start node '{}' not found",
                req.from
            )));
        };
        let Some((to_idx, to_node)) = self.resolve_node(&req.to) else {
            return Err(CoreError::NotFound(format!(
                "Target node '{}' not found",
                req.to
            )));
        };
        let sub = req.scope.subgraph_set();

        let reconstruct = |meet_a: NodeIndex,
                           meet_b: NodeIndex,
                           fwd_parent: &HashMap<NodeIndex, Option<NodeIndex>>,
                           bwd_parent: &HashMap<NodeIndex, Option<NodeIndex>>|
         -> Vec<NodeIndex> {
            let mut left = Vec::new();
            let mut cur = Some(meet_a);
            while let Some(n) = cur {
                left.push(n);
                cur = *fwd_parent.get(&n).unwrap_or(&None);
            }
            left.reverse();

            let mut cur_r = Some(meet_b);
            while let Some(n) = cur_r {
                left.push(n);
                cur_r = *bwd_parent.get(&n).unwrap_or(&None);
            }
            left
        };

        // Bidirectional level-synchronous BFS always expanding the smaller frontier.
        // Preserves exact minimum hop count while preferring explicit / high-confidence edges.
        let bidir_bfs = |allow_claims: bool| -> CoreResult<Option<Vec<NodeIndex>>> {
            if from_idx == to_idx {
                return Ok(Some(vec![from_idx]));
            }
            let mut fwd_parent: HashMap<NodeIndex, Option<NodeIndex>> = HashMap::new();
            let mut bwd_parent: HashMap<NodeIndex, Option<NodeIndex>> = HashMap::new();
            fwd_parent.insert(from_idx, None);
            bwd_parent.insert(to_idx, None);

            let mut fwd_frontier: Vec<NodeIndex> = vec![from_idx];
            let mut bwd_frontier: Vec<NodeIndex> = vec![to_idx];
            let mut expansions = 0usize;

            while !fwd_frontier.is_empty() && !bwd_frontier.is_empty() {
                guard.check("graph_shortest_path")?;
                guard.check_visited(
                    fwd_parent.len() + bwd_parent.len(),
                    "graph_shortest_path",
                )?;

                let expand_fwd = fwd_frontier.len() <= bwd_frontier.len();
                let current_level = if expand_fwd {
                    std::mem::take(&mut fwd_frontier)
                } else {
                    std::mem::take(&mut bwd_frontier)
                };

                // Track the best-scoring meeting pair found at this exact hop depth
                let mut best_meet: Option<(NodeIndex, NodeIndex, f64)> = None;
                let mut next_candidates: HashMap<NodeIndex, (NodeIndex, f64)> = HashMap::new();

                for curr in current_level {
                    expansions += 1;
                    if expansions % 256 == 0 {
                        guard.check("graph_shortest_path")?;
                    }
                    for dir in [Direction::Outgoing, Direction::Incoming] {
                        for eref in self.graph.edges_directed(curr, dir) {
                            let edge = eref.weight();
                            if !req.scope.edge_allowed(edge) {
                                continue;
                            }
                            let nb = if dir == Direction::Outgoing {
                                eref.target()
                            } else {
                                eref.source()
                            };
                            if nb == curr {
                                continue;
                            }
                            let nb_node = &self.graph[nb];
                            if !req.scope.node_allowed(nb_node, sub.as_ref()) {
                                continue;
                            }
                            if !allow_claims
                                && nb_node.node_type == "claim"
                                && nb != to_idx
                                && nb != from_idx
                            {
                                continue;
                            }

                            let score = (if edge.provenance == "explicit" {
                                10.0
                            } else {
                                0.0
                            }) + edge.specificity() as f64
                                + edge.confidence;

                            let hit_opposite = if expand_fwd {
                                bwd_parent.contains_key(&nb)
                            } else {
                                fwd_parent.contains_key(&nb)
                            };

                            if hit_opposite {
                                let (ma, mb) = if expand_fwd { (curr, nb) } else { (nb, curr) };
                                let replace = match best_meet {
                                    None => true,
                                    Some((pa, pb, pscore)) => {
                                        score > pscore
                                            || ((score - pscore).abs() < 1e-9
                                                && (&self.graph[ma].id, &self.graph[mb].id)
                                                    < (&self.graph[pa].id, &self.graph[pb].id))
                                    }
                                };
                                if replace {
                                    best_meet = Some((ma, mb, score));
                                }
                                continue;
                            }

                            let already_visited = if expand_fwd {
                                fwd_parent.contains_key(&nb)
                            } else {
                                bwd_parent.contains_key(&nb)
                            };
                            if already_visited {
                                continue;
                            }

                            let update_next = match next_candidates.get(&nb) {
                                None => true,
                                Some(&(prev_curr, prev_score)) => {
                                    score > prev_score
                                        || ((score - prev_score).abs() < 1e-9
                                            && self.graph[curr].id < self.graph[prev_curr].id)
                                }
                            };
                            if update_next {
                                next_candidates.insert(nb, (curr, score));
                            }
                        }
                    }
                }

                if let Some((ma, mb, _)) = best_meet {
                    return Ok(Some(reconstruct(ma, mb, &fwd_parent, &bwd_parent)));
                }

                if expand_fwd {
                    for (nb, (p, _)) in next_candidates {
                        fwd_parent.insert(nb, Some(p));
                        fwd_frontier.push(nb);
                    }
                } else {
                    for (nb, (p, _)) in next_candidates {
                        bwd_parent.insert(nb, Some(p));
                        bwd_frontier.push(nb);
                    }
                }
            }
            Ok(None)
        };

        let path_indices = if req.include_claims {
            bidir_bfs(true)?
        } else {
            match bidir_bfs(false)? {
                Some(p) => Some(p),
                None => bidir_bfs(true)?,
            }
        };

        let Some(indices) = path_indices else {
            let obs = StructuralObservation {
                id: format!("obs:{}", Uuid::new_v4()),
                category: "graph_structure".into(),
                statement: format!(
                    "No path connects '{}' ({}) and '{}' ({}) under current filters.",
                    from_node.name, from_node.id, to_node.name, to_node.id
                ),
                metrics: Some(json!({ "connected": false })),
                evidence_ids: Vec::new(),
            };
            return Ok(GraphToolOutput {
                engine_name: self.backend_name().into(),
                table: AnalysisTable::empty(),
                data: json!({ "connected": false, "from": from_node, "to": to_node, "hops": [] }),
                observations: vec![obs],
                evidence: Vec::new(),
                caveats: Vec::new(),
                precision: "exact".into(),
                approximation_reason: None,
            });
        };

        let mut rows = Vec::new();
        let mut hops_json = Vec::new();
        let mut evidence = Vec::new();
        evidence.extend(node_evidence_refs(from_node));
        evidence.extend(node_evidence_refs(to_node));

        for step in 0..indices.len().saturating_sub(1) {
            let a = indices[step];
            let b = indices[step + 1];
            let mut best: Option<(&GraphEdge, &str, f64)> = None;
            for eref in self.graph.edges_directed(a, Direction::Outgoing) {
                if eref.target() == b && req.scope.edge_allowed(eref.weight()) {
                    let e = eref.weight();
                    let score = (if e.provenance == "explicit" { 10.0 } else { 0.0 })
                        + e.specificity() as f64
                        + e.confidence;
                    if best.map(|x| score > x.2).unwrap_or(true) {
                        best = Some((e, "forward", score));
                    }
                }
            }
            for eref in self.graph.edges_directed(a, Direction::Incoming) {
                if eref.source() == b && req.scope.edge_allowed(eref.weight()) {
                    let e = eref.weight();
                    let score = (if e.provenance == "explicit" { 10.0 } else { 0.0 })
                        + e.specificity() as f64
                        + e.confidence
                        - 0.01;
                    if best.map(|x| score > x.2).unwrap_or(true) {
                        best = Some((e, "reverse", score));
                    }
                }
            }
            if let Some((edge, dir, _)) = best {
                evidence.extend(edge_evidence_refs(edge));
                let a_node = &self.graph[a];
                let b_node = &self.graph[b];
                rows.push(vec![
                    AnalysisCell::Int((step + 1) as i64),
                    AnalysisCell::String(a_node.id.clone()),
                    AnalysisCell::String(a_node.name.clone()),
                    AnalysisCell::String(edge.edge_type.clone()),
                    AnalysisCell::String(dir.into()),
                    AnalysisCell::String(b_node.id.clone()),
                    AnalysisCell::String(b_node.name.clone()),
                    AnalysisCell::String(edge.provenance.clone()),
                    AnalysisCell::Float(edge.confidence),
                ]);
                hops_json.push(json!({
                    "step": step + 1,
                    "from": a_node,
                    "to": b_node,
                    "direction": dir,
                    "edge": edge,
                }));
            }
        }

        let table = AnalysisTable {
            columns: vec![
                "step".into(),
                "from_id".into(),
                "from_name".into(),
                "edge_type".into(),
                "direction".into(),
                "to_id".into(),
                "to_name".into(),
                "provenance".into(),
                "confidence".into(),
            ],
            column_types: vec![
                "Int64".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "Float64".into(),
            ],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Shortest path from '{}' to '{}' has {} hop(s).",
                from_node.name,
                to_node.name,
                hops_json.len()
            ),
            metrics: Some(json!({ "connected": true, "hopCount": hops_json.len() })),
            evidence_ids: evidence.iter().map(|e| e.id.clone()).collect(),
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "connected": true,
                "from": from_node,
                "to": to_node,
                "hops": hops_json,
            }),
            observations: vec![obs],
            evidence,
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn centrality(
        &self,
        req: &GraphCentralityRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_centrality")?;
        let sub = req.scope.subgraph_set();
        let active_nodes: Vec<NodeIndex> = self
            .graph
            .node_indices()
            .filter(|&i| req.scope.node_allowed(&self.graph[i], sub.as_ref()))
            .collect();
        let active_set: HashSet<NodeIndex> = active_nodes.iter().copied().collect();
        let n = active_nodes.len();
        if n == 0 {
            return Ok(GraphToolOutput {
                engine_name: self.backend_name().into(),
                table: AnalysisTable::empty(),
                data: json!({ "metric": req.metric, "ranked": [] }),
                observations: Vec::new(),
                evidence: Vec::new(),
                caveats: vec!["No nodes matched the active graph scope.".into()],
                precision: "exact".into(),
                approximation_reason: None,
            });
        }

        let estimated_mem = n
            .saturating_mul(64)
            .saturating_add(self.graph.edge_count().saturating_mul(24));
        guard.check_memory(estimated_mem, "graph_centrality")?;

        let pos_of: HashMap<NodeIndex, usize> = active_nodes
            .iter()
            .enumerate()
            .map(|(p, &idx)| (idx, p))
            .collect();

        let mut out_adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut in_deg: Vec<usize> = vec![0; n];
        let mut out_deg: Vec<usize> = vec![0; n];
        let mut undirected_adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut support_sources: Vec<usize> = vec![0; n];
        let mut active_edges = 0usize;

        for eref in self.graph.edge_references() {
            let edge = eref.weight();
            if !req.scope.edge_allowed(edge) {
                continue;
            }
            let (Some(&u), Some(&v)) = (pos_of.get(&eref.source()), pos_of.get(&eref.target())) else {
                continue;
            };
            if u == v {
                continue;
            }
            active_edges += 1;
            out_adj[u].push(v);
            out_deg[u] += 1;
            in_deg[v] += 1;
            undirected_adj[u].push(v);
            undirected_adj[v].push(u);
            if edge.edge_type == "cites" || edge.edge_type == "supported_by" {
                support_sources[u] += 1;
            }
        }
        for adj in &mut undirected_adj {
            adj.sort_unstable();
            adj.dedup();
        }
        guard.check("graph_centrality")?;

        let metric_name = req.metric.as_str();
        let mut betweenness_pivots_used: Option<usize> = None;
        let scores: Vec<f64> = match metric_name {
            "degree" => (0..n).map(|i| (in_deg[i] + out_deg[i]) as f64).collect(),
            "support_ratio" => (0..n)
                .map(|i| in_deg[i] as f64 / (support_sources[i] as f64 + 1.0))
                .collect(),
            "betweenness" => {
                let pivots = guard.betweenness_pivots(n, active_edges)?;
                betweenness_pivots_used = Some(pivots);
                compute_brandes_betweenness_guarded(&undirected_adj, pivots, guard)?
            }
            _ => compute_pagerank_guarded(&out_adj, 0.85, 30, guard)?,
        };

        let mut ranked: Vec<(usize, f64)> = scores.into_iter().enumerate().collect();
        ranked.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    self.graph[active_nodes[a.0]]
                        .id
                        .cmp(&self.graph[active_nodes[b.0]].id)
                })
        });

        let top_k = req.top_k.clamp(1, 200);
        let mut rows = Vec::new();
        let mut evidence = Vec::new();
        let mut items_json = Vec::new();

        for (rank_idx, (pos, score)) in ranked.into_iter().take(top_k).enumerate() {
            let nidx = active_nodes[pos];
            let node = &self.graph[nidx];
            if rank_idx < 10 {
                evidence.extend(node_evidence_refs(node));
            }
            let rounded = (score * 100_000.0).round() / 100_000.0;
            rows.push(vec![
                AnalysisCell::Int((rank_idx + 1) as i64),
                AnalysisCell::String(node.id.clone()),
                AnalysisCell::String(node.name.clone()),
                AnalysisCell::String(node.display_type()),
                node.community
                    .map(AnalysisCell::Int)
                    .unwrap_or(AnalysisCell::Null),
                AnalysisCell::Float(rounded),
                AnalysisCell::Int(in_deg[pos] as i64),
                AnalysisCell::Int(out_deg[pos] as i64),
                AnalysisCell::Int(support_sources[pos] as i64),
            ]);
            items_json.push(json!({
                "rank": rank_idx + 1,
                "id": node.id,
                "name": node.name,
                "type": node.display_type(),
                "community": node.community,
                "score": rounded,
                "inDegree": in_deg[pos],
                "outDegree": out_deg[pos],
                "supportingSources": support_sources[pos],
                "pagePath": node.page_path,
            }));
        }

        let table = AnalysisTable {
            columns: vec![
                "rank".into(),
                "node_id".into(),
                "name".into(),
                "type".into(),
                "community".into(),
                "score".into(),
                "in_degree".into(),
                "out_degree".into(),
                "supporting_sources".into(),
            ],
            column_types: vec![
                "Int64".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "Int64".into(),
                "Float64".into(),
                "Int64".into(),
                "Int64".into(),
                "Int64".into(),
            ],
            total_rows: n,
            truncated: n > top_k,
            rows,
        };

        let top_label = items_json
            .first()
            .and_then(|v| v.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("none");
        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Ranked {} nodes by {} centrality; top node is '{}'.",
                active_set.len(),
                metric_name,
                top_label
            ),
            metrics: Some(json!({ "metric": metric_name, "evaluatedNodes": n })),
            evidence_ids: evidence.iter().take(10).map(|e| e.id.clone()).collect(),
        };

        let mut caveats = Vec::new();
        let mut precision = "exact".to_string();
        let mut approximation_reason = None;
        if let Some(pivots) = betweenness_pivots_used {
            if n > pivots {
                let reason = format!(
                    "Betweenness centrality used deterministic {pivots}-pivot Brandes sampling over {n} nodes (bounded by graph execution budget)."
                );
                caveats.push(reason.clone());
                precision = "approximate".into();
                approximation_reason = Some(reason);
            }
        }

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({ "metric": metric_name, "ranked": items_json }),
            observations: vec![obs],
            evidence,
            caveats,
            precision,
            approximation_reason,
        })
    }

    fn communities(
        &self,
        req: &GraphCommunitiesRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_communities")?;
        let sub = req.scope.subgraph_set();
        let mut members: BTreeMap<i64, Vec<&GraphNode>> = BTreeMap::new();
        let mut node_comm: HashMap<&str, i64> = HashMap::new();

        for node in self.graph.node_weights() {
            if !req.scope.node_allowed(node, sub.as_ref()) {
                continue;
            }
            if let Some(c) = node.community {
                members.entry(c).or_default().push(node);
                node_comm.insert(node.id.as_str(), c);
            }
        }

        let mut internal_edges: HashMap<i64, usize> = HashMap::new();
        let mut external_edges: HashMap<i64, usize> = HashMap::new();
        let mut bridge_pairs: HashMap<(i64, i64), usize> = HashMap::new();

        for edge in self.graph.edge_weights() {
            if !req.scope.edge_allowed(edge) {
                continue;
            }
            let (Some(&cs), Some(&ct)) = (
                node_comm.get(edge.source.as_str()),
                node_comm.get(edge.target.as_str()),
            ) else {
                continue;
            };
            if cs == ct {
                *internal_edges.entry(cs).or_insert(0) += 1;
            } else {
                *external_edges.entry(cs).or_insert(0) += 1;
                *external_edges.entry(ct).or_insert(0) += 1;
                let pair = if cs < ct { (cs, ct) } else { (ct, cs) };
                *bridge_pairs.entry(pair).or_insert(0) += 1;
            }
        }

        let mut ranked: Vec<(i64, Vec<&GraphNode>)> = members.into_iter().collect();
        ranked.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

        let total_communities = ranked.len();
        let top_k = req.top_k.clamp(1, 100);
        let mut rows = Vec::new();
        let mut communities_json = Vec::new();
        let mut evidence = Vec::new();

        for (comm_id, mut nodes) in ranked.into_iter().take(top_k) {
            nodes.sort_by(|a, b| {
                b.degree
                    .unwrap_or(0)
                    .cmp(&a.degree.unwrap_or(0))
                    .then_with(|| a.id.cmp(&b.id))
            });
            let top_hubs: Vec<String> = nodes.iter().take(3).map(|n| n.name.clone()).collect();
            if let Some(hub) = nodes.first() {
                evidence.extend(node_evidence_refs(hub));
            }
            let int_e = *internal_edges.get(&comm_id).unwrap_or(&0);
            let ext_e = *external_edges.get(&comm_id).unwrap_or(&0);
            rows.push(vec![
                AnalysisCell::Int(comm_id),
                AnalysisCell::Int(nodes.len() as i64),
                AnalysisCell::Int(int_e as i64),
                AnalysisCell::Int(ext_e as i64),
                AnalysisCell::String(top_hubs.join(", ")),
            ]);
            communities_json.push(json!({
                "community": comm_id,
                "size": nodes.len(),
                "internalEdges": int_e,
                "externalEdges": ext_e,
                "topHubs": top_hubs,
            }));
        }

        let mut bridges_json: Vec<Value> = bridge_pairs
            .into_iter()
            .map(|((a, b), cnt)| json!({ "communityA": a, "communityB": b, "bridgeEdges": cnt }))
            .collect();
        bridges_json.sort_by(|a, b| {
            b["bridgeEdges"]
                .as_u64()
                .unwrap_or(0)
                .cmp(&a["bridgeEdges"].as_u64().unwrap_or(0))
        });
        bridges_json.truncate(20);

        let table = AnalysisTable {
            columns: vec![
                "community".into(),
                "size".into(),
                "internal_edges".into(),
                "external_edges".into(),
                "top_hubs".into(),
            ],
            column_types: vec![
                "Int64".into(),
                "Int64".into(),
                "Int64".into(),
                "Int64".into(),
                "String".into(),
            ],
            total_rows: total_communities,
            truncated: total_communities > top_k,
            rows,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Found {} communities across {} scoped nodes.",
                total_communities,
                node_comm.len()
            ),
            metrics: Some(json!({ "communityCount": total_communities })),
            evidence_ids: evidence.iter().take(10).map(|e| e.id.clone()).collect(),
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "communities": communities_json,
                "bridges": bridges_json,
            }),
            observations: vec![obs],
            evidence,
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn patterns(
        &self,
        req: &GraphPatternsRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_patterns")?;
        let sub = req.scope.subgraph_set();
        let allowed_ids: HashSet<&str> = self
            .graph
            .node_weights()
            .filter(|n| req.scope.node_allowed(n, sub.as_ref()))
            .map(|n| n.id.as_str())
            .collect();
        let top_k = req.top_k.clamp(1, 100);
        let kind = req.pattern.as_str();

        let mut rows = Vec::new();
        let mut evidence = Vec::new();
        let mut caveats = Vec::new();
        let mut contradictions = Vec::new();
        let mut unlinked_comentions = Vec::new();
        let mut claim_chains = Vec::new();

        if kind == "contradictions" || kind == "all" {
            for edge in self.graph.edge_weights() {
                if edge.edge_type != "contradicts"
                    || !allowed_ids.contains(edge.source.as_str())
                    || !allowed_ids.contains(edge.target.as_str())
                    || !req.scope.edge_allowed(edge)
                {
                    continue;
                }
                evidence.extend(edge_evidence_refs(edge));
                contradictions.push(json!({
                    "source": edge.source,
                    "target": edge.target,
                    "confidence": edge.confidence,
                    "provenance": edge.provenance,
                    "description": edge.description,
                }));
                rows.push(vec![
                    AnalysisCell::String("contradiction".into()),
                    AnalysisCell::String(edge.source.clone()),
                    AnalysisCell::String(edge.target.clone()),
                    AnalysisCell::Float(edge.confidence),
                    AnalysisCell::String(edge.description.clone().unwrap_or_default()),
                ]);
                if contradictions.len() >= top_k {
                    break;
                }
            }
        }

        let mut pair_cap_reason: Option<String> = None;
        if kind == "unlinked_comentions" || kind == "all" {
            // Find pairs of non-claim nodes that share >= 2 neighbors without a direct edge.
            let mut adj: HashMap<&str, HashSet<&str>> = HashMap::new();
            for edge in self.graph.edge_weights() {
                if !allowed_ids.contains(edge.source.as_str())
                    || !allowed_ids.contains(edge.target.as_str())
                    || !req.scope.edge_allowed(edge)
                    || edge.source == edge.target
                {
                    continue;
                }
                adj.entry(edge.source.as_str())
                    .or_default()
                    .insert(edge.target.as_str());
                adj.entry(edge.target.as_str())
                    .or_default()
                    .insert(edge.source.as_str());
            }

            let mut shared_counts: HashMap<(&str, &str), usize> = HashMap::new();
            let max_deg = guard.config.comention_max_degree;
            let max_pairs = guard.config.comention_max_pairs;
            let mut pairs_checked = 0usize;
            let mut pair_cap_hit = false;
            'hubs: for (hub, nbs) in &adj {
                // Skip super-hubs (> max_deg neighbors) to keep O(sum d^2) bounded and avoid noisy overview nodes.
                if nbs.len() < 2 || nbs.len() > max_deg {
                    continue;
                }
                let list: Vec<&str> = nbs.iter().copied().collect();
                for i in 0..list.len() {
                    for j in (i + 1)..list.len() {
                        pairs_checked += 1;
                        if pairs_checked % 4096 == 0 {
                            guard.check("graph_patterns:unlinked_comentions")?;
                        }
                        if pairs_checked > max_pairs {
                            pair_cap_hit = true;
                            break 'hubs;
                        }
                        let (a, b) = if list[i] < list[j] {
                            (list[i], list[j])
                        } else {
                            (list[j], list[i])
                        };
                        if adj.get(a).map(|s| s.contains(b)).unwrap_or(false) {
                            continue;
                        }
                        if a.starts_with("claim:") || b.starts_with("claim:") || *hub == a || *hub == b {
                            continue;
                        }
                        *shared_counts.entry((a, b)).or_insert(0) += 1;
                    }
                }
            }
            if pair_cap_hit {
                let reason = format!(
                    "Unlinked co-mention scan stopped at {max_pairs} candidate pairs to respect graph execution budget."
                );
                caveats.push(reason.clone());
                pair_cap_reason = Some(reason);
            }
            let mut ranked: Vec<((&str, &str), usize)> = shared_counts
                .into_iter()
                .filter(|(_, c)| *c >= 2)
                .collect();
            ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

            for ((a, b), shared) in ranked.into_iter().take(top_k) {
                unlinked_comentions.push(json!({
                    "nodeA": a,
                    "nodeB": b,
                    "sharedNeighbors": shared,
                }));
                rows.push(vec![
                    AnalysisCell::String("unlinked_comention".into()),
                    AnalysisCell::String(a.into()),
                    AnalysisCell::String(b.into()),
                    AnalysisCell::Float(shared as f64),
                    AnalysisCell::String(format!("{shared} shared neighbors with no direct link")),
                ]);
            }
        }

        if kind == "claim_chains" || kind == "all" {
            for node in self.graph.node_weights() {
                if node.node_type != "claim" || !allowed_ids.contains(node.id.as_str()) {
                    continue;
                }
                let Some(&cidx) = self.node_idx.get(&node.id) else {
                    continue;
                };
                let supports: Vec<String> = self
                    .graph
                    .edges_directed(cidx, Direction::Outgoing)
                    .filter(|e| e.weight().edge_type == "supported_by")
                    .map(|e| e.weight().target.clone())
                    .collect();
                let asserters: Vec<String> = self
                    .graph
                    .edges_directed(cidx, Direction::Incoming)
                    .filter(|e| e.weight().edge_type == "asserts")
                    .map(|e| e.weight().source.clone())
                    .collect();
                if !supports.is_empty() || !asserters.is_empty() {
                    claim_chains.push(json!({
                        "claimId": node.id,
                        "name": node.name,
                        "assertedBy": asserters,
                        "supportedBy": supports,
                    }));
                    if claim_chains.len() >= top_k {
                        break;
                    }
                }
            }
        }

        let table = AnalysisTable {
            columns: vec![
                "pattern".into(),
                "node_a".into(),
                "node_b".into(),
                "score".into(),
                "detail".into(),
            ],
            column_types: vec![
                "String".into(),
                "String".into(),
                "String".into(),
                "Float64".into(),
                "String".into(),
            ],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Pattern scan found {} contradictions, {} unlinked co-mentioned pairs, and {} claim-support chains.",
                contradictions.len(),
                unlinked_comentions.len(),
                claim_chains.len()
            ),
            metrics: Some(json!({
                "contradictions": contradictions.len(),
                "unlinkedComentions": unlinked_comentions.len(),
                "claimChains": claim_chains.len(),
            })),
            evidence_ids: evidence.iter().take(20).map(|e| e.id.clone()).collect(),
        };

        let precision = if pair_cap_reason.is_some() {
            "approximate".into()
        } else {
            "exact".into()
        };
        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "contradictions": contradictions,
                "unlinkedComentions": unlinked_comentions,
                "claimChains": claim_chains,
            }),
            observations: vec![obs],
            evidence,
            caveats,
            precision,
            approximation_reason: pair_cap_reason,
        })
    }

    fn orphans(
        &self,
        req: &GraphOrphansRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_orphans")?;
        let sub = req.scope.subgraph_set();
        let limit = req.limit.clamp(1, 200);
        let mut isolated = Vec::new();
        let mut inbound_orphan_pages = Vec::new();
        let mut rows = Vec::new();
        let mut evidence = Vec::new();

        for nidx in self.graph.node_indices() {
            let node = &self.graph[nidx];
            if !req.scope.node_allowed(node, sub.as_ref()) {
                continue;
            }
            let in_cnt = self
                .graph
                .edges_directed(nidx, Direction::Incoming)
                .filter(|e| req.scope.edge_allowed(e.weight()))
                .count();
            let out_cnt = self
                .graph
                .edges_directed(nidx, Direction::Outgoing)
                .filter(|e| req.scope.edge_allowed(e.weight()))
                .count();
            if in_cnt == 0 && out_cnt == 0 {
                if isolated.len() < limit {
                    evidence.extend(node_evidence_refs(node));
                    rows.push(vec![
                        AnalysisCell::String("isolated".into()),
                        AnalysisCell::String(node.id.clone()),
                        AnalysisCell::String(node.name.clone()),
                        AnalysisCell::String(node.display_type()),
                        AnalysisCell::Int(0),
                        AnalysisCell::Int(0),
                    ]);
                }
                isolated.push(json!({
                    "id": node.id,
                    "name": node.name,
                    "type": node.display_type(),
                    "pagePath": node.page_path,
                }));
            } else if node.node_type == "page"
                && node.page_kind.as_deref() != Some("overview")
                && node.page_kind.as_deref() != Some("concept-table")
                && in_cnt == 0
            {
                if inbound_orphan_pages.len() < limit {
                    evidence.extend(node_evidence_refs(node));
                    rows.push(vec![
                        AnalysisCell::String("inbound_orphan_page".into()),
                        AnalysisCell::String(node.id.clone()),
                        AnalysisCell::String(node.name.clone()),
                        AnalysisCell::String(node.display_type()),
                        AnalysisCell::Int(0),
                        AnalysisCell::Int(out_cnt as i64),
                    ]);
                }
                inbound_orphan_pages.push(json!({
                    "id": node.id,
                    "name": node.name,
                    "pageKind": node.page_kind,
                    "pagePath": node.page_path,
                    "outDegree": out_cnt,
                }));
            }
        }

        let table = AnalysisTable {
            columns: vec![
                "orphan_kind".into(),
                "node_id".into(),
                "name".into(),
                "type".into(),
                "in_degree".into(),
                "out_degree".into(),
            ],
            column_types: vec![
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "Int64".into(),
                "Int64".into(),
            ],
            total_rows: isolated.len() + inbound_orphan_pages.len(),
            truncated: isolated.len() > limit || inbound_orphan_pages.len() > limit,
            rows,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Detected {} completely isolated nodes and {} inbound-orphan content pages.",
                isolated.len(),
                inbound_orphan_pages.len()
            ),
            metrics: Some(json!({
                "isolatedCount": isolated.len(),
                "inboundOrphanPages": inbound_orphan_pages.len(),
            })),
            evidence_ids: evidence.iter().take(20).map(|e| e.id.clone()).collect(),
        };

        let truncated = table.truncated;
        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "isolated": isolated.into_iter().take(limit).collect::<Vec<_>>(),
                "inboundOrphanPages": inbound_orphan_pages.into_iter().take(limit).collect::<Vec<_>>(),
            }),
            observations: vec![obs],
            evidence,
            caveats: Vec::new(),
            precision: if truncated {
                "truncated".into()
            } else {
                "exact".into()
            },
            approximation_reason: if truncated {
                Some(format!("Orphan listing truncated to top {limit} entries per category."))
            } else {
                None
            },
        })
    }

    fn compare_regions(
        &self,
        req: &GraphCompareRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_compare")?;
        let sub = req.scope.subgraph_set();

        let (label_a, set_a, label_b, set_b): (String, HashSet<String>, String, HashSet<String>) =
            if req.mode == "subgraphs" && (!req.group_a_node_ids.is_empty() || !req.group_b_node_ids.is_empty()) {
                let la = req.label_a.clone().unwrap_or_else(|| "Subgraph A".into());
                let lb = req.label_b.clone().unwrap_or_else(|| "Subgraph B".into());
                let sa: HashSet<String> = req.group_a_node_ids.iter().cloned().collect();
                let sb: HashSet<String> = req.group_b_node_ids.iter().cloned().collect();
                (la, sa, lb, sb)
            } else {
                // Default / "communities" mode: compare two communities (explicit or top 2 largest)
                let mut comm_members: BTreeMap<i64, Vec<String>> = BTreeMap::new();
                for node in self.graph.node_weights() {
                    if !req.scope.node_allowed(node, sub.as_ref()) {
                        continue;
                    }
                    if let Some(c) = node.community {
                        comm_members.entry(c).or_default().push(node.id.clone());
                    }
                }
                let mut ranked: Vec<(i64, Vec<String>)> = comm_members.into_iter().collect();
                ranked.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

                let ca = req.community_a.or_else(|| ranked.first().map(|(c, _)| *c));
                let cb = req.community_b.or_else(|| ranked.get(1).map(|(c, _)| *c));
                let (Some(ca), Some(cb)) = (ca, cb) else {
                    return Err(CoreError::InvalidPath(
                        "Need at least two communities or two non-empty subgraphs to compare.".into(),
                    ));
                };
                let sa: HashSet<String> = ranked
                    .iter()
                    .find(|(c, _)| *c == ca)
                    .map(|(_, v)| v.iter().cloned().collect())
                    .unwrap_or_default();
                let sb: HashSet<String> = ranked
                    .iter()
                    .find(|(c, _)| *c == cb)
                    .map(|(_, v)| v.iter().cloned().collect())
                    .unwrap_or_default();
                (
                    req.label_a.clone().unwrap_or_else(|| format!("Community {ca}")),
                    sa,
                    req.label_b.clone().unwrap_or_else(|| format!("Community {cb}")),
                    sb,
                )
            };

        let overlap: Vec<String> = set_a.intersection(&set_b).cloned().collect();
        let mut internal_a = 0usize;
        let mut internal_b = 0usize;
        let mut bridge_edges = 0usize;
        let mut contra_a = 0usize;
        let mut contra_b = 0usize;
        let mut contra_cross = 0usize;
        let mut bridge_nodes: HashSet<String> = HashSet::new();
        let mut edge_types_a: BTreeMap<String, usize> = BTreeMap::new();
        let mut edge_types_b: BTreeMap<String, usize> = BTreeMap::new();
        let mut evidence = Vec::new();

        for edge in self.graph.edge_weights() {
            if !req.scope.edge_allowed(edge) {
                continue;
            }
            let sa = set_a.contains(&edge.source);
            let ta = set_a.contains(&edge.target);
            let sb = set_b.contains(&edge.source);
            let tb = set_b.contains(&edge.target);

            if sa && ta {
                internal_a += 1;
                *edge_types_a.entry(edge.edge_type.clone()).or_insert(0) += 1;
                if edge.edge_type == "contradicts" {
                    contra_a += 1;
                }
            }
            if sb && tb {
                internal_b += 1;
                *edge_types_b.entry(edge.edge_type.clone()).or_insert(0) += 1;
                if edge.edge_type == "contradicts" {
                    contra_b += 1;
                }
            }
            if (sa && tb && !ta && !sb) || (sb && ta && !tb && !sa) {
                bridge_edges += 1;
                bridge_nodes.insert(edge.source.clone());
                bridge_nodes.insert(edge.target.clone());
                if edge.edge_type == "contradicts" {
                    contra_cross += 1;
                }
                if evidence.len() < 15 {
                    evidence.extend(edge_evidence_refs(edge));
                }
            }
        }

        let density_a = if set_a.len() > 1 {
            internal_a as f64 / (set_a.len() * (set_a.len() - 1)) as f64
        } else {
            0.0
        };
        let density_b = if set_b.len() > 1 {
            internal_b as f64 / (set_b.len() * (set_b.len() - 1)) as f64
        } else {
            0.0
        };

        let rows = vec![
            vec![
                AnalysisCell::String("node_count".into()),
                AnalysisCell::Float(set_a.len() as f64),
                AnalysisCell::Float(set_b.len() as f64),
                AnalysisCell::Float(set_b.len() as f64 - set_a.len() as f64),
            ],
            vec![
                AnalysisCell::String("internal_edges".into()),
                AnalysisCell::Float(internal_a as f64),
                AnalysisCell::Float(internal_b as f64),
                AnalysisCell::Float(internal_b as f64 - internal_a as f64),
            ],
            vec![
                AnalysisCell::String("density".into()),
                AnalysisCell::Float((density_a * 10_000.0).round() / 10_000.0),
                AnalysisCell::Float((density_b * 10_000.0).round() / 10_000.0),
                AnalysisCell::Float(((density_b - density_a) * 10_000.0).round() / 10_000.0),
            ],
            vec![
                AnalysisCell::String("contradictions".into()),
                AnalysisCell::Float(contra_a as f64),
                AnalysisCell::Float(contra_b as f64),
                AnalysisCell::Float(contra_b as f64 - contra_a as f64),
            ],
            vec![
                AnalysisCell::String("cross_bridge_edges".into()),
                AnalysisCell::Float(bridge_edges as f64),
                AnalysisCell::Float(bridge_edges as f64),
                AnalysisCell::Float(0.0),
            ],
            vec![
                AnalysisCell::String("overlapping_nodes".into()),
                AnalysisCell::Float(overlap.len() as f64),
                AnalysisCell::Float(overlap.len() as f64),
                AnalysisCell::Float(0.0),
            ],
        ];

        let table = AnalysisTable {
            columns: vec![
                "metric".into(),
                label_a.clone(),
                label_b.clone(),
                "delta_b_minus_a".into(),
            ],
            column_types: vec![
                "String".into(),
                "Float64".into(),
                "Float64".into(),
                "Float64".into(),
            ],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Compared '{}' ({} nodes, {} internal edges) vs '{}' ({} nodes, {} internal edges): {} overlapping nodes, {} cross-region bridge edges ({} cross-region contradictions).",
                label_a,
                set_a.len(),
                internal_a,
                label_b,
                set_b.len(),
                internal_b,
                overlap.len(),
                bridge_edges,
                contra_cross
            ),
            metrics: Some(json!({
                "nodesA": set_a.len(),
                "nodesB": set_b.len(),
                "internalEdgesA": internal_a,
                "internalEdgesB": internal_b,
                "overlapNodes": overlap.len(),
                "bridgeEdges": bridge_edges,
                "crossContradictions": contra_cross,
            })),
            evidence_ids: evidence.iter().map(|e| e.id.clone()).collect(),
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "mode": req.mode,
                "labelA": label_a,
                "labelB": label_b,
                "overlapNodeIds": overlap.into_iter().take(50).collect::<Vec<_>>(),
                "bridgeNodeIds": bridge_nodes.into_iter().take(50).collect::<Vec<_>>(),
                "edgeTypesA": edge_types_a,
                "edgeTypesB": edge_types_b,
                "bridgeEdges": bridge_edges,
                "crossContradictions": contra_cross,
            }),
            observations: vec![obs],
            evidence,
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn temporal_analysis(
        &self,
        req: &GraphTemporalRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_temporal_analysis")?;
        let sub = req.scope.subgraph_set();
        let bucket_kind = req.bucket.as_str();

        let mut buckets: BTreeMap<String, (usize, usize, usize, usize)> = BTreeMap::new();
        let mut undated_nodes = 0usize;
        let mut undated_edges = 0usize;
        let mut allowed_ids: HashSet<&str> = HashSet::new();

        for node in self.graph.node_weights() {
            if !req.scope.node_allowed(node, sub.as_ref()) {
                continue;
            }
            allowed_ids.insert(node.id.as_str());
            if let Some(ts) = node.effective_timestamp() {
                if let Some(key) = bucket_iso_timestamp(ts, bucket_kind) {
                    let entry = buckets.entry(key).or_insert((0, 0, 0, 0));
                    entry.0 += 1;
                    if node.node_type == "claim" || node.node_type == "entity" {
                        entry.3 += 1;
                    }
                    continue;
                }
            }
            undated_nodes += 1;
        }

        for edge in self.graph.edge_weights() {
            if !allowed_ids.contains(edge.source.as_str())
                || !allowed_ids.contains(edge.target.as_str())
                || !req.scope.edge_allowed(edge)
            {
                continue;
            }
            let ts = edge
                .source_date
                .as_deref()
                .or(edge.extracted_at.as_deref());
            if let Some(ts) = ts {
                if let Some(key) = bucket_iso_timestamp(ts, bucket_kind) {
                    let entry = buckets.entry(key).or_insert((0, 0, 0, 0));
                    entry.1 += 1;
                    if edge.edge_type == "contradicts" {
                        entry.2 += 1;
                    }
                    continue;
                }
            }
            undated_edges += 1;
        }

        let mut rows = Vec::with_capacity(buckets.len());
        let mut cum_nodes = 0i64;
        let mut cum_edges = 0i64;
        for (period, (new_nodes, new_edges, contradictions, claims_entities)) in &buckets {
            cum_nodes += *new_nodes as i64;
            cum_edges += *new_edges as i64;
            rows.push(vec![
                AnalysisCell::String(period.clone()),
                AnalysisCell::Int(*new_nodes as i64),
                AnalysisCell::Int(cum_nodes),
                AnalysisCell::Int(*new_edges as i64),
                AnalysisCell::Int(cum_edges),
                AnalysisCell::Int(*claims_entities as i64),
                AnalysisCell::Int(*contradictions as i64),
            ]);
        }

        let table = AnalysisTable {
            columns: vec![
                "period".into(),
                "new_nodes".into(),
                "cumulative_nodes".into(),
                "new_edges".into(),
                "cumulative_edges".into(),
                "claims_and_entities".into(),
                "contradictions".into(),
            ],
            column_types: vec![
                "String".into(),
                "Int64".into(),
                "Int64".into(),
                "Int64".into(),
                "Int64".into(),
                "Int64".into(),
                "Int64".into(),
            ],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        let mut caveats = Vec::new();
        if undated_nodes > 0 || undated_edges > 0 {
            caveats.push(format!(
                "{undated_nodes} nodes and {undated_edges} edges lacked parseable timestamps and were excluded from time buckets."
            ));
        }

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Temporal breakdown ({bucket_kind}) spans {} period(s): {} timestamped nodes and {} timestamped edges.",
                buckets.len(),
                cum_nodes,
                cum_edges
            ),
            metrics: Some(json!({
                "bucket": bucket_kind,
                "periods": buckets.len(),
                "timestampedNodes": cum_nodes,
                "timestampedEdges": cum_edges,
                "undatedNodes": undated_nodes,
                "undatedEdges": undated_edges,
            })),
            evidence_ids: Vec::new(),
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "bucket": bucket_kind,
                "periods": buckets.len(),
                "undatedNodes": undated_nodes,
                "undatedEdges": undated_edges,
            }),
            observations: vec![obs],
            evidence: Vec::new(),
            caveats,
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn link_candidates(
        &self,
        req: &GraphLinkCandidatesRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_link_candidates")?;
        let sub = req.scope.subgraph_set();
        let top_k = req.top_k.clamp(1, 100);
        let min_shared = req.min_shared.max(1);
        let method = req.method.as_str();

        // Build undirected adjacency for scoped nodes
        let mut allowed_ids: HashSet<&str> = HashSet::new();
        for node in self.graph.node_weights() {
            if req.scope.node_allowed(node, sub.as_ref()) {
                allowed_ids.insert(node.id.as_str());
            }
        }
        let estimated_mem = allowed_ids
            .len()
            .saturating_mul(96)
            .saturating_add(self.graph.edge_count().saturating_mul(32));
        guard.check_memory(estimated_mem, "graph_link_candidates")?;

        let mut adj: HashMap<&str, HashSet<&str>> = HashMap::new();
        for edge in self.graph.edge_weights() {
            if !allowed_ids.contains(edge.source.as_str())
                || !allowed_ids.contains(edge.target.as_str())
                || !req.scope.edge_allowed(edge)
                || edge.source == edge.target
            {
                continue;
            }
            adj.entry(edge.source.as_str())
                .or_default()
                .insert(edge.target.as_str());
            adj.entry(edge.target.as_str())
                .or_default()
                .insert(edge.source.as_str());
        }

        let focus_id: Option<String> = if let Some(ref raw_focus) = req.node {
            let Some((_, node)) = self.resolve_node(raw_focus) else {
                return Err(CoreError::NotFound(format!(
                    "Focus node '{raw_focus}' not found"
                )));
            };
            Some(node.id.clone())
        } else {
            None
        };

        // Accumulate (common_neighbors, adamic_adar, resource_allocation, shared_neighbor_ids)
        let mut pair_stats: HashMap<(&str, &str), (usize, f64, f64, Vec<&str>)> = HashMap::new();
        let max_deg = guard.config.comention_max_degree;
        let max_pairs = guard.config.comention_max_pairs;
        let mut pairs_checked = 0usize;
        let mut capped = false;

        if let Some(ref fid) = focus_id {
            let f_str = fid.as_str();
            if let Some(f_nbs) = adj.get(f_str) {
                for &mid in f_nbs {
                    let Some(mid_nbs) = adj.get(mid) else {
                        continue;
                    };
                    let deg_m = mid_nbs.len();
                    if deg_m < 2 || deg_m > max_deg {
                        continue;
                    }
                    let aa_contrib = 1.0 / (deg_m as f64).ln().max(1e-6);
                    let ra_contrib = 1.0 / deg_m as f64;
                    for &cand in mid_nbs {
                        pairs_checked += 1;
                        if pairs_checked % 4096 == 0 {
                            guard.check("graph_link_candidates")?;
                        }
                        if pairs_checked > max_pairs {
                            capped = true;
                            break;
                        }
                        if cand == f_str || f_nbs.contains(cand) || cand.starts_with("claim:") {
                            continue;
                        }
                        let entry = pair_stats
                            .entry((f_str, cand))
                            .or_insert_with(|| (0, 0.0, 0.0, Vec::new()));
                        entry.0 += 1;
                        entry.1 += aa_contrib;
                        entry.2 += ra_contrib;
                        if entry.3.len() < 5 {
                            entry.3.push(mid);
                        }
                    }
                    if capped {
                        break;
                    }
                }
            }
        } else {
            'outer: for (&mid, mid_nbs) in &adj {
                let deg_m = mid_nbs.len();
                if deg_m < 2 || deg_m > max_deg {
                    continue;
                }
                let aa_contrib = 1.0 / (deg_m as f64).ln().max(1e-6);
                let ra_contrib = 1.0 / deg_m as f64;
                let list: Vec<&str> = mid_nbs.iter().copied().collect();
                for i in 0..list.len() {
                    for j in (i + 1)..list.len() {
                        pairs_checked += 1;
                        if pairs_checked % 4096 == 0 {
                            guard.check("graph_link_candidates")?;
                        }
                        if pairs_checked > max_pairs {
                            capped = true;
                            break 'outer;
                        }
                        let (a, b) = if list[i] < list[j] {
                            (list[i], list[j])
                        } else {
                            (list[j], list[i])
                        };
                        if a.starts_with("claim:") || b.starts_with("claim:") {
                            continue;
                        }
                        if adj.get(a).map(|s| s.contains(b)).unwrap_or(false) {
                            continue;
                        }
                        let entry = pair_stats
                            .entry((a, b))
                            .or_insert_with(|| (0, 0.0, 0.0, Vec::new()));
                        entry.0 += 1;
                        entry.1 += aa_contrib;
                        entry.2 += ra_contrib;
                        if entry.3.len() < 5 {
                            entry.3.push(mid);
                        }
                    }
                }
            }
        }

        let mut scored: Vec<(&str, &str, usize, f64, f64, f64, f64, Vec<&str>)> = Vec::new();
        for ((a, b), (cn, aa, ra, sample_shared)) in pair_stats {
            if cn < min_shared {
                continue;
            }
            let deg_a = adj.get(a).map(|s| s.len()).unwrap_or(0);
            let deg_b = adj.get(b).map(|s| s.len()).unwrap_or(0);
            let union = (deg_a + deg_b).saturating_sub(cn).max(1);
            let jaccard = cn as f64 / union as f64;
            let primary = match method {
                "common_neighbors" => cn as f64,
                "adamic_adar" => aa,
                "jaccard" => jaccard,
                "resource_allocation" => ra,
                _ => aa + 2.0 * jaccard + ra,
            };
            scored.push((a, b, cn, aa, jaccard, ra, primary, sample_shared));
        }

        scored.sort_by(|x, y| {
            y.6.partial_cmp(&x.6)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| y.2.cmp(&x.2))
                .then_with(|| (x.0, x.1).cmp(&(y.0, y.1)))
        });

        let total_candidates = scored.len();
        let mut rows = Vec::new();
        let mut items_json = Vec::new();
        let mut evidence = Vec::new();

        for (rank_idx, (a, b, cn, aa, jaccard, ra, score, shared_ids)) in
            scored.into_iter().take(top_k).enumerate()
        {
            let a_node = self.node_idx.get(a).map(|&i| &self.graph[i]);
            let b_node = self.node_idx.get(b).map(|&i| &self.graph[i]);
            let a_name = a_node.map(|n| n.name.as_str()).unwrap_or(a);
            let b_name = b_node.map(|n| n.name.as_str()).unwrap_or(b);
            if rank_idx < 10 {
                if let Some(n) = a_node {
                    evidence.extend(node_evidence_refs(n));
                }
                if let Some(n) = b_node {
                    evidence.extend(node_evidence_refs(n));
                }
            }
            let shared_names: Vec<String> = shared_ids
                .iter()
                .map(|sid| {
                    self.node_idx
                        .get(*sid)
                        .map(|&i| self.graph[i].name.clone())
                        .unwrap_or_else(|| (*sid).to_string())
                })
                .collect();
            let r_score = (score * 10_000.0).round() / 10_000.0;
            let r_aa = (aa * 10_000.0).round() / 10_000.0;
            let r_jac = (jaccard * 10_000.0).round() / 10_000.0;
            let r_ra = (ra * 10_000.0).round() / 10_000.0;

            rows.push(vec![
                AnalysisCell::Int((rank_idx + 1) as i64),
                AnalysisCell::String(a.into()),
                AnalysisCell::String(a_name.into()),
                AnalysisCell::String(b.into()),
                AnalysisCell::String(b_name.into()),
                AnalysisCell::Float(r_score),
                AnalysisCell::Int(cn as i64),
                AnalysisCell::Float(r_aa),
                AnalysisCell::Float(r_jac),
                AnalysisCell::Float(r_ra),
                AnalysisCell::String(shared_names.join(", ")),
            ]);
            items_json.push(json!({
                "rank": rank_idx + 1,
                "nodeAId": a,
                "nodeAName": a_name,
                "nodeBId": b,
                "nodeBName": b_name,
                "score": r_score,
                "commonNeighbors": cn,
                "adamicAdar": r_aa,
                "jaccard": r_jac,
                "resourceAllocation": r_ra,
                "sharedExamples": shared_names,
            }));
        }

        let table = AnalysisTable {
            columns: vec![
                "rank".into(),
                "node_a_id".into(),
                "node_a_name".into(),
                "node_b_id".into(),
                "node_b_name".into(),
                "score".into(),
                "common_neighbors".into(),
                "adamic_adar".into(),
                "jaccard".into(),
                "resource_allocation".into(),
                "shared_neighbors".into(),
            ],
            column_types: vec![
                "Int64".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "Float64".into(),
                "Int64".into(),
                "Float64".into(),
                "Float64".into(),
                "Float64".into(),
                "String".into(),
            ],
            total_rows: total_candidates,
            truncated: total_candidates > top_k,
            rows,
        };

        let mut caveats = vec![
            "Link candidates are deterministic structural suggestions (shared topology), not verified facts; confirm against source documents before adding links.".into(),
        ];
        let mut precision = "exact".to_string();
        let mut approximation_reason = None;
        if capped {
            let reason = format!(
                "Link-candidate scan stopped at {max_pairs} pair evaluations (and skipped hubs with degree > {max_deg}) to respect graph execution budget."
            );
            caveats.push(reason.clone());
            precision = "approximate".into();
            approximation_reason = Some(reason);
        }

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Structural link prediction ({method}) identified {total_candidates} unconnected pair(s) sharing >= {min_shared} neighbor(s)."
            ),
            metrics: Some(json!({
                "method": method,
                "minShared": min_shared,
                "candidateCount": total_candidates,
            })),
            evidence_ids: evidence.iter().take(15).map(|e| e.id.clone()).collect(),
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "method": method,
                "focusNode": focus_id,
                "candidates": items_json,
            }),
            observations: vec![obs],
            evidence,
            caveats,
            precision,
            approximation_reason,
        })
    }

    fn personalized_pagerank(
        &self,
        req: &GraphPersonalizedPageRankRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_personalized_pagerank:start")?;
        // Resolve seed nodes from seed_node_ids, seed_page_path, or scope.subgraph_node_ids
        let mut seed_id_set: HashSet<String> = HashSet::new();
        for raw in &req.seed_node_ids {
            if let Some((_, node)) = self.resolve_node(raw) {
                seed_id_set.insert(node.id.clone());
            }
        }
        if let Some(ref page_path) = req.seed_page_path {
            let trimmed = page_path.trim().trim_start_matches('/').to_ascii_lowercase();
            if !trimmed.is_empty() {
                for node in self.graph.node_weights() {
                    if let Some(ref pp) = node.page_path {
                        if pp.trim().trim_start_matches('/').to_ascii_lowercase() == trimmed {
                            seed_id_set.insert(node.id.clone());
                        }
                    }
                }
                if seed_id_set.is_empty() {
                    if let Some((_, node)) = self.resolve_node(page_path) {
                        seed_id_set.insert(node.id.clone());
                    }
                }
            }
        }
        let seeds_from_subgraph = seed_id_set.is_empty() && !req.scope.subgraph_node_ids.is_empty();
        if seeds_from_subgraph {
            for raw in &req.scope.subgraph_node_ids {
                if let Some((_, node)) = self.resolve_node(raw) {
                    seed_id_set.insert(node.id.clone());
                }
            }
        }
        if seed_id_set.is_empty() {
            return Err(CoreError::InvalidPath(
                "graph_personalized_pagerank requires at least one valid seed via seedNodeIds, seedPagePath, or scope.subgraphNodeIds.".into(),
            ));
        }

        // If seeds came from subgraph selection, expand PPR over the broader graph (still respecting
        // nodeTypes/communities/tags) so Personalized PageRank surfaces related nodes around the selection.
        let effective_sub = if seeds_from_subgraph {
            None
        } else {
            req.scope.subgraph_set()
        };

        let mut active_nodes: Vec<NodeIndex> = Vec::new();
        let mut idx_map: HashMap<NodeIndex, usize> = HashMap::new();
        for nidx in self.graph.node_indices() {
            let node = &self.graph[nidx];
            if req.scope.node_allowed(node, effective_sub.as_ref())
                || seed_id_set.contains(&node.id)
            {
                let pos = active_nodes.len();
                active_nodes.push(nidx);
                idx_map.insert(nidx, pos);
            }
        }

        let n = active_nodes.len();
        let est_mem = n
            .saturating_mul(64)
            .saturating_add(self.graph.edge_count().saturating_mul(24));
        guard.check_memory(est_mem, "graph_personalized_pagerank")?;

        // Build undirected weighted transition lists (knowledge graphs have bidirectional conceptual influence)
        let mut adj: Vec<Vec<(usize, f64)>> = vec![Vec::new(); n];
        for edge in self.graph.edge_references() {
            if !req.scope.edge_allowed(edge.weight()) {
                continue;
            }
            if let (Some(&u), Some(&v)) = (idx_map.get(&edge.source()), idx_map.get(&edge.target()))
            {
                if u == v {
                    continue;
                }
                let w = edge.weight().confidence.clamp(0.1, 1.0);
                adj[u].push((v, w));
                adj[v].push((u, w));
            }
        }
        let out_weight: Vec<f64> = adj
            .iter()
            .map(|nbrs| nbrs.iter().map(|(_, w)| *w).sum())
            .collect();

        let seed_positions: Vec<usize> = active_nodes
            .iter()
            .enumerate()
            .filter_map(|(pos, &nidx)| {
                if seed_id_set.contains(&self.graph[nidx].id) {
                    Some(pos)
                } else {
                    None
                }
            })
            .collect();
        if seed_positions.is_empty() {
            return Err(CoreError::NotFound("Resolved PPR seed nodes are outside scope".into()));
        }

        // Personalization vector `v` uniform over seeds
        let inv_seeds = 1.0 / seed_positions.len() as f64;
        let mut p = vec![0.0f64; n];
        for &sp in &seed_positions {
            p[sp] = inv_seeds;
        }
        let mut next = vec![0.0f64; n];

        let damping = req.damping.clamp(0.10, 0.99);
        let max_iters = req.max_iterations.clamp(5, 100);
        let tol = 1e-6;
        let mut iterations = 0usize;
        let mut residual = 1.0f64;

        for iter in 0..max_iters {
            guard.check("graph_personalized_pagerank:iter")?;
            next.fill(0.0);
            let mut dangling = 0.0f64;
            for u in 0..n {
                if out_weight[u] <= 0.0 {
                    dangling += p[u];
                } else {
                    let scale = damping * p[u] / out_weight[u];
                    for &(v, w) in &adj[u] {
                        next[v] += scale * w;
                    }
                }
            }
            let teleport = (1.0 - damping) + damping * dangling;
            for &sp in &seed_positions {
                next[sp] += teleport * inv_seeds;
            }
            residual = p
                .iter()
                .zip(next.iter())
                .map(|(a, b)| (a - b).abs())
                .sum::<f64>();
            std::mem::swap(&mut p, &mut next);
            iterations = iter + 1;
            if residual < tol {
                break;
            }
        }

        // Multi-source BFS hop distances from seed set
        let mut hops: Vec<Option<usize>> = vec![None; n];
        let mut queue: VecDeque<usize> = VecDeque::new();
        for &sp in &seed_positions {
            hops[sp] = Some(0);
            queue.push_back(sp);
        }
        while let Some(u) = queue.pop_front() {
            let d = hops[u].unwrap_or(0);
            if d >= 8 {
                continue;
            }
            for &(v, _) in &adj[u] {
                if hops[v].is_none() {
                    hops[v] = Some(d + 1);
                    queue.push_back(v);
                }
            }
        }

        let seed_pos_set: HashSet<usize> = seed_positions.iter().copied().collect();
        let mut ranked: Vec<(usize, f64)> = (0..n)
            .filter(|pos| !req.exclude_seeds || !seed_pos_set.contains(pos))
            .map(|pos| (pos, p[pos]))
            .collect();
        ranked.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| self.graph[active_nodes[a.0]].id.cmp(&self.graph[active_nodes[b.0]].id))
        });

        let total_ranked = ranked.len();
        let top_k = req.top_k.clamp(1, 200);
        ranked.truncate(top_k);

        let mut rows = Vec::with_capacity(ranked.len());
        let mut evidence = Vec::new();
        let mut seen_ev: HashSet<String> = HashSet::new();
        let mut items_json = Vec::with_capacity(ranked.len());

        for (rank, (pos, score)) in ranked.iter().enumerate() {
            let node = &self.graph[active_nodes[*pos]];
            let is_seed = seed_pos_set.contains(pos);
            let hop_cell = match hops[*pos] {
                Some(h) => AnalysisCell::Int(h as i64),
                None => AnalysisCell::Null,
            };
            let score_rounded = (score * 1_000_000.0).round() / 1_000_000.0;
            rows.push(vec![
                AnalysisCell::Int((rank + 1) as i64),
                AnalysisCell::String(node.name.clone()),
                AnalysisCell::String(node.display_type()),
                AnalysisCell::Float(score_rounded),
                AnalysisCell::Bool(is_seed),
                hop_cell,
                AnalysisCell::String(node.page_path.clone().unwrap_or_default()),
                AnalysisCell::String(node.id.clone()),
            ]);
            items_json.push(json!({
                "rank": rank + 1,
                "nodeId": node.id,
                "name": node.name,
                "type": node.display_type(),
                "score": score_rounded,
                "isSeed": is_seed,
                "hopsFromSeeds": hops[*pos],
                "pagePath": node.page_path,
            }));
            if rank < 15 {
                for ev in node_evidence_refs(node) {
                    if seen_ev.insert(ev.id.clone()) {
                        evidence.push(ev);
                    }
                }
            }
        }

        let seed_names: Vec<String> = seed_positions
            .iter()
            .take(5)
            .map(|&sp| self.graph[active_nodes[sp]].name.clone())
            .collect();
        let top_non_seed = ranked
            .iter()
            .find(|(pos, _)| !seed_pos_set.contains(pos))
            .map(|(pos, score)| format!("{} ({:.4})", self.graph[active_nodes[*pos]].name, score));

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Personalized PageRank seeded from {} node(s) ({}) converged in {} iterations (residual {:.2e}). Top related non-seed node: {}.",
                seed_positions.len(),
                seed_names.join(", "),
                iterations,
                residual,
                top_non_seed.unwrap_or_else(|| "none".into()),
            ),
            metrics: Some(json!({
                "seedCount": seed_positions.len(),
                "activeNodes": n,
                "iterations": iterations,
                "residual": residual,
                "converged": residual < tol,
                "damping": damping,
            })),
            evidence_ids: evidence.iter().take(15).map(|e| e.id.clone()).collect(),
        };

        let table = AnalysisTable {
            columns: vec![
                "rank".into(),
                "name".into(),
                "type".into(),
                "ppr_score".into(),
                "is_seed".into(),
                "hops_from_seeds".into(),
                "page_path".into(),
                "node_id".into(),
            ],
            column_types: vec![
                "i64".into(),
                "string".into(),
                "string".into(),
                "f64".into(),
                "bool".into(),
                "i64".into(),
                "string".into(),
                "string".into(),
            ],
            rows,
            total_rows: total_ranked,
            truncated: total_ranked > top_k,
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "seedNodeIds": seed_positions.iter().map(|&sp| self.graph[active_nodes[sp]].id.clone()).collect::<Vec<_>>(),
                "damping": damping,
                "iterations": iterations,
                "residual": residual,
                "converged": residual < tol,
                "results": items_json,
            }),
            observations: vec![obs],
            evidence,
            caveats: if residual >= tol {
                vec![format!(
                    "Reached maxIterations ({max_iters}) with residual {residual:.2e}; results are closely approximated."
                )]
            } else {
                Vec::new()
            },
            precision: if residual < tol { "exact".into() } else { "approximate".into() },
            approximation_reason: if residual >= tol {
                Some(format!("Stopped at {max_iters} iterations (L1 residual {residual:.2e})"))
            } else {
                None
            },
        })
    }

    fn contradiction_cascade(
        &self,
        req: &GraphContradictionCascadeRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_contradiction_cascade:start")?;
        let sub = req.scope.subgraph_set();
        let max_depth = req.max_depth.clamp(1, 8);
        let top_k = req.top_k.clamp(1, 200);

        let is_contradiction_edge = |et: &str| {
            matches!(
                et.to_ascii_lowercase().as_str(),
                "contradicts"
                    | "refutes"
                    | "conflicts_with"
                    | "supersedes"
                    | "replaces"
                    | "deprecated_by"
                    | "disputes"
            )
        };
        let is_contested_status = |st: &str| {
            matches!(
                st.to_ascii_lowercase().as_str(),
                "contested"
                    | "disputed"
                    | "contradicted"
                    | "superseded"
                    | "deprecated"
                    | "rejected"
            )
        };

        // 1. Identify contested/contradicted/superseded root nodes + triggering evidence
        let mut root_reasons: HashMap<String, Vec<String>> = HashMap::new();
        let mut evidence = Vec::new();
        let mut seen_ev: HashSet<String> = HashSet::new();

        for raw in &req.seed_node_ids {
            if let Some((_, node)) = self.resolve_node(raw) {
                root_reasons
                    .entry(node.id.clone())
                    .or_default()
                    .push("user-specified what-if seed".into());
                for ev in node_evidence_refs(node) {
                    if seen_ev.insert(ev.id.clone()) {
                        evidence.push(ev);
                    }
                }
            }
        }

        if req.seed_node_ids.is_empty() {
            for node in self.graph.node_weights() {
                if !req.scope.node_allowed(node, sub.as_ref()) {
                    continue;
                }
                if let Some(ref vs) = node.validation_status {
                    if is_contested_status(vs) {
                        root_reasons
                            .entry(node.id.clone())
                            .or_default()
                            .push(format!("validationStatus={vs}"));
                    }
                }
                for tag in &node.tags {
                    if is_contested_status(tag) {
                        root_reasons
                            .entry(node.id.clone())
                            .or_default()
                            .push(format!("tag=#{tag}"));
                    }
                }
            }

            for edge in self.graph.edge_weights() {
                if !req.scope.edge_allowed(edge) {
                    continue;
                }
                if is_contradiction_edge(&edge.edge_type) {
                    // In `A supersedes B` or `A contradicts B`, B is directly contested/superseded,
                    // and for `contradicts`/`conflicts_with` both A and B are mutually contested.
                    let et_low = edge.edge_type.to_ascii_lowercase();
                    let src_name = self
                        .node_idx
                        .get(&edge.source)
                        .map(|&i| self.graph[i].name.clone())
                        .unwrap_or_else(|| edge.source.clone());
                    let tgt_name = self
                        .node_idx
                        .get(&edge.target)
                        .map(|&i| self.graph[i].name.clone())
                        .unwrap_or_else(|| edge.target.clone());
                    root_reasons
                        .entry(edge.target.clone())
                        .or_default()
                        .push(format!("{et_low} by '{src_name}'"));
                    if matches!(et_low.as_str(), "contradicts" | "conflicts_with" | "disputes") {
                        root_reasons
                            .entry(edge.source.clone())
                            .or_default()
                            .push(format!("{et_low} with '{tgt_name}'"));
                    }
                    for ev in edge_evidence_refs(edge) {
                        if seen_ev.insert(ev.id.clone()) {
                            evidence.push(ev);
                        }
                    }
                }
            }
        }

        if root_reasons.is_empty() {
            let table = AnalysisTable {
                columns: vec!["status".into(), "detail".into()],
                column_types: vec!["string".into(), "string".into()],
                rows: vec![vec![
                    AnalysisCell::String("clean".into()),
                    AnalysisCell::String(
                        "No contradicted, contested, or superseded nodes/edges found in scope. Pass seedNodeIds to run a what-if invalidation cascade.".into(),
                    ),
                ]],
                total_rows: 1,
                truncated: false,
            };
            return Ok(GraphToolOutput {
                engine_name: self.backend_name().into(),
                table,
                data: json!({ "contestedRoots": [], "impactedNodes": [] }),
                observations: vec![StructuralObservation {
                    id: format!("obs:{}", Uuid::new_v4()),
                    category: "graph_structure".into(),
                    statement: "No contested, contradicted, or superseded sources/claims detected in the active graph scope.".into(),
                    metrics: Some(json!({ "contestedRoots": 0, "impactedNodes": 0 })),
                    evidence_ids: Vec::new(),
                }],
                evidence,
                caveats: Vec::new(),
                precision: "exact".into(),
                approximation_reason: None,
            });
        }

        // 2. Build dependency adjacency: if `A depends_on/cites/derived_from/based_on/links_to B`,
        //    then invalidating `B` cascades to `A` (B -> A).
        //    If `B supports/mentions/related A`, invalidating `B` also cascades to `A` (B -> A).
        let mut cascade_adj: HashMap<&str, Vec<(&str, &str, f64)>> = HashMap::new();
        let mut incoming_support: HashMap<&str, Vec<&str>> = HashMap::new();
        for edge in self.graph.edge_weights() {
            if !req.scope.edge_allowed(edge) || edge.source == edge.target {
                continue;
            }
            if is_contradiction_edge(&edge.edge_type) {
                continue;
            }
            let et = edge.edge_type.to_ascii_lowercase();
            let conf = edge.confidence.clamp(0.2, 1.0);
            if matches!(
                et.as_str(),
                "cites" | "depends_on" | "derived_from" | "based_on" | "uses"
            ) {
                // `source` depends on `target` => `target` cascades into `source`
                cascade_adj
                    .entry(edge.target.as_str())
                    .or_default()
                    .push((edge.source.as_str(), edge.edge_type.as_str(), conf));
                incoming_support
                    .entry(edge.source.as_str())
                    .or_default()
                    .push(edge.target.as_str());
            } else {
                // `supports`, `mentions`, `related`, `links_to`, `part_of`, etc.
                cascade_adj
                    .entry(edge.source.as_str())
                    .or_default()
                    .push((edge.target.as_str(), edge.edge_type.as_str(), conf));
                incoming_support
                    .entry(edge.target.as_str())
                    .or_default()
                    .push(edge.source.as_str());
                if matches!(et.as_str(), "related" | "mentions" | "links_to") {
                    cascade_adj
                        .entry(edge.target.as_str())
                        .or_default()
                        .push((edge.source.as_str(), edge.edge_type.as_str(), conf * 0.85));
                }
            }
        }

        // 3. Propagate from each contested root up to `max_depth`
        struct ImpactAccum {
            min_depth: usize,
            roots: HashSet<String>,
            score_sum: f64,
            sample_path: String,
        }
        let mut impacts: HashMap<String, ImpactAccum> = HashMap::new();
        let mut sorted_roots: Vec<String> = root_reasons.keys().cloned().collect();
        sorted_roots.sort();

        for (r_idx, root_id) in sorted_roots.iter().enumerate() {
            if r_idx % 8 == 0 {
                guard.check("graph_contradiction_cascade:bfs")?;
            }
            let root_name = self
                .node_idx
                .get(root_id)
                .map(|&i| self.graph[i].name.clone())
                .unwrap_or_else(|| root_id.clone());

            let mut visited: HashSet<&str> = HashSet::new();
            let mut queue: VecDeque<(&str, usize, f64, String)> = VecDeque::new();
            visited.insert(root_id.as_str());
            queue.push_back((root_id.as_str(), 0, 1.0, root_name.clone()));

            while let Some((cur, depth, strength, chain)) = queue.pop_front() {
                if depth >= max_depth {
                    continue;
                }
                if let Some(nbrs) = cascade_adj.get(cur) {
                    for &(nxt, et, conf) in nbrs {
                        if !visited.insert(nxt) {
                            continue;
                        }
                        if let Some(&nidx) = self.node_idx.get(nxt) {
                            let node = &self.graph[nidx];
                            if !req.scope.node_allowed(node, sub.as_ref()) {
                                continue;
                            }
                            let next_depth = depth + 1;
                            let next_strength = strength * conf * 0.72;
                            let next_chain = format!("{chain} --[{et}]--> {}", node.name);
                            let entry = impacts.entry(nxt.to_string()).or_insert_with(|| {
                                ImpactAccum {
                                    min_depth: next_depth,
                                    roots: HashSet::new(),
                                    score_sum: 0.0,
                                    sample_path: next_chain.clone(),
                                }
                            });
                            if next_depth < entry.min_depth {
                                entry.min_depth = next_depth;
                                entry.sample_path = next_chain.clone();
                            }
                            if entry.roots.insert(root_id.clone()) {
                                entry.score_sum += next_strength;
                            }
                            queue.push_back((nxt, next_depth, next_strength, next_chain));
                        }
                    }
                }
            }
        }

        // Build ranked table combining contested roots (depth 0) + downstream impacted nodes (depth >= 1)
        struct CascadeRow {
            node_id: String,
            name: String,
            node_type: String,
            role: String,
            depth: usize,
            contested_deps: usize,
            clean_supports: usize,
            fragility: f64,
            impact_score: f64,
            cascade_path: String,
            page_path: String,
        }

        let mut all_rows: Vec<CascadeRow> = Vec::new();
        for root_id in &sorted_roots {
            if let Some(&nidx) = self.node_idx.get(root_id) {
                let node = &self.graph[nidx];
                let reasons = root_reasons
                    .get(root_id)
                    .map(|v| v.join("; "))
                    .unwrap_or_default();
                let clean = incoming_support
                    .get(root_id.as_str())
                    .map(|v| v.iter().filter(|s| !root_reasons.contains_key(**s)).count())
                    .unwrap_or(0);
                all_rows.push(CascadeRow {
                    node_id: node.id.clone(),
                    name: node.name.clone(),
                    node_type: node.display_type(),
                    role: "contested_root".into(),
                    depth: 0,
                    contested_deps: 1,
                    clean_supports: clean,
                    fragility: 1.0,
                    impact_score: 1.0 + impacts.get(root_id).map(|i| i.score_sum).unwrap_or(0.0),
                    cascade_path: reasons,
                    page_path: node.page_path.clone().unwrap_or_default(),
                });
            }
        }
        for (nid, acc) in impacts {
            if root_reasons.contains_key(&nid) {
                continue;
            }
            if let Some(&nidx) = self.node_idx.get(&nid) {
                let node = &self.graph[nidx];
                let clean = incoming_support
                    .get(nid.as_str())
                    .map(|v| v.iter().filter(|s| !root_reasons.contains_key(**s)).count())
                    .unwrap_or(0);
                let contested = acc.roots.len();
                let fragility = contested as f64 / (contested + clean).max(1) as f64;
                let impact_score = acc.score_sum * (0.5 + 0.5 * fragility);
                all_rows.push(CascadeRow {
                    node_id: node.id.clone(),
                    name: node.name.clone(),
                    node_type: node.display_type(),
                    role: "downstream_dependent".into(),
                    depth: acc.min_depth,
                    contested_deps: contested,
                    clean_supports: clean,
                    fragility,
                    impact_score,
                    cascade_path: acc.sample_path,
                    page_path: node.page_path.clone().unwrap_or_default(),
                });
            }
        }

        all_rows.sort_by(|a, b| {
            a.depth
                .cmp(&b.depth)
                .then_with(|| b.impact_score.total_cmp(&a.impact_score))
                .then_with(|| a.node_id.cmp(&b.node_id))
        });

        let total_rows = all_rows.len();
        let downstream_count = all_rows
            .iter()
            .filter(|r| r.role == "downstream_dependent")
            .count();
        all_rows.truncate(top_k);

        let mut table_rows = Vec::with_capacity(all_rows.len());
        let mut items_json = Vec::with_capacity(all_rows.len());
        for r in &all_rows {
            let frag_r = (r.fragility * 1000.0).round() / 1000.0;
            let imp_r = (r.impact_score * 1000.0).round() / 1000.0;
            table_rows.push(vec![
                AnalysisCell::String(r.name.clone()),
                AnalysisCell::String(r.node_type.clone()),
                AnalysisCell::String(r.role.clone()),
                AnalysisCell::Int(r.depth as i64),
                AnalysisCell::Float(imp_r),
                AnalysisCell::Float(frag_r),
                AnalysisCell::Int(r.contested_deps as i64),
                AnalysisCell::Int(r.clean_supports as i64),
                AnalysisCell::String(r.cascade_path.clone()),
                AnalysisCell::String(r.page_path.clone()),
                AnalysisCell::String(r.node_id.clone()),
            ]);
            items_json.push(json!({
                "nodeId": r.node_id,
                "name": r.name,
                "role": r.role,
                "depth": r.depth,
                "impactScore": imp_r,
                "fragility": frag_r,
                "contestedDeps": r.contested_deps,
                "cleanSupports": r.clean_supports,
                "cascadePath": r.cascade_path,
                "pagePath": r.page_path,
            }));
            if let Some(&nidx) = self.node_idx.get(&r.node_id) {
                for ev in node_evidence_refs(&self.graph[nidx]) {
                    if evidence.len() < 30 && seen_ev.insert(ev.id.clone()) {
                        evidence.push(ev);
                    }
                }
            }
        }

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "Contradiction & claim-cascade analysis identified {} contested/superseded root(s) affecting {} downstream dependent node(s) within {} hops.",
                sorted_roots.len(),
                downstream_count,
                max_depth
            ),
            metrics: Some(json!({
                "contestedRoots": sorted_roots.len(),
                "downstreamImpacted": downstream_count,
                "maxDepth": max_depth,
            })),
            evidence_ids: evidence.iter().take(15).map(|e| e.id.clone()).collect(),
        };

        let table = AnalysisTable {
            columns: vec![
                "name".into(),
                "type".into(),
                "cascade_role".into(),
                "cascade_depth".into(),
                "impact_score".into(),
                "fragility".into(),
                "contested_roots".into(),
                "clean_supports".into(),
                "cascade_path".into(),
                "page_path".into(),
                "node_id".into(),
            ],
            column_types: vec![
                "string".into(),
                "string".into(),
                "string".into(),
                "i64".into(),
                "f64".into(),
                "f64".into(),
                "i64".into(),
                "i64".into(),
                "string".into(),
                "string".into(),
                "string".into(),
            ],
            rows: table_rows,
            total_rows,
            truncated: total_rows > top_k,
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "contestedRootCount": sorted_roots.len(),
                "downstreamImpactedCount": downstream_count,
                "maxDepth": max_depth,
                "cascade": items_json,
            }),
            observations: vec![obs],
            evidence,
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn k_core(
        &self,
        req: &GraphKCoreRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_k_core:start")?;
        let sub = req.scope.subgraph_set();
        let top_k = req.top_k.clamp(1, 200);

        let mut active_nodes: Vec<NodeIndex> = Vec::new();
        let mut idx_map: HashMap<NodeIndex, usize> = HashMap::new();
        for nidx in self.graph.node_indices() {
            if req.scope.node_allowed(&self.graph[nidx], sub.as_ref()) {
                let pos = active_nodes.len();
                active_nodes.push(nidx);
                idx_map.insert(nidx, pos);
            }
        }
        let n = active_nodes.len();
        let est_mem = n
            .saturating_mul(64)
            .saturating_add(self.graph.edge_count().saturating_mul(24));
        guard.check_memory(est_mem, "graph_k_core")?;

        if n == 0 {
            return Ok(GraphToolOutput {
                engine_name: self.backend_name().into(),
                table: AnalysisTable::empty(),
                data: json!({ "maxCore": 0, "shells": [] }),
                observations: vec![StructuralObservation {
                    id: format!("obs:{}", Uuid::new_v4()),
                    category: "graph_structure".into(),
                    statement: "No active nodes in scope for k-core decomposition.".into(),
                    metrics: Some(json!({ "maxCore": 0, "nodes": 0 })),
                    evidence_ids: Vec::new(),
                }],
                evidence: Vec::new(),
                caveats: Vec::new(),
                precision: "exact".into(),
                approximation_reason: None,
            });
        }

        // Build simple undirected adjacency list (deduplicated)
        let mut adj_sets: Vec<HashSet<usize>> = vec![HashSet::new(); n];
        for edge in self.graph.edge_references() {
            if !req.scope.edge_allowed(edge.weight()) {
                continue;
            }
            if let (Some(&u), Some(&v)) = (idx_map.get(&edge.source()), idx_map.get(&edge.target()))
            {
                if u != v {
                    adj_sets[u].insert(v);
                    adj_sets[v].insert(u);
                }
            }
        }
        let adj: Vec<Vec<usize>> = adj_sets
            .into_iter()
            .map(|s| s.into_iter().collect())
            .collect();

        // Exact O(V + E) Batagelj–Zaveršnik bucket-queue k-core peeling
        let mut deg: Vec<usize> = adj.iter().map(Vec::len).collect();
        let max_deg = deg.iter().copied().max().unwrap_or(0);
        let mut bin = vec![0usize; max_deg + 1];
        for &d in &deg {
            bin[d] += 1;
        }
        let mut start = 0usize;
        for b in &mut bin {
            let num = *b;
            *b = start;
            start += num;
        }
        let mut pos = vec![0usize; n];
        let mut vert = vec![0usize; n];
        for v in 0..n {
            pos[v] = bin[deg[v]];
            vert[pos[v]] = v;
            bin[deg[v]] += 1;
        }
        for d in (1..=max_deg).rev() {
            bin[d] = bin[d - 1];
        }
        if !bin.is_empty() {
            bin[0] = 0;
        }

        for i in 0..n {
            if i % 256 == 0 {
                guard.check("graph_k_core:peel")?;
            }
            let v = vert[i];
            let dv = deg[v];
            for &u in &adj[v] {
                if deg[u] > dv {
                    let du = deg[u];
                    let pu = pos[u];
                    let pw = bin[du];
                    let w = vert[pw];
                    if u != w {
                        pos[u] = pw;
                        vert[pu] = w;
                        pos[w] = pu;
                        vert[pw] = u;
                    }
                    bin[du] += 1;
                    deg[u] -= 1;
                }
            }
        }

        // `deg[v]` is now the exact core number of vertex `v`
        let max_core = deg.iter().copied().max().unwrap_or(0);
        let mut shell_counts: BTreeMap<usize, (usize, usize)> = BTreeMap::new(); // k -> (count, total_degree)
        for v in 0..n {
            let e = shell_counts.entry(deg[v]).or_insert((0, 0));
            e.0 += 1;
            e.1 += adj[v].len();
        }
        let shells_json: Vec<Value> = shell_counts
            .iter()
            .map(|(&k, &(cnt, sum_d))| {
                json!({
                    "core": k,
                    "nodeCount": cnt,
                    "sharePct": ((cnt as f64 / n as f64) * 1000.0).round() / 10.0,
                    "avgDegree": ((sum_d as f64 / cnt.max(1) as f64) * 100.0).round() / 100.0,
                })
            })
            .collect();

        let min_core_filter = req.min_core.unwrap_or(0);
        let mut ranked: Vec<(usize, usize, usize)> = (0..n)
            .filter(|&v| deg[v] >= min_core_filter)
            .map(|v| (v, deg[v], adj[v].len()))
            .collect();
        ranked.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| self.graph[active_nodes[a.0]].id.cmp(&self.graph[active_nodes[b.0]].id))
        });

        let total_matching = ranked.len();
        ranked.truncate(top_k);

        let mut rows = Vec::with_capacity(ranked.len());
        let mut evidence = Vec::new();
        let mut seen_ev: HashSet<String> = HashSet::new();
        for (idx, &(v, core_k, orig_deg)) in ranked.iter().enumerate() {
            let node = &self.graph[active_nodes[v]];
            let tier = if core_k == max_core && max_core > 0 {
                "innermost_core"
            } else if core_k >= (max_core / 2).max(2) {
                "mid_core"
            } else {
                "periphery"
            };
            rows.push(vec![
                AnalysisCell::String(node.name.clone()),
                AnalysisCell::String(node.display_type()),
                AnalysisCell::Int(core_k as i64),
                AnalysisCell::Int(orig_deg as i64),
                AnalysisCell::String(tier.into()),
                AnalysisCell::String(node.page_path.clone().unwrap_or_default()),
                AnalysisCell::String(node.id.clone()),
            ]);
            if idx < 15 {
                for ev in node_evidence_refs(node) {
                    if seen_ev.insert(ev.id.clone()) {
                        evidence.push(ev);
                    }
                }
            }
        }

        let innermost_count = shell_counts.get(&max_core).map(|(c, _)| *c).unwrap_or(0);
        let periphery_count = shell_counts
            .iter()
            .filter(|&(&k, _)| k <= 1)
            .map(|(_, (c, _))| *c)
            .sum::<usize>();

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "k-Core decomposition across {n} nodes found maximum core (degeneracy) k={max_core} ({innermost_count} innermost-core backbone nodes) and {periphery_count} periphery nodes (k <= 1)."
            ),
            metrics: Some(json!({
                "nodes": n,
                "maxCore": max_core,
                "innermostCoreCount": innermost_count,
                "peripheryCount": periphery_count,
                "shellCount": shell_counts.len(),
            })),
            evidence_ids: evidence.iter().take(15).map(|e| e.id.clone()).collect(),
        };

        let table = AnalysisTable {
            columns: vec![
                "name".into(),
                "type".into(),
                "core_number".into(),
                "degree".into(),
                "shell_tier".into(),
                "page_path".into(),
                "node_id".into(),
            ],
            column_types: vec![
                "string".into(),
                "string".into(),
                "i64".into(),
                "i64".into(),
                "string".into(),
                "string".into(),
                "string".into(),
            ],
            rows,
            total_rows: total_matching,
            truncated: total_matching > top_k,
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "maxCore": max_core,
                "innermostCoreCount": innermost_count,
                "peripheryCount": periphery_count,
                "shells": shells_json,
            }),
            observations: vec![obs],
            evidence,
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }
}

fn bucket_iso_timestamp(ts: &str, bucket: &str) -> Option<String> {
    let clean = ts.trim();
    if clean.len() < 10 {
        return None;
    }
    let y: i32 = clean.get(0..4)?.parse().ok()?;
    let m: u32 = clean.get(5..7)?.parse().ok()?;
    let d: u32 = clean.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(match bucket {
        "year" => format!("{y:04}"),
        "quarter" => format!("{y:04}-Q{}", (m - 1) / 3 + 1),
        "week" => {
            let approx_week = ((m - 1) * 30 + d).saturating_sub(1) / 7 + 1;
            format!("{y:04}-W{:02}", approx_week.min(53))
        }
        "day" => format!("{y:04}-{m:02}-{d:02}"),
        _ => format!("{y:04}-{m:02}"),
    })
}

pub(crate) fn compute_pagerank_guarded(
    out_adj: &[Vec<usize>],
    damping: f64,
    iters: usize,
    guard: &GraphExecutionGuard,
) -> CoreResult<Vec<f64>> {
    let n = out_adj.len();
    if n == 0 {
        return Ok(Vec::new());
    }
    let inv_n = 1.0 / n as f64;
    let mut pr = vec![inv_n; n];
    let mut next = vec![0.0; n];
    for _ in 0..iters {
        guard.check("graph_centrality:pagerank")?;
        let mut dangling = 0.0;
        for i in 0..n {
            if out_adj[i].is_empty() {
                dangling += pr[i];
            }
        }
        let base = (1.0 - damping) * inv_n + damping * dangling * inv_n;
        next.fill(base);
        for i in 0..n {
            let deg = out_adj[i].len();
            if deg > 0 {
                let share = damping * pr[i] / deg as f64;
                for &v in &out_adj[i] {
                    next[v] += share;
                }
            }
        }
        std::mem::swap(&mut pr, &mut next);
    }
    Ok(pr)
}

pub(crate) fn compute_brandes_betweenness_guarded(
    adj: &[Vec<usize>],
    max_pivots: usize,
    guard: &GraphExecutionGuard,
) -> CoreResult<Vec<f64>> {
    let n = adj.len();
    if n < 3 {
        return Ok(vec![0.0; n]);
    }
    let mut cb = vec![0.0; n];
    let step = if n > max_pivots {
        (n / max_pivots).max(1)
    } else {
        1
    };
    let mut pivots = 0usize;

    let mut stack: Vec<usize> = Vec::with_capacity(n);
    let mut pred: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut sigma = vec![0.0_f64; n];
    let mut dist = vec![-1i32; n];
    let mut delta = vec![0.0_f64; n];
    let mut queue: VecDeque<usize> = VecDeque::with_capacity(n);

    for s in (0..n).step_by(step) {
        guard.check("graph_centrality:betweenness")?;
        pivots += 1;
        stack.clear();
        for p in &mut pred {
            p.clear();
        }
        sigma.fill(0.0);
        dist.fill(-1);
        sigma[s] = 1.0;
        dist[s] = 0;
        queue.clear();
        queue.push_back(s);

        while let Some(v) = queue.pop_front() {
            stack.push(v);
            let dv = dist[v];
            for &w in &adj[v] {
                if dist[w] < 0 {
                    queue.push_back(w);
                    dist[w] = dv + 1;
                }
                if dist[w] == dv + 1 {
                    sigma[w] += sigma[v];
                    pred[w].push(v);
                }
            }
        }

        delta.fill(0.0);
        while let Some(w) = stack.pop() {
            let coeff = (1.0 + delta[w]) / sigma[w].max(1e-12);
            for &v in &pred[w] {
                delta[v] += sigma[v] * coeff;
            }
            if w != s {
                cb[w] += delta[w];
            }
        }
    }

    let scale = (n as f64 / pivots.max(1) as f64) / ((n - 1) * (n - 2)) as f64;
    for v in &mut cb {
        *v *= scale;
    }
    Ok(cb)
}
