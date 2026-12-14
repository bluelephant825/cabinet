//! Semantic knowledge-graph analysis built on Cabinet's local-first embedding index:
//! - `graph_semantic_bridges`: discovers high-similarity candidate links between structurally
//!   distant or disconnected concepts. Always marked as candidate hypotheses requiring user
//!   review (never presented as factual proof), accompanied by supporting source evidence.
//! - `graph_semantic_clusters`: groups semantically related documents, entities, and claims
//!   across differing terminologies and structural communities.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::ToSchema;

use cabinet_core::error::CoreResult;

use crate::artifact::{
    AnalysisCell, AnalysisTable, AnalysisVisualization, EvidenceRef, StructuralObservation,
};
use crate::embeddings::{
    EmbeddingJobManager, EmbeddingProviderKind, EmbeddingProviderSelection, LocalVectorIndex,
    dot_f32, ensure_graph_vector_index,
};
use crate::graph::{
    GraphExecutionGuard, GraphNode, GraphScopeFilter, WikiGraph, load_canonical_wiki_graph,
};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSemanticBridgesRequest {
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    #[serde(default)]
    pub scope: GraphScopeFilter,
    /// Minimum cosine similarity threshold (default: 0.35; clamped to 0.1..0.99).
    #[serde(default = "default_bridge_min_sim")]
    pub min_similarity: f64,
    /// Minimum structural shortest-path hop distance required to qualify as a bridge (default: 3).
    #[serde(default = "default_bridge_min_hops")]
    pub min_graph_distance: usize,
    /// Maximum candidate bridge pairs returned (default: 20; clamped to 1..100).
    #[serde(default = "default_bridge_top_k")]
    pub top_k: usize,
    #[serde(default)]
    pub embedding_selection: EmbeddingProviderSelection,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GraphSemanticClustersRequest {
    #[serde(default = "default_graph_path")]
    pub graph_path: String,
    #[serde(default)]
    pub scope: GraphScopeFilter,
    /// Cosine similarity threshold for connecting nodes in the semantic kNN graph (default: 0.35).
    #[serde(default = "default_cluster_min_sim")]
    pub similarity_threshold: f64,
    /// Minimum nodes required to report a semantic cluster (default: 2).
    #[serde(default = "default_min_cluster_size")]
    pub min_cluster_size: usize,
    /// Maximum clusters returned (default: 12; clamped to 1..50).
    #[serde(default = "default_max_clusters")]
    pub max_clusters: usize,
    #[serde(default)]
    pub embedding_selection: EmbeddingProviderSelection,
}

fn default_graph_path() -> String {
    "wiki/graph.json".to_string()
}
fn default_bridge_min_sim() -> f64 {
    0.35
}
fn default_bridge_min_hops() -> usize {
    3
}
fn default_bridge_top_k() -> usize {
    20
}
fn default_cluster_min_sim() -> f64 {
    0.35
}
fn default_min_cluster_size() -> usize {
    2
}
fn default_max_clusters() -> usize {
    12
}

pub struct SemanticToolOutput {
    pub table: AnalysisTable,
    pub observations: Vec<StructuralObservation>,
    pub evidence: Vec<EvidenceRef>,
    pub chart: Option<AnalysisVisualization>,
    pub warnings: Vec<String>,
    pub precision: String,
    pub approximation_reason: Option<String>,
    pub summary_meta: serde_json::Value,
}

fn scope_matches_node(node: &GraphNode, scope: &GraphScopeFilter, default_substantive: bool) -> bool {
    let sub = scope.subgraph_set();
    if !scope.node_allowed(node, sub.as_ref()) {
        return false;
    }
    if scope.node_types.is_empty()
        && default_substantive
        && !matches!(node.node_type.as_str(), "page" | "entity" | "claim")
    {
        return false;
    }
    true
}

fn build_undirected_adj(graph: &WikiGraph) -> HashMap<String, Vec<String>> {
    let mut adj: HashMap<String, Vec<String>> = HashMap::with_capacity(graph.nodes.len());
    for n in &graph.nodes {
        adj.entry(n.id.clone()).or_default();
    }
    for e in &graph.edges {
        if e.source == e.target {
            continue;
        }
        adj.entry(e.source.clone()).or_default().push(e.target.clone());
        adj.entry(e.target.clone()).or_default().push(e.source.clone());
    }
    adj
}

/// Bounded BFS distance from `start` to `goal`, returning `Some(d)` if `d < max_depth`,
/// or `None` if distance is `>= max_depth` or disconnected.
fn bounded_hop_distance(
    adj: &HashMap<String, Vec<String>>,
    start: &str,
    goal: &str,
    max_depth: usize,
) -> Option<usize> {
    if start == goal {
        return Some(0);
    }
    if max_depth == 0 {
        return None;
    }
    let mut visited: HashSet<&str> = HashSet::new();
    let mut queue: VecDeque<(&str, usize)> = VecDeque::new();
    visited.insert(start);
    queue.push_back((start, 0));

    while let Some((cur, depth)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        if let Some(nbrs) = adj.get(cur) {
            for nb in nbrs {
                if nb == goal {
                    return Some(depth + 1);
                }
                if depth + 1 < max_depth && visited.insert(nb.as_str()) {
                    queue.push_back((nb.as_str(), depth + 1));
                }
            }
        }
    }
    None
}

/// Exact bounded BFS up to `cap` hops (to report actual hop count or `None` when disconnected/further).
fn exact_hop_distance_capped(
    adj: &HashMap<String, Vec<String>>,
    start: &str,
    goal: &str,
    cap: usize,
) -> Option<usize> {
    bounded_hop_distance(adj, start, goal, cap)
}

fn embedding_kind_label(kind: EmbeddingProviderKind) -> &'static str {
    match kind {
        EmbeddingProviderKind::LocalNeural => "local_neural",
        EmbeddingProviderKind::LocalLexicalProjection => "local_lexical_projection",
        EmbeddingProviderKind::CloudOptIn => "cloud_opt_in",
    }
}

