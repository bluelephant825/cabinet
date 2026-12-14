#![cfg(feature = "ladybug")]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use chrono::Utc;
use lbug::{Connection, Database, QueryResult, SystemConfig, Value as LbugValue};
use serde_json::json;
use tempfile::TempDir;
use uuid::Uuid;

use cabinet_core::error::{CoreError, CoreResult};

use crate::artifact::{AnalysisCell, AnalysisTable, EvidenceRef, StructuralObservation};
use crate::graph::petgraph_engine::{
    PetgraphEngine, compute_brandes_betweenness_guarded, compute_pagerank_guarded,
};
use crate::graph::{
    GRAPH_INDEX_SCHEMA_VERSION, GraphCentralityRequest, GraphCommunitiesRequest,
    GraphCompareRequest, GraphContradictionCascadeRequest, GraphDelta, GraphEngine,
    GraphExecutionGuard, GraphIndexMeta, GraphKCoreRequest, GraphLinkCandidatesRequest, GraphNode,
    GraphOrphansRequest, GraphPatternsRequest, GraphPersonalizedPageRankRequest, GraphScopeFilter,
    GraphShortestPathRequest, GraphSyncReport, GraphTemporalRequest, GraphToolOutput,
    GraphTraverseRequest, WikiGraph, edge_evidence_refs, node_evidence_refs, resolve_node_id,
};

fn collect_rows(res: QueryResult<'_>) -> CoreResult<Vec<Vec<LbugValue>>> {
    let mut out = Vec::new();
    for item in res {
        let row = item.map_err(|e| CoreError::Internal(format!("LadybugDB row decode: {e}")))?;
        out.push(row);
    }
    Ok(out)
}

fn map_lbug_err(ctx: &str, err: lbug::Error) -> CoreError {
    CoreError::Internal(format!("LadybugDB {ctx}: {err}"))
}

fn csv_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        if ch == '"' {
            out.push('"');
            out.push('"');
        } else if ch == '\r' || ch == '\n' {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out.push('"');
    out
}

fn val_str(v: &LbugValue) -> String {
    match v {
        LbugValue::String(s) => s.clone(),
        LbugValue::Null(_) => String::new(),
        other => other.to_string(),
    }
}

fn val_i64(v: &LbugValue) -> i64 {
    match v {
        LbugValue::Int64(n) => *n,
        LbugValue::Int32(n) => *n as i64,
        LbugValue::UInt64(n) => *n as i64,
        _ => 0,
    }
}

fn val_f64(v: &LbugValue) -> f64 {
    match v {
        LbugValue::Double(f) => *f,
        LbugValue::Float(f) => *f as f64,
        LbugValue::Int64(n) => *n as f64,
        _ => 0.0,
    }
}

/// Optional embedded LadybugDB (`lbug`) backend implementing `GraphEngine`.
/// Stores a rebuildable derived analytical database under `<index_dir>/graph.lbdb`
/// alongside versioned metadata (`graph.lbdb.meta.json`) and a canonical diff snapshot.
pub struct LadybugEngine {
    index_dir: PathBuf,
    db_path: PathBuf,
    db: Option<Database>,
    meta: Option<GraphIndexMeta>,
    canonical_cache: Option<WikiGraph>,
}

impl LadybugEngine {
    pub fn open(index_dir: impl AsRef<Path>) -> CoreResult<Self> {
        let dir = index_dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir)?;
        let db_path = dir.join("graph.lbdb");
        let mut engine = Self {
            index_dir: dir,
            db_path,
            db: None,
            meta: None,
            canonical_cache: None,
        };
        engine.try_load_existing();
        Ok(engine)
    }

    fn meta_path(&self) -> PathBuf {
        self.index_dir.join("graph.lbdb.meta.json")
    }

    fn prev_snapshot_path(&self) -> PathBuf {
        self.index_dir.join("graph.lbdb.prev.json")
    }

    fn try_load_existing(&mut self) {
        let meta_path = self.meta_path();
        if !meta_path.is_file() || !self.db_path.exists() {
            return;
        }
        let Ok(raw_meta) = fs::read_to_string(&meta_path) else {
            return;
        };
        let Ok(meta) = serde_json::from_str::<GraphIndexMeta>(&raw_meta) else {
            return;
        };
        if meta.index_schema_version != GRAPH_INDEX_SCHEMA_VERSION {
            return;
        }
        let Ok(db) = Database::new(&self.db_path, SystemConfig::default()) else {
            return;
        };
        if let Ok(prev_raw) = fs::read_to_string(self.prev_snapshot_path()) {
            if let Ok(prev_graph) = serde_json::from_str::<WikiGraph>(&prev_raw) {
                self.canonical_cache = Some(prev_graph);
            }
        }
        self.db = Some(db);
        self.meta = Some(meta);
    }

    fn save_meta_and_snapshot(&self) -> CoreResult<()> {
        if let Some(ref meta) = self.meta {
            let tmp = self.index_dir.join(format!(".lbug-meta-{}.tmp", Uuid::new_v4()));
            fs::write(&tmp, serde_json::to_vec_pretty(meta).unwrap_or_default())?;
            fs::rename(&tmp, self.meta_path())?;
        }
        if let Some(ref graph) = self.canonical_cache {
            let tmp = self.index_dir.join(format!(".lbug-prev-{}.tmp", Uuid::new_v4()));
            fs::write(&tmp, serde_json::to_vec(graph).unwrap_or_default())?;
            fs::rename(&tmp, self.prev_snapshot_path())?;
        }
        Ok(())
    }

    fn create_schema(conn: &Connection<'_>) -> CoreResult<()> {
        conn.query(
            "CREATE NODE TABLE WikiNode(\
                id STRING, \
                node_type STRING, \
                display_type STRING, \
                name STRING, \
                summary STRING, \
                page_path STRING, \
                page_kind STRING, \
                community INT64, \
                degree INT64, \
                provenance STRING, \
                confidence DOUBLE, \
                validation_status STRING, \
                extractor STRING, \
                timestamp STRING, \
                PRIMARY KEY(id)\
            );",
        )
        .map_err(|e| map_lbug_err("create WikiNode table", e))?;

        conn.query(
            "CREATE REL TABLE RELATES(\
                FROM WikiNode TO WikiNode, \
                edge_key STRING, \
                edge_type STRING, \
                provenance STRING, \
                extractor STRING, \
                confidence DOUBLE, \
                validation_status STRING, \
                description STRING, \
                timestamp STRING\
            );",
        )
        .map_err(|e| map_lbug_err("create RELATES table", e))?;

        Ok(())
    }

    /// Atomic full rebuild via LadybugDB bulk `COPY FROM` CSV loader.
    fn full_rebuild(&mut self, canonical: &WikiGraph) -> CoreResult<()> {
        // Drop current database handle before replacing files on disk.
        self.db = None;
        if self.db_path.is_dir() {
            let _ = fs::remove_dir_all(&self.db_path);
        } else if self.db_path.is_file() {
            let _ = fs::remove_file(&self.db_path);
        }
        let wal = self.db_path.with_extension("lbdb.wal");
        if wal.exists() {
            let _ = fs::remove_file(&wal);
        }

        let db = Database::new(&self.db_path, SystemConfig::default())
            .map_err(|e| map_lbug_err("open fresh database", e))?;
        let conn = Connection::new(&db).map_err(|e| map_lbug_err("connect", e))?;
        Self::create_schema(&conn)?;

        let tmp_dir = TempDir::new()?;
        let nodes_csv = tmp_dir.path().join("nodes.csv");
        let edges_csv = tmp_dir.path().join("edges.csv");

        let valid_ids: HashSet<&str> = canonical.nodes.iter().map(|n| n.id.as_str()).collect();
        {
            let mut w = BufWriter::new(fs::File::create(&nodes_csv)?);
            writeln!(
                w,
                "id,node_type,display_type,name,summary,page_path,page_kind,community,degree,provenance,confidence,validation_status,extractor,timestamp"
            )?;
            for node in &canonical.nodes {
                writeln!(
                    w,
                    "{},{},{},{},{},{},{},{},{},{},{},{},{},{}",
                    csv_escape(&node.id),
                    csv_escape(&node.node_type),
                    csv_escape(&node.display_type()),
                    csv_escape(&node.name),
                    csv_escape(&node.summary),
                    csv_escape(node.page_path.as_deref().unwrap_or("")),
                    csv_escape(node.page_kind.as_deref().unwrap_or("")),
                    node.community.unwrap_or(-1),
                    node.degree.unwrap_or(0) as i64,
                    csv_escape(node.provenance.as_deref().unwrap_or("explicit")),
                    node.confidence.unwrap_or(1.0),
                    csv_escape(node.validation_status.as_deref().unwrap_or("unspecified")),
                    csv_escape(node.extractor.as_deref().unwrap_or("")),
                    csv_escape(node.effective_timestamp().unwrap_or("")),
                )?;
            }
            w.flush()?;
        }
        {
            let mut w = BufWriter::new(fs::File::create(&edges_csv)?);
            writeln!(
                w,
                "from,to,edge_key,edge_type,provenance,extractor,confidence,validation_status,description,timestamp"
            )?;
            for edge in &canonical.edges {
                if !valid_ids.contains(edge.source.as_str())
                    || !valid_ids.contains(edge.target.as_str())
                {
                    continue;
                }
                writeln!(
                    w,
                    "{},{},{},{},{},{},{},{},{},{}",
                    csv_escape(&edge.source),
                    csv_escape(&edge.target),
                    csv_escape(&edge.key()),
                    csv_escape(&edge.edge_type),
                    csv_escape(&edge.provenance),
                    csv_escape(&edge.extractor),
                    edge.confidence,
                    csv_escape(edge.validation_status.as_deref().unwrap_or("unspecified")),
                    csv_escape(edge.description.as_deref().unwrap_or("")),
                    csv_escape(
                        edge.extracted_at
                            .as_deref()
                            .or(edge.source_date.as_deref())
                            .unwrap_or("")
                    ),
                )?;
            }
            w.flush()?;
        }

        let nodes_path_str = nodes_csv.to_string_lossy().replace('\'', "''");
        let edges_path_str = edges_csv.to_string_lossy().replace('\'', "''");
        if !canonical.nodes.is_empty() {
            conn.query(&format!(
                "COPY WikiNode FROM '{nodes_path_str}' (HEADER=true);"
            ))
            .map_err(|e| map_lbug_err("bulk COPY WikiNode", e))?;
        }
        if !canonical.edges.is_empty() {
            conn.query(&format!(
                "COPY RELATES FROM '{edges_path_str}' (HEADER=true);"
            ))
            .map_err(|e| map_lbug_err("bulk COPY RELATES", e))?;
        }

        drop(conn);
        self.db = Some(db);
        Ok(())
    }

    /// Apply an incremental delta inside a single LadybugDB transaction.
    fn apply_incremental_delta(&mut self, delta: &GraphDelta) -> CoreResult<()> {
        let db = self
            .db
            .as_ref()
            .ok_or_else(|| CoreError::Internal("LadybugDB not initialized".into()))?;
        let conn = Connection::new(db).map_err(|e| map_lbug_err("connect", e))?;

        conn.query("BEGIN TRANSACTION;")
            .map_err(|e| map_lbug_err("begin tx", e))?;

        let result: CoreResult<()> = (|| {
            if !delta.removed_edge_keys.is_empty() {
                let mut stmt = conn
                    .prepare(
                        "MATCH (a:WikiNode {id: $src})-[r:RELATES]->(b:WikiNode {id: $dst}) \
                         WHERE r.edge_type = $etype DELETE r;",
                    )
                    .map_err(|e| map_lbug_err("prepare delete edge", e))?;
                for (src, dst, etype) in &delta.removed_edge_keys {
                    conn.execute(
                        &mut stmt,
                        vec![
                            ("src", LbugValue::String(src.clone())),
                            ("dst", LbugValue::String(dst.clone())),
                            ("etype", LbugValue::String(etype.clone())),
                        ],
                    )
                    .map_err(|e| map_lbug_err("delete edge", e))?;
                }
            }

            if !delta.removed_node_ids.is_empty() {
                let mut stmt = conn
                    .prepare("MATCH (n:WikiNode {id: $id}) DETACH DELETE n;")
                    .map_err(|e| map_lbug_err("prepare delete node", e))?;
                for id in &delta.removed_node_ids {
                    conn.execute(&mut stmt, vec![("id", LbugValue::String(id.clone()))])
                        .map_err(|e| map_lbug_err("delete node", e))?;
                }
            }

            if !delta.added_nodes.is_empty() {
                let mut stmt = conn
                    .prepare(
                        "CREATE (:WikiNode {\
                            id: $id, node_type: $nt, display_type: $dt, name: $name, \
                            summary: $sum, page_path: $pp, page_kind: $pk, community: $comm, \
                            degree: $deg, provenance: $prov, confidence: $conf, \
                            validation_status: $vs, extractor: $ext, timestamp: $ts\
                        });",
                    )
                    .map_err(|e| map_lbug_err("prepare insert node", e))?;
                for node in &delta.added_nodes {
                    conn.execute(
                        &mut stmt,
                        vec![
                            ("id", LbugValue::String(node.id.clone())),
                            ("nt", LbugValue::String(node.node_type.clone())),
                            ("dt", LbugValue::String(node.display_type())),
                            ("name", LbugValue::String(node.name.clone())),
                            ("sum", LbugValue::String(node.summary.clone())),
                            ("pp", LbugValue::String(node.page_path.clone().unwrap_or_default())),
                            ("pk", LbugValue::String(node.page_kind.clone().unwrap_or_default())),
                            ("comm", LbugValue::Int64(node.community.unwrap_or(-1))),
                            ("deg", LbugValue::Int64(node.degree.unwrap_or(0) as i64)),
                            ("prov", LbugValue::String(node.provenance.clone().unwrap_or_else(|| "explicit".into()))),
                            ("conf", LbugValue::Double(node.confidence.unwrap_or(1.0))),
                            ("vs", LbugValue::String(node.validation_status.clone().unwrap_or_else(|| "unspecified".into()))),
                            ("ext", LbugValue::String(node.extractor.clone().unwrap_or_default())),
                            ("ts", LbugValue::String(node.effective_timestamp().unwrap_or("").into())),
                        ],
                    )
                    .map_err(|e| map_lbug_err("insert node", e))?;
                }
            }

            if !delta.updated_nodes.is_empty() {
                let mut stmt = conn
                    .prepare(
                        "MATCH (n:WikiNode {id: $id}) SET \
                            n.name = $name, n.summary = $sum, n.display_type = $dt, \
                            n.community = $comm, n.degree = $deg, n.confidence = $conf, \
                            n.validation_status = $vs, n.timestamp = $ts;",
                    )
                    .map_err(|e| map_lbug_err("prepare update node", e))?;
                for node in &delta.updated_nodes {
                    conn.execute(
                        &mut stmt,
                        vec![
                            ("id", LbugValue::String(node.id.clone())),
                            ("name", LbugValue::String(node.name.clone())),
                            ("sum", LbugValue::String(node.summary.clone())),
                            ("dt", LbugValue::String(node.display_type())),
                            ("comm", LbugValue::Int64(node.community.unwrap_or(-1))),
                            ("deg", LbugValue::Int64(node.degree.unwrap_or(0) as i64)),
                            ("conf", LbugValue::Double(node.confidence.unwrap_or(1.0))),
                            ("vs", LbugValue::String(node.validation_status.clone().unwrap_or_else(|| "unspecified".into()))),
                            ("ts", LbugValue::String(node.effective_timestamp().unwrap_or("").into())),
                        ],
                    )
                    .map_err(|e| map_lbug_err("update node", e))?;
                }
            }

            if !delta.added_edges.is_empty() {
                let mut stmt = conn
                    .prepare(
                        "MATCH (a:WikiNode {id: $src}), (b:WikiNode {id: $dst}) \
                         CREATE (a)-[:RELATES {\
                            edge_key: $ek, edge_type: $et, provenance: $prov, \
                            extractor: $ext, confidence: $conf, validation_status: $vs, \
                            description: $descr, timestamp: $ts\
                         }]->(b);",
                    )
                    .map_err(|e| map_lbug_err("prepare insert edge", e))?;
                for edge in &delta.added_edges {
                    conn.execute(
                        &mut stmt,
                        vec![
                            ("src", LbugValue::String(edge.source.clone())),
                            ("dst", LbugValue::String(edge.target.clone())),
                            ("ek", LbugValue::String(edge.key())),
                            ("et", LbugValue::String(edge.edge_type.clone())),
                            ("prov", LbugValue::String(edge.provenance.clone())),
                            ("ext", LbugValue::String(edge.extractor.clone())),
                            ("conf", LbugValue::Double(edge.confidence)),
                            ("vs", LbugValue::String(edge.validation_status.clone().unwrap_or_else(|| "unspecified".into()))),
                            ("descr", LbugValue::String(edge.description.clone().unwrap_or_default())),
                            ("ts", LbugValue::String(edge.extracted_at.clone().or_else(|| edge.source_date.clone()).unwrap_or_default())),
                        ],
                    )
                    .map_err(|e| map_lbug_err("insert edge", e))?;
                }
            }

            if !delta.updated_edges.is_empty() {
                let mut stmt = conn
                    .prepare(
                        "MATCH (a:WikiNode {id: $src})-[r:RELATES]->(b:WikiNode {id: $dst}) \
                         WHERE r.edge_type = $et SET \
                            r.confidence = $conf, r.provenance = $prov, \
                            r.validation_status = $vs, r.description = $descr;",
                    )
                    .map_err(|e| map_lbug_err("prepare update edge", e))?;
                for edge in &delta.updated_edges {
                    conn.execute(
                        &mut stmt,
                        vec![
                            ("src", LbugValue::String(edge.source.clone())),
                            ("dst", LbugValue::String(edge.target.clone())),
                            ("et", LbugValue::String(edge.edge_type.clone())),
                            ("conf", LbugValue::Double(edge.confidence)),
                            ("prov", LbugValue::String(edge.provenance.clone())),
                            ("vs", LbugValue::String(edge.validation_status.clone().unwrap_or_else(|| "unspecified".into()))),
                            ("descr", LbugValue::String(edge.description.clone().unwrap_or_default())),
                        ],
                    )
                    .map_err(|e| map_lbug_err("update edge", e))?;
                }
            }
            Ok(())
        })();

        match result {
            Ok(()) => {
                conn.query("COMMIT;")
                    .map_err(|e| map_lbug_err("commit tx", e))?;
                Ok(())
            }
            Err(err) => {
                let _ = conn.query("ROLLBACK;");
                Err(err)
            }
        }
    }

    fn conn(&self) -> CoreResult<Connection<'_>> {
        let db = self.db.as_ref().ok_or_else(|| {
            CoreError::InvalidPath("LadybugDB graph index has not been synced yet".into())
        })?;
        Connection::new(db).map_err(|e| map_lbug_err("connect", e))
    }

    fn resolve_node_in_cache(&self, raw: &str) -> Option<&GraphNode> {
        let g = self.canonical_cache.as_ref()?;
        resolve_node_id(&g.nodes, raw)
    }

    fn lookup_edge_evidence(&self, key: &str) -> Vec<EvidenceRef> {
        let Some(ref g) = self.canonical_cache else {
            return Vec::new();
        };
        g.edges
            .iter()
            .find(|e| e.key() == key)
            .map(edge_evidence_refs)
            .unwrap_or_default()
    }
}