fn make_node_evidence(node: &GraphNode, preview: &str) -> EvidenceRef {
    let quote = if !node.summary.trim().is_empty() {
        node.summary.chars().take(220).collect()
    } else if !preview.trim().is_empty() {
        preview.chars().take(220).collect()
    } else {
        format!("{} ({})", node.name, node.node_type)
    };
    EvidenceRef {
        id: format!("ev:semantic:{}", node.id),
        kind: "graph_node".into(),
        node_id: Some(node.id.clone()),
        edge_key: None,
        page_path: node.page_path.clone(),
        dataset_path: None,
        source_id: node.source_id.clone(),
        version_id: node.source_version_id.clone(),
        quote: Some(quote),
        confidence: node.confidence,
        provenance: Some("semantic_embedding_hypothesis".into()),
        validation_status: Some("hypothesis_requires_review".into()),
        extractor: Some("cabinet-embeddings".into()),
        timestamp: node.effective_timestamp().map(str::to_string),
    }
}

/// Discover semantically similar pairs of concepts that are structurally distant or
/// disconnected in the canonical knowledge graph.
pub fn run_graph_semantic_bridges(
    data_dir: &Path,
    jobs: &EmbeddingJobManager,
    req: &GraphSemanticBridgesRequest,
    guard: &GraphExecutionGuard,
) -> CoreResult<SemanticToolOutput> {
    guard.check("graph_semantic_bridges:start")?;
    let (graph, _overrides_hash) = load_canonical_wiki_graph(data_dir, &req.graph_path)?;
    let (index, sync_status) = ensure_graph_vector_index(
        data_dir,
        jobs,
        &req.graph_path,
        &req.embedding_selection,
    )?;

    let min_sim = req.min_similarity.clamp(0.10, 0.99) as f32;
    let min_hops = req.min_graph_distance.clamp(2, 12);
    let top_k = req.top_k.clamp(1, 100);

    let node_by_id: HashMap<&str, &GraphNode> =
        graph.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let scoped_ids: Vec<String> = graph
        .nodes
        .iter()
        .filter(|n| scope_matches_node(n, &req.scope, true))
        .map(|n| n.id.clone())
        .collect();
    let scoped_set: HashSet<&str> = scoped_ids.iter().map(String::as_str).collect();

    if scoped_ids.len() < 2 {
        return Ok(empty_semantic_output(
            "graph_semantic_bridges",
            "Fewer than 2 scoped nodes available for semantic bridge discovery.",
            &index,
        ));
    }

    let adj = build_undirected_adj(&graph);
    let max_scan_nodes = 2_500usize;
    let truncated_scan = scoped_ids.len() > max_scan_nodes;
    let scan_ids = if truncated_scan {
        // Prioritize highest-degree / substantive nodes deterministically when capped
        let mut ranked = scoped_ids.clone();
        ranked.sort_by(|a, b| {
            let da = node_by_id.get(a.as_str()).and_then(|n| n.degree).unwrap_or(0);
            let db = node_by_id.get(b.as_str()).and_then(|n| n.degree).unwrap_or(0);
            db.cmp(&da).then_with(|| a.cmp(b))
        });
        ranked.truncate(max_scan_nodes);
        ranked
    } else {
        scoped_ids.clone()
    };

    struct BridgeCandidate {
        u_id: String,
        v_id: String,
        similarity: f32,
        hop_distance: Option<usize>,
        cross_community: bool,
        rank_score: f64,
    }

    let mut seen_pairs: HashSet<(String, String)> = HashSet::new();
    let mut candidates: Vec<BridgeCandidate> = Vec::new();
    let nprobe = 16usize;

    for (idx, uid) in scan_ids.iter().enumerate() {
        if idx % 32 == 0 {
            guard.check("graph_semantic_bridges:scan")?;
        }
        let Some(rec) = index.get(uid) else {
            continue;
        };
        let neighbors = index.search(&rec.vector, 24, Some(uid), nprobe);
        for hit in neighbors {
            if hit.score < min_sim {
                break;
            }
            if !scoped_set.contains(hit.item_id.as_str()) {
                continue;
            }
            let pair = if uid < &hit.item_id {
                (uid.clone(), hit.item_id.clone())
            } else {
                (hit.item_id.clone(), uid.clone())
            };
            if !seen_pairs.insert(pair.clone()) {
                continue;
            }
            // Fast rejection if already within `min_hops - 1` hops
            if bounded_hop_distance(&adj, &pair.0, &pair.1, min_hops - 1).is_some() {
                continue;
            }
            let exact_hops = exact_hop_distance_capped(&adj, &pair.0, &pair.1, 8);
            let u_node = node_by_id.get(pair.0.as_str()).copied();
            let v_node = node_by_id.get(pair.1.as_str()).copied();
            let cross_comm = match (u_node.and_then(|n| n.community), v_node.and_then(|n| n.community))
            {
                (Some(cu), Some(cv)) => cu != cv,
                _ => false,
            };
            let dist_bonus = match exact_hops {
                None => 1.25, // Disconnected or >8 hops apart
                Some(h) if h >= 5 => 1.15,
                _ => 1.05,
            };
            let comm_bonus = if cross_comm { 1.08 } else { 1.0 };
            let rank_score = (hit.score as f64) * dist_bonus * comm_bonus;
            candidates.push(BridgeCandidate {
                u_id: pair.0,
                v_id: pair.1,
                similarity: hit.score,
                hop_distance: exact_hops,
                cross_community: cross_comm,
                rank_score,
            });
        }
    }

    candidates.sort_by(|a, b| {
        b.rank_score
            .total_cmp(&a.rank_score)
            .then_with(|| a.u_id.cmp(&b.u_id))
            .then_with(|| a.v_id.cmp(&b.v_id))
    });
    let total_candidates = candidates.len();
    candidates.truncate(top_k);

    let mut rows: Vec<Vec<AnalysisCell>> = Vec::with_capacity(candidates.len());
    let mut evidence_map: HashMap<String, EvidenceRef> = HashMap::new();
    let mut observations: Vec<StructuralObservation> = Vec::new();
    let mut chart_labels: Vec<String> = Vec::new();
    let mut chart_scores: Vec<f64> = Vec::new();

    for (rank, cand) in candidates.iter().enumerate() {
        let Some(u) = node_by_id.get(cand.u_id.as_str()).copied() else {
            continue;
        };
        let Some(v) = node_by_id.get(cand.v_id.as_str()).copied() else {
            continue;
        };
        let u_prev = index.get(&u.id).map(|r| r.text_preview.as_str()).unwrap_or("");
        let v_prev = index.get(&v.id).map(|r| r.text_preview.as_str()).unwrap_or("");
        let ev_u = make_node_evidence(u, u_prev);
        let ev_v = make_node_evidence(v, v_prev);
        let ev_ids = vec![ev_u.id.clone(), ev_v.id.clone()];
        evidence_map.entry(ev_u.id.clone()).or_insert(ev_u);
        evidence_map.entry(ev_v.id.clone()).or_insert(ev_v);

        let sep_label = match cand.hop_distance {
            Some(h) => format!("{h} hops"),
            None => "disconnected (>8 hops)".to_string(),
        };
        let sim_rounded = ((cand.similarity as f64) * 1000.0).round() / 1000.0;
        let hypothesis_note = format!(
            "Candidate semantic bridge (cosine {sim_rounded:.3}, {sep_label}{}) — verify source evidence before linking in canonical wiki/graph.json.",
            if cand.cross_community { ", cross-community" } else { "" }
        );

        rows.push(vec![
            AnalysisCell::String(u.name.clone()),
            AnalysisCell::String(v.name.clone()),
            AnalysisCell::Float(sim_rounded),
            AnalysisCell::String(sep_label.clone()),
            AnalysisCell::Bool(cand.cross_community),
            AnalysisCell::String("hypothesis_requires_review".into()),
            AnalysisCell::String(u.page_path.clone().unwrap_or_default()),
            AnalysisCell::String(v.page_path.clone().unwrap_or_default()),
            AnalysisCell::String(u.id.clone()),
            AnalysisCell::String(v.id.clone()),
        ]);

        if rank < 10 {
            chart_labels.push(format!(
                "{} <-> {}",
                truncate_label(&u.name, 20),
                truncate_label(&v.name, 20)
            ));
            chart_scores.push(sim_rounded);
        }

        if rank < 5 {
            observations.push(StructuralObservation {
                id: format!("obs:semantic_bridge:{}", rank + 1),
                category: "semantic_hypothesis".into(),
                statement: format!(
                    "[Hypothesis — review required] '{}' and '{}' show semantic similarity {:.3} despite being {}. {}",
                    u.name, v.name, sim_rounded, sep_label, hypothesis_note
                ),
                evidence_ids: ev_ids,
                metrics: Some(json!({
                    "sourceNodeId": u.id,
                    "targetNodeId": v.id,
                    "cosineSimilarity": sim_rounded,
                    "graphDistance": cand.hop_distance,
                    "crossCommunity": cand.cross_community,
                    "candidateStatus": "hypothesis_requires_review",
                    "embeddingProvider": index.spec.provider_id,
                    "embeddingModel": index.spec.model_id,
                })),
            });
        }
    }

    let mut warnings = sync_status.notes.clone();
    warnings.push(
        "Semantic similarity indicates candidate relationships only, not factual proof. Review supporting source documents before adding links to wiki/graph.json."
            .into(),
    );

    let (precision, approximation_reason) = if index.is_approximate() || truncated_scan {
        let mut reasons = Vec::new();
        if index.is_approximate() {
            reasons.push("IVF-Flat approximate nearest-neighbor index active (>25k items)");
        }
        if truncated_scan {
            reasons.push("Scoped scan capped at top 2,500 nodes by degree");
        }
        ("approximate".to_string(), Some(reasons.join("; ")))
    } else {
        ("exact".to_string(), None)
    };

    let chart = if !chart_labels.is_empty() {
        let mut rev_labels = chart_labels;
        let mut rev_scores = chart_scores;
        rev_labels.reverse();
        rev_scores.reverse();
        Some(AnalysisVisualization {
            id: "viz:semantic_bridges".into(),
            title: "Top Candidate Semantic Bridges (Cosine Similarity — Review Required)".into(),
            chart_type: "bar".into(),
            source_step_id: None,
            echarts_option: Some(json!({
                "tooltip": { "trigger": "axis", "axisPointer": { "type": "shadow" } },
                "grid": { "left": "34%", "right": "8%", "top": "10%", "bottom": "10%" },
                "xAxis": { "type": "value", "min": 0, "max": 1, "name": "Cosine" },
                "yAxis": { "type": "category", "data": rev_labels, "axisLabel": { "fontSize": 11 } },
                "series": [{
                    "name": "Semantic Similarity (Hypothesis)",
                    "type": "bar",
                    "data": rev_scores,
                    "itemStyle": { "color": "#8b5cf6", "borderRadius": [0, 4, 4, 0] }
                }]
            })),
            bindings: None,
        })
    } else {
        None
    };

    let table = AnalysisTable {
        columns: vec![
            "source_name".into(),
            "target_name".into(),
            "cosine_similarity".into(),
            "structural_separation".into(),
            "cross_community".into(),
            "candidate_status".into(),
            "source_page".into(),
            "target_page".into(),
            "source_id".into(),
            "target_id".into(),
        ],
        column_types: vec![
            "string".into(),
            "string".into(),
            "f64".into(),
            "string".into(),
            "bool".into(),
            "string".into(),
            "string".into(),
            "string".into(),
            "string".into(),
            "string".into(),
        ],
        rows,
        total_rows: total_candidates,
        truncated: total_candidates > top_k,
    };

    let mut evidence: Vec<EvidenceRef> = evidence_map.into_values().collect();
    evidence.sort_by(|a, b| a.id.cmp(&b.id));

    Ok(SemanticToolOutput {
        table,
        observations,
        evidence,
        chart,
        warnings,
        precision,
        approximation_reason,
        summary_meta: json!({
            "embeddingProvider": index.spec.provider_id,
            "embeddingModel": index.spec.model_id,
            "embeddingKind": embedding_kind_label(index.spec.embedding_kind),
            "dimensions": index.spec.dimensions,
            "indexStrategy": index.spec.index_strategy,
            "scopedNodes": scoped_ids.len(),
            "candidateBridgesFound": total_candidates,
            "candidateStatus": "hypothesis_requires_review",
        }),
    })
}