impl GraphEngine for LadybugEngine {
    fn backend_name(&self) -> &'static str {
        "ladybug"
    }

    fn meta(&self) -> Option<GraphIndexMeta> {
        self.meta.clone()
    }

    fn sync(&mut self, canonical: &WikiGraph, overrides_hash: &str) -> CoreResult<GraphSyncReport> {
        let start = Instant::now();

        if let Some(ref existing_meta) = self.meta {
            if self.db.is_some()
                && existing_meta.index_schema_version == GRAPH_INDEX_SCHEMA_VERSION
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

        // Choose incremental Cypher mutation when existing DB is compatible and delta is small;
        // otherwise perform an atomic bulk COPY rebuild (recommended by lbug for large writes).
        let (mode, added_n, updated_n, removed_n, added_e, updated_e, removed_e) =
            if self.db.is_some() {
                if let Some(ref prev) = self.canonical_cache {
                    let delta = GraphDelta::compute(prev, canonical);
                    let total_size = (prev.nodes.len() + prev.edges.len()).max(1);
                    let change_ratio = delta.total_changes() as f64 / total_size as f64;
                    if change_ratio <= 0.15 && delta.total_changes() <= 2_500 {
                        let counts = (
                            delta.added_nodes.len(),
                            delta.updated_nodes.len(),
                            delta.removed_node_ids.len(),
                            delta.added_edges.len(),
                            delta.updated_edges.len(),
                            delta.removed_edge_keys.len(),
                        );
                        self.apply_incremental_delta(&delta)?;
                        ("incremental", counts.0, counts.1, counts.2, counts.3, counts.4, counts.5)
                    } else {
                        self.full_rebuild(canonical)?;
                        ("full", canonical.nodes.len(), 0, 0, canonical.edges.len(), 0, 0)
                    }
                } else {
                    self.full_rebuild(canonical)?;
                    ("full", canonical.nodes.len(), 0, 0, canonical.edges.len(), 0, 0)
                }
            } else {
                self.full_rebuild(canonical)?;
                ("full", canonical.nodes.len(), 0, 0, canonical.edges.len(), 0, 0)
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
            node_count: canonical.nodes.len(),
            edge_count: canonical.edges.len(),
            synced_at: Utc::now().to_rfc3339(),
        };

        self.canonical_cache = Some(canonical.clone());
        self.meta = Some(meta.clone());
        self.save_meta_and_snapshot()?;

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
        _scope: &GraphScopeFilter,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_schema")?;
        let conn = self.conn()?;
        let mut by_node_type: BTreeMap<String, usize> = BTreeMap::new();
        let mut total_nodes = 0usize;
        let res = conn
            .query("MATCH (n:WikiNode) RETURN n.display_type, count(n);")
            .map_err(|e| map_lbug_err("schema nodes query", e))?;
        for row in collect_rows(res)? {
            let dt = val_str(&row[0]);
            let cnt = val_i64(&row[1]).max(0) as usize;
            total_nodes += cnt;
            by_node_type.insert(dt, cnt);
        }

        let mut by_edge_type: BTreeMap<String, usize> = BTreeMap::new();
        let mut explicit_edges = 0usize;
        let mut inferred_edges = 0usize;
        let res = conn
            .query("MATCH ()-[r:RELATES]->() RETURN r.edge_type, r.provenance, count(r);")
            .map_err(|e| map_lbug_err("schema edges query", e))?;
        for row in collect_rows(res)? {
            let et = val_str(&row[0]);
            let prov = val_str(&row[1]);
            let cnt = val_i64(&row[2]).max(0) as usize;
            *by_edge_type.entry(et).or_insert(0) += cnt;
            if prov == "explicit" {
                explicit_edges += cnt;
            } else {
                inferred_edges += cnt;
            }
        }

        let mut comm_count = 0usize;
        let res = conn
            .query("MATCH (n:WikiNode) WHERE n.community >= 0 RETURN count(DISTINCT n.community);")
            .map_err(|e| map_lbug_err("schema communities query", e))?;
        for row in collect_rows(res)? {
            comm_count = val_i64(&row[0]).max(0) as usize;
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

        let total_edges = explicit_edges + inferred_edges;
        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "LadybugDB graph has {} nodes, {} edges ({} explicit, {} inferred) across {} communities.",
                total_nodes, total_edges, explicit_edges, inferred_edges, comm_count
            ),
            metrics: Some(json!({
                "nodes": total_nodes,
                "edges": total_edges,
                "explicitEdges": explicit_edges,
                "inferredEdges": inferred_edges,
                "communities": comm_count,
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
                "communities": comm_count,
                "byNodeType": by_node_type,
                "byEdgeType": by_edge_type,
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
        let root_id = self
            .resolve_node_in_cache(&req.node)
            .map(|n| n.id.clone())
            .unwrap_or_else(|| req.node.clone());
        let hops = req.hops.clamp(1, 4);
        let max_nodes = req.max_nodes.clamp(1, 500);
        let conn = self.conn()?;

        // Verify root exists
        let mut check = conn
            .prepare("MATCH (n:WikiNode {id: $id}) RETURN n.id, n.name;")
            .map_err(|e| map_lbug_err("prepare root check", e))?;
        let mut root_name = root_id.clone();
        let mut found = false;
        for row in collect_rows(
            conn.execute(&mut check, vec![("id", LbugValue::String(root_id.clone()))])
                .map_err(|e| map_lbug_err("root check", e))?,
        )? {
            found = true;
            root_name = val_str(&row[1]);
        }
        if !found {
            return Err(CoreError::NotFound(format!(
                "Graph node '{}' not found",
                req.node
            )));
        }

        // Hop-by-hop Cypher frontier traversal with parameterized node lists keeps edge metadata exact.
        let mut frontier: Vec<String> = vec![root_id.clone()];
        let mut visited: HashSet<String> = HashSet::from([root_id.clone()]);
        let mut seen_edges: HashSet<String> = HashSet::new();
        let mut rows = Vec::new();
        let mut evidence = self
            .resolve_node_in_cache(&root_id)
            .map(node_evidence_refs)
            .unwrap_or_default();
        let mut inferred_count = 0usize;

        let mut step_stmt = conn
            .prepare(
                "MATCH (a:WikiNode {id: $id})-[r:RELATES]-(b:WikiNode) \
                 WHERE ($inc_inf OR r.provenance = 'explicit') AND r.confidence >= $min_conf \
                 RETURN a.id, a.name, b.id, b.name, r.edge_key, r.edge_type, r.provenance, r.confidence \
                 LIMIT $lim;",
            )
            .map_err(|e| map_lbug_err("prepare traverse step", e))?;

        for hop in 1..=hops {
            guard.check("graph_traverse")?;
            let mut next_frontier = Vec::new();
            for curr in &frontier {
                if visited.len() >= max_nodes {
                    break;
                }
                let res = conn
                    .execute(
                        &mut step_stmt,
                        vec![
                            ("id", LbugValue::String(curr.clone())),
                            ("inc_inf", LbugValue::Bool(req.scope.include_inferred)),
                            ("min_conf", LbugValue::Double(req.scope.min_confidence)),
                            ("lim", LbugValue::Int64(max_nodes as i64)),
                        ],
                    )
                    .map_err(|e| map_lbug_err("execute traverse step", e))?;

                for row in collect_rows(res)? {
                    let src = val_str(&row[0]);
                    let src_name = val_str(&row[1]);
                    let dst = val_str(&row[2]);
                    let dst_name = val_str(&row[3]);
                    let ek = val_str(&row[4]);
                    let et = val_str(&row[5]);
                    let prov = val_str(&row[6]);
                    let conf = val_f64(&row[7]);

                    if !seen_edges.insert(ek.clone()) {
                        continue;
                    }
                    if prov == "inferred" {
                        inferred_count += 1;
                    }
                    evidence.extend(self.lookup_edge_evidence(&ek));
                    rows.push(vec![
                        AnalysisCell::Int(hop as i64),
                        AnalysisCell::String("incident".into()),
                        AnalysisCell::String(src),
                        AnalysisCell::String(src_name),
                        AnalysisCell::String(et),
                        AnalysisCell::String(dst.clone()),
                        AnalysisCell::String(dst_name),
                        AnalysisCell::String(prov),
                        AnalysisCell::Float(conf),
                    ]);
                    if visited.len() < max_nodes && visited.insert(dst.clone()) {
                        next_frontier.push(dst);
                    }
                }
            }
            frontier = next_frontier;
            if frontier.is_empty() {
                break;
            }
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
            truncated: visited.len() >= max_nodes,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: format!(
                "LadybugDB traversed {}-hop neighborhood around '{}' ({}): reached {} nodes and {} edges ({} inferred).",
                hops,
                root_name,
                root_id,
                visited.len(),
                table.total_rows,
                inferred_count
            ),
            metrics: Some(json!({
                "rootId": root_id,
                "hops": hops,
                "reachedNodes": visited.len(),
                "edges": table.total_rows,
            })),
            evidence_ids: evidence.iter().take(20).map(|e| e.id.clone()).collect(),
        };

        let truncated = table.truncated;
        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({
                "rootId": root_id,
                "rootName": root_name,
                "hops": hops,
                "reachedNodes": visited.len(),
            }),
            observations: vec![obs],
            evidence,
            caveats: Vec::new(),
            precision: if truncated {
                "truncated".into()
            } else {
                "exact".into()
            },
            approximation_reason: None,
        })
    }

    fn shortest_path(
        &self,
        req: &GraphShortestPathRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_shortest_path")?;
        let from_id = self
            .resolve_node_in_cache(&req.from)
            .map(|n| n.id.clone())
            .unwrap_or_else(|| req.from.clone());
        let to_id = self
            .resolve_node_in_cache(&req.to)
            .map(|n| n.id.clone())
            .unwrap_or_else(|| req.to.clone());
        let conn = self.conn()?;

        let mut stmt = conn
            .prepare(
                "MATCH p = (a:WikiNode {id: $from})-[r:RELATES* SHORTEST 1..8]-(b:WikiNode {id: $to}) \
                 RETURN nodes(p), rels(p) LIMIT 1;",
            )
            .map_err(|e| map_lbug_err("prepare shortest path", e))?;

        let mut rows = Vec::new();
        let mut connected = false;
        let mut hop_count = 0usize;
        let res = conn
            .execute(
                &mut stmt,
                vec![
                    ("from", LbugValue::String(from_id.clone())),
                    ("to", LbugValue::String(to_id.clone())),
                ],
            )
            .map_err(|e| map_lbug_err("execute shortest path", e))?;

        for row in collect_rows(res)? {
            connected = true;
            if let LbugValue::List(_, rel_list) = &row[1] {
                hop_count = rel_list.len();
                for (idx, rel_val) in rel_list.iter().enumerate() {
                    rows.push(vec![
                        AnalysisCell::Int((idx + 1) as i64),
                        AnalysisCell::String(rel_val.to_string()),
                    ]);
                }
            }
        }

        let table = AnalysisTable {
            columns: vec!["step".into(), "relation".into()],
            column_types: vec!["Int64".into(), "String".into()],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "graph_structure".into(),
            statement: if connected {
                format!("LadybugDB shortest path from '{from_id}' to '{to_id}' has {hop_count} hop(s).")
            } else {
                format!("No path found between '{from_id}' and '{to_id}'.")
            },
            metrics: Some(json!({ "connected": connected, "hopCount": hop_count })),
            evidence_ids: Vec::new(),
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({ "connected": connected, "from": from_id, "to": to_id, "hopCount": hop_count }),
            observations: vec![obs],
            evidence: Vec::new(),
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
        let conn = self.conn()?;
        let top_k = req.top_k.clamp(1, 200);
        let metric = req.metric.as_str();

        if metric == "degree" {
            let mut stmt = conn
                .prepare(
                    "MATCH (n:WikiNode) \
                     OPTIONAL MATCH (n)-[r:RELATES]-() \
                     RETURN n.id, n.name, n.display_type, n.community, count(r) AS deg \
                     ORDER BY deg DESC, n.id ASC LIMIT $lim;",
                )
                .map_err(|e| map_lbug_err("prepare degree centrality", e))?;
            let mut rows = Vec::new();
            let mut rank = 0i64;
            for row in collect_rows(
                conn.execute(&mut stmt, vec![("lim", LbugValue::Int64(top_k as i64))])
                    .map_err(|e| map_lbug_err("execute degree centrality", e))?,
            )? {
                rank += 1;
                rows.push(vec![
                    AnalysisCell::Int(rank),
                    AnalysisCell::String(val_str(&row[0])),
                    AnalysisCell::String(val_str(&row[1])),
                    AnalysisCell::String(val_str(&row[2])),
                    AnalysisCell::Int(val_i64(&row[3])),
                    AnalysisCell::Float(val_i64(&row[4]) as f64),
                ]);
            }
            let table = AnalysisTable {
                columns: vec![
                    "rank".into(),
                    "node_id".into(),
                    "name".into(),
                    "type".into(),
                    "community".into(),
                    "score".into(),
                ],
                column_types: vec![
                    "Int64".into(),
                    "String".into(),
                    "String".into(),
                    "String".into(),
                    "Int64".into(),
                    "Float64".into(),
                ],
                total_rows: rows.len(),
                rows,
                truncated: false,
            };
            return Ok(GraphToolOutput {
                engine_name: self.backend_name().into(),
                table,
                data: json!({ "metric": "degree" }),
                observations: vec![StructuralObservation {
                    id: format!("obs:{}", Uuid::new_v4()),
                    category: "graph_structure".into(),
                    statement: format!("Computed Cypher degree centrality (top {top_k})."),
                    metrics: Some(json!({ "metric": "degree" })),
                    evidence_ids: Vec::new(),
                }],
                evidence: Vec::new(),
                caveats: Vec::new(),
                precision: "exact".into(),
                approximation_reason: None,
            });
        }

        // For PageRank / betweenness / support_ratio, project adjacency from LadybugDB and run exact Rust algorithm.
        let mut nodes: Vec<(String, String, String, i64)> = Vec::new();
        let mut idx_of: HashMap<String, usize> = HashMap::new();
        for row in collect_rows(
            conn.query("MATCH (n:WikiNode) RETURN n.id, n.name, n.display_type, n.community;")
                .map_err(|e| map_lbug_err("project nodes for centrality", e))?,
        )? {
            let id = val_str(&row[0]);
            idx_of.insert(id.clone(), nodes.len());
            nodes.push((id, val_str(&row[1]), val_str(&row[2]), val_i64(&row[3])));
        }
        let n = nodes.len();
        let mut out_adj = vec![Vec::new(); n];
        let mut undirected_adj = vec![Vec::new(); n];
        let mut in_deg = vec![0usize; n];
        let mut support = vec![0usize; n];

        for row in collect_rows(
            conn.query("MATCH (a:WikiNode)-[r:RELATES]->(b:WikiNode) RETURN a.id, b.id, r.edge_type;")
                .map_err(|e| map_lbug_err("project edges for centrality", e))?,
        )? {
            let s = val_str(&row[0]);
            let t = val_str(&row[1]);
            let et = val_str(&row[2]);
            if let (Some(&u), Some(&v)) = (idx_of.get(&s), idx_of.get(&t)) {
                if u != v {
                    out_adj[u].push(v);
                    undirected_adj[u].push(v);
                    undirected_adj[v].push(u);
                    in_deg[v] += 1;
                    if et == "cites" || et == "supported_by" {
                        support[u] += 1;
                    }
                }
            }
        }
        for adj in &mut undirected_adj {
            adj.sort_unstable();
            adj.dedup();
        }

        let edge_count = out_adj.iter().map(|v| v.len()).sum::<usize>();
        let mut approx_reason: Option<String> = None;
        let scores = match metric {
            "betweenness" => {
                let pivots = guard.betweenness_pivots(n, edge_count)?;
                if n > pivots {
                    approx_reason = Some(format!(
                        "Betweenness centrality used deterministic {pivots}-pivot Brandes sampling over {n} nodes."
                    ));
                }
                compute_brandes_betweenness_guarded(&undirected_adj, pivots, guard)?
            }
            "support_ratio" => (0..n)
                .map(|i| in_deg[i] as f64 / (support[i] as f64 + 1.0))
                .collect(),
            _ => compute_pagerank_guarded(&out_adj, 0.85, 30, guard)?,
        };
        let mut ranked: Vec<(usize, f64)> = scores.into_iter().enumerate().collect();
        ranked.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| nodes[a.0].0.cmp(&nodes[b.0].0))
        });

        let rows: Vec<Vec<AnalysisCell>> = ranked
            .into_iter()
            .take(top_k)
            .enumerate()
            .map(|(r, (pos, score))| {
                let (ref id, ref name, ref dt, comm) = nodes[pos];
                vec![
                    AnalysisCell::Int((r + 1) as i64),
                    AnalysisCell::String(id.clone()),
                    AnalysisCell::String(name.clone()),
                    AnalysisCell::String(dt.clone()),
                    AnalysisCell::Int(comm),
                    AnalysisCell::Float((score * 100_000.0).round() / 100_000.0),
                ]
            })
            .collect();

        let table = AnalysisTable {
            columns: vec![
                "rank".into(),
                "node_id".into(),
                "name".into(),
                "type".into(),
                "community".into(),
                "score".into(),
            ],
            column_types: vec![
                "Int64".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "Int64".into(),
                "Float64".into(),
            ],
            total_rows: n,
            truncated: n > top_k,
            rows,
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({ "metric": metric, "evaluatedNodes": n }),
            observations: vec![StructuralObservation {
                id: format!("obs:{}", Uuid::new_v4()),
                category: "graph_structure".into(),
                statement: format!("Computed {metric} centrality over {n} LadybugDB nodes."),
                metrics: Some(json!({ "metric": metric, "evaluatedNodes": n })),
                evidence_ids: Vec::new(),
            }],
            evidence: Vec::new(),
            caveats: approx_reason.iter().cloned().collect(),
            precision: if approx_reason.is_some() {
                "approximate".into()
            } else {
                "exact".into()
            },
            approximation_reason: approx_reason,
        })
    }

    fn communities(
        &self,
        req: &GraphCommunitiesRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_communities")?;
        let conn = self.conn()?;
        let top_k = req.top_k.clamp(1, 100);
        let mut stmt = conn
            .prepare(
                "MATCH (n:WikiNode) WHERE n.community >= 0 \
                 RETURN n.community, count(n) AS sz \
                 ORDER BY sz DESC, n.community ASC LIMIT $lim;",
            )
            .map_err(|e| map_lbug_err("prepare communities", e))?;
        let mut rows = Vec::new();
        for row in collect_rows(
            conn.execute(&mut stmt, vec![("lim", LbugValue::Int64(top_k as i64))])
                .map_err(|e| map_lbug_err("execute communities", e))?,
        )? {
            rows.push(vec![
                AnalysisCell::Int(val_i64(&row[0])),
                AnalysisCell::Int(val_i64(&row[1])),
            ]);
        }

        let mut bridges = Vec::new();
        for row in collect_rows(
            conn.query(
                "MATCH (a:WikiNode)-[:RELATES]->(b:WikiNode) \
                 WHERE a.community >= 0 AND b.community >= 0 AND a.community < b.community \
                 RETURN a.community, b.community, count(*) AS cnt \
                 ORDER BY cnt DESC LIMIT 20;",
            )
            .map_err(|e| map_lbug_err("execute community bridges", e))?,
        )? {
            bridges.push(json!({
                "communityA": val_i64(&row[0]),
                "communityB": val_i64(&row[1]),
                "bridgeEdges": val_i64(&row[2]),
            }));
        }

        let table = AnalysisTable {
            columns: vec!["community".into(), "size".into()],
            column_types: vec!["Int64".into(), "Int64".into()],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({ "bridges": bridges }),
            observations: vec![StructuralObservation {
                id: format!("obs:{}", Uuid::new_v4()),
                category: "graph_structure".into(),
                statement: format!(
                    "Aggregated top communities and {} cross-community bridges in LadybugDB.",
                    bridges.len()
                ),
                metrics: Some(json!({ "bridges": bridges.len() })),
                evidence_ids: Vec::new(),
            }],
            evidence: Vec::new(),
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
        let conn = self.conn()?;
        let top_k = req.top_k.clamp(1, 100);
        let kind = req.pattern.as_str();
        let mut rows = Vec::new();

        if kind == "contradictions" || kind == "all" {
            let mut stmt = conn
                .prepare(
                    "MATCH (a:WikiNode)-[r:RELATES]->(b:WikiNode) \
                     WHERE r.edge_type = 'contradicts' \
                     RETURN a.id, b.id, r.confidence, r.description LIMIT $lim;",
                )
                .map_err(|e| map_lbug_err("prepare contradictions", e))?;
            for row in collect_rows(
                conn.execute(&mut stmt, vec![("lim", LbugValue::Int64(top_k as i64))])
                    .map_err(|e| map_lbug_err("execute contradictions", e))?,
            )? {
                rows.push(vec![
                    AnalysisCell::String("contradiction".into()),
                    AnalysisCell::String(val_str(&row[0])),
                    AnalysisCell::String(val_str(&row[1])),
                    AnalysisCell::Float(val_f64(&row[2])),
                    AnalysisCell::String(val_str(&row[3])),
                ]);
            }
        }

        if kind == "unlinked_comentions" || kind == "all" {
            let mut stmt = conn
                .prepare(
                    "MATCH (a:WikiNode)-[:RELATES]-(shared:WikiNode)-[:RELATES]-(b:WikiNode) \
                     WHERE a.id < b.id AND a.node_type <> 'claim' AND b.node_type <> 'claim' \
                       AND shared.degree <= 80 \
                       AND NOT EXISTS { MATCH (a)-[:RELATES]-(b) } \
                     RETURN a.id, b.id, count(DISTINCT shared) AS shared_cnt \
                     ORDER BY shared_cnt DESC LIMIT $lim;",
                )
                .map_err(|e| map_lbug_err("prepare unlinked comentions", e))?;
            for row in collect_rows(
                conn.execute(&mut stmt, vec![("lim", LbugValue::Int64(top_k as i64))])
                    .map_err(|e| map_lbug_err("execute unlinked comentions", e))?,
            )? {
                let shared = val_i64(&row[2]);
                if shared >= 2 {
                    rows.push(vec![
                        AnalysisCell::String("unlinked_comention".into()),
                        AnalysisCell::String(val_str(&row[0])),
                        AnalysisCell::String(val_str(&row[1])),
                        AnalysisCell::Float(shared as f64),
                        AnalysisCell::String(format!("{shared} shared neighbors with no direct link")),
                    ]);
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

        let total_matches = table.total_rows;
        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({ "pattern": kind }),
            observations: vec![StructuralObservation {
                id: format!("obs:{}", Uuid::new_v4()),
                category: "graph_structure".into(),
                statement: format!("LadybugDB pattern scan returned {total_matches} matches."),
                metrics: Some(json!({ "matches": total_matches })),
                evidence_ids: Vec::new(),
            }],
            evidence: Vec::new(),
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn orphans(
        &self,
        req: &GraphOrphansRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        guard.check("graph_orphans")?;
        let conn = self.conn()?;
        let limit = req.limit.clamp(1, 200);
        let mut rows = Vec::new();

        let mut iso_stmt = conn
            .prepare(
                "MATCH (n:WikiNode) WHERE NOT EXISTS { MATCH (n)-[:RELATES]-() } \
                 RETURN n.id, n.name, n.display_type LIMIT $lim;",
            )
            .map_err(|e| map_lbug_err("prepare isolated orphans", e))?;
        let mut isolated_cnt = 0usize;
        for row in collect_rows(
            conn.execute(&mut iso_stmt, vec![("lim", LbugValue::Int64(limit as i64))])
                .map_err(|e| map_lbug_err("execute isolated orphans", e))?,
        )? {
            isolated_cnt += 1;
            rows.push(vec![
                AnalysisCell::String("isolated".into()),
                AnalysisCell::String(val_str(&row[0])),
                AnalysisCell::String(val_str(&row[1])),
                AnalysisCell::String(val_str(&row[2])),
                AnalysisCell::Int(0),
            ]);
        }

        let mut in_stmt = conn
            .prepare(
                "MATCH (n:WikiNode) \
                 WHERE n.node_type = 'page' \
                   AND n.page_kind <> 'overview' AND n.page_kind <> 'concept-table' \
                   AND NOT EXISTS { MATCH ()-[:RELATES]->(n) } \
                   AND EXISTS { MATCH (n)-[:RELATES]->() } \
                 RETURN n.id, n.name, n.display_type LIMIT $lim;",
            )
            .map_err(|e| map_lbug_err("prepare inbound orphans", e))?;
        let mut inbound_cnt = 0usize;
        for row in collect_rows(
            conn.execute(&mut in_stmt, vec![("lim", LbugValue::Int64(limit as i64))])
                .map_err(|e| map_lbug_err("execute inbound orphans", e))?,
        )? {
            inbound_cnt += 1;
            rows.push(vec![
                AnalysisCell::String("inbound_orphan_page".into()),
                AnalysisCell::String(val_str(&row[0])),
                AnalysisCell::String(val_str(&row[1])),
                AnalysisCell::String(val_str(&row[2])),
                AnalysisCell::Int(0),
            ]);
        }

        let table = AnalysisTable {
            columns: vec![
                "orphan_kind".into(),
                "node_id".into(),
                "name".into(),
                "type".into(),
                "in_degree".into(),
            ],
            column_types: vec![
                "String".into(),
                "String".into(),
                "String".into(),
                "String".into(),
                "Int64".into(),
            ],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };

        Ok(GraphToolOutput {
            engine_name: self.backend_name().into(),
            table,
            data: json!({ "isolated": isolated_cnt, "inboundOrphanPages": inbound_cnt }),
            observations: vec![StructuralObservation {
                id: format!("obs:{}", Uuid::new_v4()),
                category: "graph_structure".into(),
                statement: format!(
                    "LadybugDB orphan scan found {isolated_cnt} isolated nodes and {inbound_cnt} inbound-orphan pages (capped at {limit})."
                ),
                metrics: Some(json!({ "isolated": isolated_cnt, "inboundOrphanPages": inbound_cnt })),
                evidence_ids: Vec::new(),
            }],
            evidence: Vec::new(),
            caveats: Vec::new(),
            precision: "exact".into(),
            approximation_reason: None,
        })
    }

    fn compare_regions(
        &self,
        req: &GraphCompareRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        let Some(ref g) = self.canonical_cache else {
            return Err(CoreError::NotFound("LadybugDB graph index is not synced".into()));
        };
        let mut pg = PetgraphEngine::new_in_memory();
        pg.sync(g, "in-mem")?;
        let mut out = pg.compare_regions(req, guard)?;
        out.engine_name = self.backend_name().into();
        Ok(out)
    }

    fn temporal_analysis(
        &self,
        req: &GraphTemporalRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        let Some(ref g) = self.canonical_cache else {
            return Err(CoreError::NotFound("LadybugDB graph index is not synced".into()));
        };
        let mut pg = PetgraphEngine::new_in_memory();
        pg.sync(g, "in-mem")?;
        let mut out = pg.temporal_analysis(req, guard)?;
        out.engine_name = self.backend_name().into();
        Ok(out)
    }

    fn link_candidates(
        &self,
        req: &GraphLinkCandidatesRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        let Some(ref g) = self.canonical_cache else {
            return Err(CoreError::NotFound("LadybugDB graph index is not synced".into()));
        };
        let mut pg = PetgraphEngine::new_in_memory();
        pg.sync(g, "in-mem")?;
        let mut out = pg.link_candidates(req, guard)?;
        out.engine_name = self.backend_name().into();
        Ok(out)
    }

    fn personalized_pagerank(
        &self,
        req: &GraphPersonalizedPageRankRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        let Some(ref g) = self.canonical_cache else {
            return Err(CoreError::NotFound("LadybugDB graph index is not synced".into()));
        };
        let mut pg = PetgraphEngine::new_in_memory();
        pg.sync(g, "in-mem")?;
        let mut out = pg.personalized_pagerank(req, guard)?;
        out.engine_name = self.backend_name().into();
        Ok(out)
    }

    fn contradiction_cascade(
        &self,
        req: &GraphContradictionCascadeRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        let Some(ref g) = self.canonical_cache else {
            return Err(CoreError::NotFound("LadybugDB graph index is not synced".into()));
        };
        let mut pg = PetgraphEngine::new_in_memory();
        pg.sync(g, "in-mem")?;
        let mut out = pg.contradiction_cascade(req, guard)?;
        out.engine_name = self.backend_name().into();
        Ok(out)
    }

    fn k_core(
        &self,
        req: &GraphKCoreRequest,
        guard: &GraphExecutionGuard,
    ) -> CoreResult<GraphToolOutput> {
        let Some(ref g) = self.canonical_cache else {
            return Err(CoreError::NotFound("LadybugDB graph index is not synced".into()));
        };
        let mut pg = PetgraphEngine::new_in_memory();
        pg.sync(g, "in-mem")?;
        let mut out = pg.k_core(req, guard)?;
        out.engine_name = self.backend_name().into();
        Ok(out)
    }
}