/// Identify semantically related clusters of documents, entities, and claims even when they
/// use different terminology or live in separate structural graph communities.
pub fn run_graph_semantic_clusters(
    data_dir: &Path,
    jobs: &EmbeddingJobManager,
    req: &GraphSemanticClustersRequest,
    guard: &GraphExecutionGuard,
) -> CoreResult<SemanticToolOutput> {
    guard.check("graph_semantic_clusters:start")?;
    let (graph, _overrides_hash) = load_canonical_wiki_graph(data_dir, &req.graph_path)?;
    let (index, sync_status) = ensure_graph_vector_index(
        data_dir,
        jobs,
        &req.graph_path,
        &req.embedding_selection,
    )?;

    let sim_threshold = req.similarity_threshold.clamp(0.10, 0.99) as f32;
    let min_cluster_size = req.min_cluster_size.clamp(2, 100);
    let max_clusters = req.max_clusters.clamp(1, 50);

    let node_by_id: HashMap<&str, &GraphNode> =
        graph.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let scoped_ids: Vec<String> = graph
        .nodes
        .iter()
        .filter(|n| scope_matches_node(n, &req.scope, true))
        .map(|n| n.id.clone())
        .collect();
    let scoped_set: HashSet<&str> = scoped_ids.iter().map(String::as_str).collect();

    if scoped_ids.len() < min_cluster_size {
        return Ok(empty_semantic_output(
            "graph_semantic_clusters",
            "Not enough scoped nodes to form semantic clusters.",
            &index,
        ));
    }

    let max_nodes = 2_500usize;
    let truncated_scan = scoped_ids.len() > max_nodes;
    let active_ids: Vec<String> = if truncated_scan {
        let mut r = scoped_ids.clone();
        r.sort_by(|a, b| {
            let da = node_by_id.get(a.as_str()).and_then(|n| n.degree).unwrap_or(0);
            let db = node_by_id.get(b.as_str()).and_then(|n| n.degree).unwrap_or(0);
            db.cmp(&da).then_with(|| a.cmp(b))
        });
        r.truncate(max_nodes);
        r
    } else {
        scoped_ids.clone()
    };

    let id_to_local: HashMap<&str, usize> = active_ids
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect();

    // 1. Build weighted semantic kNN graph (`sim >= sim_threshold`)
    let mut knn_adj: Vec<Vec<(usize, f32)>> = vec![Vec::new(); active_ids.len()];
    for (i, uid) in active_ids.iter().enumerate() {
        if i % 32 == 0 {
            guard.check("graph_semantic_clusters:knn")?;
        }
        let Some(rec) = index.get(uid) else {
            continue;
        };
        let hits = index.search(&rec.vector, 12, Some(uid), 16);
        for hit in hits {
            if hit.score < sim_threshold {
                break;
            }
            if !scoped_set.contains(hit.item_id.as_str()) {
                continue;
            }
            if let Some(&j) = id_to_local.get(hit.item_id.as_str()) {
                if i != j {
                    knn_adj[i].push((j, hit.score));
                    knn_adj[j].push((i, hit.score));
                }
            }
        }
    }

    // Deduplicate symmetric edges keeping max weight
    for adj_list in &mut knn_adj {
        adj_list.sort_by_key(|(j, _)| *j);
        let mut dedup: Vec<(usize, f32)> = Vec::with_capacity(adj_list.len());
        for &(j, w) in adj_list.iter() {
            if let Some(last) = dedup.last_mut() {
                if last.0 == j {
                    if w > last.1 {
                        last.1 = w;
                    }
                    continue;
                }
            }
            dedup.push((j, w));
        }
        *adj_list = dedup;
    }

    // 2. Deterministic weighted label propagation on the semantic kNN graph (12 iterations)
    let mut labels: Vec<usize> = (0..active_ids.len()).collect();
    for iter in 0..12 {
        guard.check("graph_semantic_clusters:lpa")?;
        let mut changed = 0usize;
        for i in 0..active_ids.len() {
            if knn_adj[i].is_empty() {
                continue;
            }
            let mut weights: HashMap<usize, f32> = HashMap::new();
            for &(j, w) in &knn_adj[i] {
                *weights.entry(labels[j]).or_insert(0.0) += w;
            }
            let best_label = weights
                .into_iter()
                .max_by(|a, b| a.1.total_cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
                .map(|(lbl, _)| lbl)
                .unwrap_or(labels[i]);
            if best_label != labels[i] {
                labels[i] = best_label;
                changed += 1;
            }
        }
        if changed == 0 && iter > 0 {
            break;
        }
    }

    // 3. Group members & compute cohesion, centroid, and structural-community span
    let mut groups: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, &lbl) in labels.iter().enumerate() {
        groups.entry(lbl).or_default().push(i);
    }

    struct ClusterInfo {
        members: Vec<usize>,
        mean_sim: f64,
        communities_spanned: usize,
        node_types: Vec<String>,
        representative_names: Vec<String>,
        sample_pages: Vec<String>,
    }

    let mut clusters: Vec<ClusterInfo> = Vec::new();
    for (_lbl, members) in groups {
        if members.len() < min_cluster_size {
            continue;
        }
        // Compute cluster centroid in embedding space
        let dims = index.spec.dimensions;
        let mut centroid = vec![0.0f32; dims];
        let mut valid_vecs = 0usize;
        for &m in &members {
            if let Some(rec) = index.get(&active_ids[m]) {
                for (d, &val) in rec.vector.iter().enumerate().take(dims) {
                    centroid[d] += val;
                }
                valid_vecs += 1;
            }
        }
        crate::embeddings::l2_normalize(&mut centroid);

        // Rank members by cosine similarity to centroid
        let mut ranked_members: Vec<(usize, f32)> = members
            .iter()
            .map(|&m| {
                let s = index
                    .get(&active_ids[m])
                    .map(|r| dot_f32(&r.vector, &centroid))
                    .unwrap_or(0.0);
                (m, s)
            })
            .collect();
        ranked_members.sort_by(|a, b| b.1.total_cmp(&a.1));

        let mean_sim = if valid_vecs > 0 {
            ranked_members.iter().map(|(_, s)| *s as f64).sum::<f64>() / valid_vecs as f64
        } else {
            0.0
        };

        let mut struct_comms: HashSet<i64> = HashSet::new();
        let mut type_counts: HashMap<String, usize> = HashMap::new();
        let mut rep_names = Vec::new();
        let mut sample_pages = Vec::new();

        for (pos, &(m, _)) in ranked_members.iter().enumerate() {
            if let Some(node) = node_by_id.get(active_ids[m].as_str()).copied() {
                if let Some(c) = node.community {
                    struct_comms.insert(c);
                }
                *type_counts.entry(node.node_type.clone()).or_insert(0) += 1;
                if pos < 5 {
                    rep_names.push(node.name.clone());
                }
                if sample_pages.len() < 3 {
                    if let Some(ref p) = node.page_path {
                        if !sample_pages.contains(p) {
                            sample_pages.push(p.clone());
                        }
                    }
                }
            }
        }
        let mut type_pairs: Vec<(String, usize)> = type_counts.into_iter().collect();
        type_pairs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let node_types = type_pairs
            .into_iter()
            .map(|(t, c)| format!("{t}({c})"))
            .collect();

        clusters.push(ClusterInfo {
            members: ranked_members.into_iter().map(|(m, _)| m).collect(),
            mean_sim,
            communities_spanned: struct_comms.len(),
            node_types,
            representative_names: rep_names,
            sample_pages,
        });
    }

    clusters.sort_by(|a, b| {
        b.members
            .len()
            .cmp(&a.members.len())
            .then_with(|| b.mean_sim.total_cmp(&a.mean_sim))
    });
    let total_clusters = clusters.len();
    clusters.truncate(max_clusters);

    let mut rows: Vec<Vec<AnalysisCell>> = Vec::with_capacity(clusters.len());
    let mut evidence_map: HashMap<String, EvidenceRef> = HashMap::new();
    let mut observations: Vec<StructuralObservation> = Vec::new();
    let mut chart_labels: Vec<String> = Vec::new();
    let mut chart_sizes: Vec<usize> = Vec::new();

    for (idx, cl) in clusters.iter().enumerate() {
        let cluster_label = format!(
            "Cluster {}: {}",
            idx + 1,
            cl.representative_names
                .first()
                .cloned()
                .unwrap_or_else(|| "Group".into())
        );
        let cohesion = (cl.mean_sim * 1000.0).round() / 1000.0;
        let mut ev_ids = Vec::new();
        for &m in cl.members.iter().take(3) {
            if let Some(node) = node_by_id.get(active_ids[m].as_str()).copied() {
                let prev = index.get(&node.id).map(|r| r.text_preview.as_str()).unwrap_or("");
                let ev = make_node_evidence(node, prev);
                ev_ids.push(ev.id.clone());
                evidence_map.entry(ev.id.clone()).or_insert(ev);
            }
        }

        rows.push(vec![
            AnalysisCell::String(format!("S{}", idx + 1)),
            AnalysisCell::Int(cl.members.len() as i64),
            AnalysisCell::Float(cohesion),
            AnalysisCell::Int(cl.communities_spanned as i64),
            AnalysisCell::String(cl.node_types.join(", ")),
            AnalysisCell::String(cl.representative_names.join("; ")),
            AnalysisCell::String(cl.sample_pages.join(", ")),
            AnalysisCell::String("semantic_grouping_hypothesis".into()),
        ]);

        chart_labels.push(truncate_label(&cluster_label, 30));
        chart_sizes.push(cl.members.len());

        if idx < 5 {
            observations.push(StructuralObservation {
                id: format!("obs:semantic_cluster:{}", idx + 1),
                category: "semantic_hypothesis".into(),
                statement: format!(
                    "[Semantic Cluster S{}] {} related items (cohesion {:.3}, spanning {} structural communities): {}.",
                    idx + 1,
                    cl.members.len(),
                    cohesion,
                    cl.communities_spanned,
                    cl.representative_names.join(", ")
                ),
                evidence_ids: ev_ids,
                metrics: Some(json!({
                    "clusterId": format!("S{}", idx + 1),
                    "size": cl.members.len(),
                    "cohesion": cohesion,
                    "structuralCommunitiesSpanned": cl.communities_spanned,
                    "candidateStatus": "hypothesis_requires_review",
                    "embeddingProvider": index.spec.provider_id,
                    "embeddingModel": index.spec.model_id,
                })),
            });
        }
    }

    let mut warnings = sync_status.notes.clone();
    warnings.push(
        "Semantic clusters group items by embedding similarity (not canonical graph edges); review source documents to validate cross-terminology links."
            .into(),
    );

    let (precision, approximation_reason) = if index.is_approximate() || truncated_scan {
        (
            "approximate".to_string(),
            Some("Cluster kNN graph used approximate search or capped node scan".into()),
        )
    } else {
        ("exact".to_string(), None)
    };

    let chart = if !chart_labels.is_empty() {
        let mut rl = chart_labels;
        let mut rs = chart_sizes;
        rl.reverse();
        rs.reverse();
        Some(AnalysisVisualization {
            id: "viz:semantic_clusters".into(),
            title: "Semantic Clusters (Size across Documents, Entities & Claims)".into(),
            chart_type: "bar".into(),
            source_step_id: None,
            echarts_option: Some(json!({
                "tooltip": { "trigger": "axis", "axisPointer": { "type": "shadow" } },
                "grid": { "left": "32%", "right": "8%", "top": "10%", "bottom": "10%" },
                "xAxis": { "type": "value", "name": "Items" },
                "yAxis": { "type": "category", "data": rl, "axisLabel": { "fontSize": 11 } },
                "series": [{
                    "name": "Cluster Size",
                    "type": "bar",
                    "data": rs,
                    "itemStyle": { "color": "#06b6d4", "borderRadius": [0, 4, 4, 0] }
                }]
            })),
            bindings: None,
        })
    } else {
        None
    };

    let table = AnalysisTable {
        columns: vec![
            "cluster_id".into(),
            "size".into(),
            "cohesion".into(),
            "structural_communities_spanned".into(),
            "node_types".into(),
            "representative_items".into(),
            "sample_sources".into(),
            "grouping_kind".into(),
        ],
        column_types: vec![
            "string".into(),
            "i64".into(),
            "f64".into(),
            "i64".into(),
            "string".into(),
            "string".into(),
            "string".into(),
            "string".into(),
        ],
        rows,
        total_rows: total_clusters,
        truncated: total_clusters > max_clusters,
    };

    let mut evidence: Vec<EvidenceRef> = evidence_map.into_values().collect();
    evidence.sort_by(|a, b| a.id.cmp(&b.id));

    Ok(SemanticToolOutput {
        table,
        observations,
        evidence,
        chart,
        warnings,
        precision,
        approximation_reason,
        summary_meta: json!({
            "embeddingProvider": index.spec.provider_id,
            "embeddingModel": index.spec.model_id,
            "embeddingKind": embedding_kind_label(index.spec.embedding_kind),
            "dimensions": index.spec.dimensions,
            "clustersFound": total_clusters,
            "scopedNodes": scoped_ids.len(),
        }),
    })
}

fn empty_semantic_output(tool: &str, msg: &str, index: &LocalVectorIndex) -> SemanticToolOutput {
    SemanticToolOutput {
        table: AnalysisTable {
            columns: vec!["message".into()],
            column_types: vec!["string".into()],
            rows: vec![vec![AnalysisCell::String(msg.into())]],
            total_rows: 1,
            truncated: false,
        },
        observations: vec![StructuralObservation {
            id: format!("obs:{tool}:empty"),
            category: "semantic_hypothesis".into(),
            statement: msg.into(),
            evidence_ids: vec![],
            metrics: None,
        }],
        evidence: vec![],
        chart: None,
        warnings: vec![msg.into()],
        precision: "exact".into(),
        approximation_reason: None,
        summary_meta: json!({
            "embeddingProvider": index.spec.provider_id,
            "embeddingModel": index.spec.model_id,
            "embeddingKind": embedding_kind_label(index.spec.embedding_kind),
        }),
    }
}

fn truncate_label(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max_chars.saturating_sub(1)).collect::<String>())
    }
}
