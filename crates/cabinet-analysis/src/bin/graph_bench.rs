//! Apple Silicon / desktop benchmark harness comparing `petgraph` and optional `ladybug`
//! on representative Cabinet LLM Wiki knowledge graphs (500, 5,000, and 50,000 nodes).
//!
//! Run in release mode per engine/scale for isolated RSS & cold-open measurements:
//!   cargo run --release -p cabinet-analysis --bin graph_bench -- --engine petgraph --scale 5000
//!   cargo run --release -p cabinet-analysis --features ladybug --bin graph_bench -- --engine ladybug --scale 5000

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Instant;

use serde_json::json;
use tempfile::TempDir;

use cabinet_analysis::graph::petgraph_engine::{PetgraphCacheMode, PetgraphEngine};
use cabinet_analysis::graph::{
    GraphCentralityRequest, GraphCommunitiesRequest, GraphEdge, GraphEngine, GraphEvidence,
    GraphExecutionGuard, GraphNode, GraphOrphansRequest, GraphPatternsRequest, GraphScopeFilter,
    GraphShortestPathRequest, GraphTraverseRequest, WikiGraph, WikiGraphStats,
};

/// Deterministic xorshift64* PRNG for reproducible synthetic Cabinet graphs.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545F4914F6CDD1D)
    }
    fn usize(&mut self, bound: usize) -> usize {
        (self.next_u64() as usize) % bound.max(1)
    }
    fn f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / ((1u64 << 53) as f64)
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    if path.is_file() {
        return fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    }
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            total += dir_size_bytes(&entry.path());
        }
    }
    total
}

#[cfg(unix)]
fn peak_rss_bytes() -> u64 {
    unsafe {
        let mut usage: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
            #[cfg(target_os = "macos")]
            {
                usage.ru_maxrss as u64
            }
            #[cfg(not(target_os = "macos"))]
            {
                (usage.ru_maxrss as u64) * 1024
            }
        } else {
            0
        }
    }
}

#[cfg(not(unix))]
fn peak_rss_bytes() -> u64 {
    0
}

fn generate_cabinet_graph(node_count: usize, seed: u64, fp: &str) -> WikiGraph {
    let mut rng = Rng::new(seed);
    let num_communities = ((node_count as f64).sqrt().round() as usize).clamp(5, 80);
    let entity_subtypes = ["person", "place", "event", "organization", "other"];
    let page_kinds = ["concept", "entity", "source-summary", "comparison", "synthesis"];
    let explicit_edge_types = ["links_to", "cites", "categorized_under", "part_of", "asserts", "supported_by"];
    let inferred_edge_types = ["related", "similar_to", "builds_on", "contradicts", "exemplifies", "authored_by"];

    let mut nodes = Vec::with_capacity(node_count);
    let mut comm_members: Vec<Vec<usize>> = vec![Vec::new(); num_communities];

    for i in 0..node_count {
        let comm = i % num_communities;
        comm_members[comm].push(i);
        let r = i % 20;
        let (node_type, id, page_kind, entity_type, prov, val_status, conf) = if r < 7 {
            (
                "page",
                format!("page:concepts/topic-{i}"),
                Some(page_kinds[i % page_kinds.len()].to_string()),
                None,
                "explicit",
                "deterministic",
                1.0,
            )
        } else if r < 10 {
            (
                "source",
                format!("source:src-{i}"),
                None,
                None,
                "explicit",
                "deterministic",
                1.0,
            )
        } else if r < 12 {
            (
                "topic",
                format!("topic:t-{i}"),
                None,
                None,
                "explicit",
                "deterministic",
                1.0,
            )
        } else if r < 17 {
            (
                "entity",
                format!("entity:e-{i}"),
                None,
                Some(entity_subtypes[i % entity_subtypes.len()].to_string()),
                "inferred",
                "quote-verified",
                0.7 + (rng.f64() * 0.25),
            )
        } else {
            (
                "claim",
                format!("claim:c-{i}"),
                None,
                None,
                "inferred",
                "quote-verified",
                0.75 + (rng.f64() * 0.2),
            )
        };

        let page_path = if node_type == "page" {
            Some(format!("wiki/concepts/topic-{i}.md"))
        } else {
            Some(format!("wiki/concepts/topic-{}.md", (i / 3) * 3))
        };

        let evidence = if prov == "inferred" {
            Some(vec![GraphEvidence {
                page_path: page_path.clone(),
                source_id: None,
                version_id: None,
                quote: format!("Verified textual evidence mentioning Node {i} in community {comm}."),
                start: Some(0),
                end: Some(64),
            }])
        } else {
            None
        };

        nodes.push(GraphNode {
            id,
            node_type: node_type.into(),
            name: format!("Knowledge Node {i}"),
            summary: format!("Concise summary for Cabinet node {i} inside cluster {comm}."),
            tags: vec![format!("cluster-{comm}")],
            aliases: if i % 5 == 0 {
                Some(vec![format!("Alias-{i}")])
            } else {
                None
            },
            page_path,
            page_kind,
            entity_type,
            entity_type_override: None,
            category: Some(format!("domain-{}", comm % 8)),
            community: Some(comm as i64),
            degree: Some(0),
            provenance: Some(prov.into()),
            extractor: Some(if prov == "explicit" {
                "frontmatter".into()
            } else {
                "llm:bench".into()
            }),
            confidence: Some((conf * 100.0).round() / 100.0),
            validation_status: Some(val_status.into()),
            evidence,
            source_id: if node_type == "source" {
                Some(format!("src-{i}"))
            } else {
                None
            },
            source_version_id: None,
            created_at: Some(format!("2026-{:02}-{:02}", (i % 12) + 1, (i % 28) + 1)),
            updated_at: Some(format!("2026-{:02}-{:02}", ((i + 3) % 12) + 1, (i % 28) + 1)),
            extracted_at: Some("2026-12-13T12:00:00Z".into()),
            prompt_version: if prov == "inferred" {
                Some("2026-10-20.1".into())
            } else {
                None
            },
        });
    }

    // Leave ~3% of nodes completely isolated (realistic orphan rate).
    let active_limit = (node_count * 97) / 100;
    let mut edges = Vec::with_capacity(node_count * 4);
    let mut seen_keys = std::collections::HashSet::with_capacity(node_count * 4);

    for i in 0..active_limit {
        let comm = i % num_communities;
        let members = &comm_members[comm];
        // ~3 intra-community edges + ~1 cross-community bridge edge (average degree ~8 undirected / ~4 directed)
        let out_deg = 2 + rng.usize(4);
        for k in 0..out_deg {
            let target_idx = if k == 0 && rng.f64() < 0.25 {
                // Bridge to another community
                let other_comm = (comm + 1 + rng.usize(num_communities - 1)) % num_communities;
                let other_members = &comm_members[other_comm];
                other_members[rng.usize(other_members.len())]
            } else {
                members[rng.usize(members.len())]
            };
            if target_idx == i || target_idx >= active_limit {
                continue;
            }
            let is_explicit = rng.f64() < 0.65;
            let etype = if is_explicit {
                explicit_edge_types[rng.usize(explicit_edge_types.len())]
            } else if rng.f64() < 0.04 {
                "contradicts"
            } else {
                inferred_edge_types[rng.usize(inferred_edge_types.len())]
            };
            let key = format!("{}\t{}\t{}", nodes[i].id, nodes[target_idx].id, etype);
            if !seen_keys.insert(key) {
                continue;
            }
            let conf = if is_explicit {
                1.0
            } else {
                ((0.55 + rng.f64() * 0.4) * 100.0).round() / 100.0
            };
            let evidence = if is_explicit {
                None
            } else {
                Some(vec![GraphEvidence {
                    page_path: nodes[i].page_path.clone(),
                    source_id: None,
                    version_id: None,
                    quote: format!("Evidence connecting {} and {}.", nodes[i].name, nodes[target_idx].name),
                    start: None,
                    end: None,
                }])
            };
            edges.push(GraphEdge {
                source: nodes[i].id.clone(),
                target: nodes[target_idx].id.clone(),
                edge_type: etype.into(),
                direction: "forward".into(),
                provenance: if is_explicit { "explicit".into() } else { "inferred".into() },
                extractor: if is_explicit { "wikilink".into() } else { "llm:bench".into() },
                confidence: conf,
                description: if etype == "contradicts" {
                    Some("Conflicting empirical claim".into())
                } else {
                    None
                },
                evidence,
                validation_status: Some(if is_explicit {
                    "deterministic".into()
                } else {
                    "quote-verified".into()
                }),
                extracted_at: Some("2026-12-13T12:00:00Z".into()),
                source_date: Some("2026-11-01".into()),
                prompt_version: if is_explicit {
                    None
                } else {
                    Some("2026-10-20.1".into())
                },
            });
        }
    }

    // Recompute degrees
    let mut deg_map: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for e in &edges {
        *deg_map.entry(e.source.clone()).or_insert(0) += 1;
        *deg_map.entry(e.target.clone()).or_insert(0) += 1;
    }
    for n in &mut nodes {
        n.degree = Some(*deg_map.get(&n.id).unwrap_or(&0));
    }

    WikiGraph {
        schema_version: 1,
        kind: "cabinet-wiki-graph".into(),
        cabinet_id: "bench-cabinet".into(),
        generated_at: "2026-12-13T12:00:00Z".into(),
        job_id: "bench-job".into(),
        inventory_fingerprint: fp.into(),
        stats: WikiGraphStats {
            nodes: nodes.len(),
            edges: edges.len(),
            by_node_type: BTreeMap::new(),
            by_edge_type: BTreeMap::new(),
            explicit_edges: edges.iter().filter(|e| e.provenance == "explicit").count(),
            inferred_edges: edges.iter().filter(|e| e.provenance != "explicit").count(),
            unresolved_links: 0,
        },
        warnings: vec![],
        nodes,
        edges,
        layers: vec![],
    }
}

/// Apply a deterministic percentage mutation (e.g., 1% or 5%) for incremental update benchmarking.
fn mutate_graph(base: &WikiGraph, pct: f64, fp: &str) -> WikiGraph {
    let mut next = base.clone();
    next.inventory_fingerprint = fp.into();
    let count = ((base.nodes.len() as f64) * pct).max(1.0) as usize;
    // Modify `count/2` existing nodes and append `count/2` new nodes + edges
    let mod_n = (count / 2).max(1);
    for i in 0..mod_n.min(next.nodes.len()) {
        next.nodes[i].summary = format!("Updated summary during {fp} mutation #{i}");
    }
    let add_n = (count - mod_n).max(1);
    let base_len = next.nodes.len();
    for j in 0..add_n {
        let id = format!("page:concepts/delta-{fp}-{j}");
        next.nodes.push(GraphNode {
            id: id.clone(),
            node_type: "page".into(),
            name: format!("Delta Concept {j}"),
            summary: format!("Incrementally added node {j}."),
            tags: vec!["delta".into()],
            aliases: None,
            page_path: Some(format!("wiki/concepts/delta-{fp}-{j}.md")),
            page_kind: Some("concept".into()),
            entity_type: None,
            entity_type_override: None,
            category: None,
            community: Some((j % 5) as i64),
            degree: Some(1),
            provenance: Some("explicit".into()),
            extractor: Some("frontmatter".into()),
            confidence: Some(1.0),
            validation_status: Some("deterministic".into()),
            evidence: None,
            source_id: None,
            source_version_id: None,
            created_at: Some("2026-12-13".into()),
            updated_at: Some("2026-12-13".into()),
            extracted_at: Some("2026-12-13T12:30:00Z".into()),
            prompt_version: None,
        });
        let target_id = next.nodes[j % base_len].id.clone();
        next.edges.push(GraphEdge {
            source: id,
            target: target_id,
            edge_type: "links_to".into(),
            direction: "forward".into(),
            provenance: "explicit".into(),
            extractor: "wikilink".into(),
            confidence: 1.0,
            description: None,
            evidence: None,
            validation_status: Some("deterministic".into()),
            extracted_at: Some("2026-12-13T12:30:00Z".into()),
            source_date: Some("2026-12-13".into()),
            prompt_version: None,
        });
    }
    next
}

fn time_repeated<F: FnMut()>(runs: usize, mut f: F) -> (f64, f64) {
    let mut times_ms = Vec::with_capacity(runs);
    for _ in 0..runs {
        let t0 = Instant::now();
        f();
        times_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    times_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p50 = times_ms[times_ms.len() / 2];
    let p95_idx = ((times_ms.len() as f64 * 0.95).ceil() as usize).saturating_sub(1).min(times_ms.len() - 1);
    let p95 = times_ms[p95_idx];
    (
        (p50 * 1000.0).round() / 1000.0,
        (p95 * 1000.0).round() / 1000.0,
    )
}

fn open_engine(engine_name: &str, dir: &Path) -> Box<dyn GraphEngine> {
    match engine_name {
        "petgraph" | "petgraph-bincode" => {
            Box::new(PetgraphEngine::open_with_mode(dir, PetgraphCacheMode::Bincode).expect("open petgraph-bincode"))
        }
        "petgraph-json" => {
            Box::new(PetgraphEngine::open_with_mode(dir, PetgraphCacheMode::Json).expect("open petgraph-json"))
        }
        "petgraph-sqlite" => {
            Box::new(PetgraphEngine::open_with_mode(dir, PetgraphCacheMode::Sqlite).expect("open petgraph-sqlite"))
        }
        #[cfg(feature = "ladybug")]
        "ladybug" => Box::new(
            cabinet_analysis::graph::ladybug_engine::LadybugEngine::open(dir)
                .expect("open ladybug"),
        ),
        other => panic!("Unsupported engine '{other}' in this build"),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut engine_name = "petgraph-bincode".to_string();
    let mut scale: usize = 500;
    let mut graph_file: Option<String> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--engine" => {
                i += 1;
                engine_name = args[i].clone();
            }
            "--scale" => {
                i += 1;
                scale = args[i].parse().expect("valid scale integer");
            }
            "--graph-file" => {
                i += 1;
                graph_file = Some(args[i].clone());
            }
            _ => {}
        }
        i += 1;
    }

    let tmp = TempDir::new().expect("tempdir");
    let idx_dir = tmp.path().join("idx");
    let base_graph = if let Some(ref path) = graph_file {
        let raw = fs::read_to_string(path).expect("read --graph-file");
        let parsed: WikiGraph = serde_json::from_str(&raw).expect("parse canonical WikiGraph");
        scale = parsed.nodes.len();
        parsed
    } else {
        generate_cabinet_graph(scale, 42, "fp-base")
    };
    let edge_count = base_graph.edges.len();
    let canonical_json_bytes = serde_json::to_vec(&base_graph).unwrap().len() as u64;

    // 1. Initial full indexing
    let mut engine = open_engine(&engine_name, &idx_dir);
    let t_init = Instant::now();
    let init_report = engine.sync(&base_graph, "ov-1").expect("initial sync");
    let init_ms = (t_init.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    let index_disk_bytes = dir_size_bytes(&idx_dir);

    // 2. Cold open / startup latency (drop engine and reopen persisted index from disk)
    drop(engine);
    let t_open = Instant::now();
    let mut engine = open_engine(&engine_name, &idx_dir);
    let cold_open_ms = (t_open.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    // 3. No-op sync check
    let t_noop = Instant::now();
    let noop_rep = engine.sync(&base_graph, "ov-1").expect("noop sync");
    let noop_ms = (t_noop.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    assert_eq!(noop_rep.meta.last_sync_mode, "noop");

    // 4. Warm query benchmarks (pick connected high-degree nodes so real & synthetic graphs exercise real hops)
    let mut by_deg: Vec<&GraphNode> = base_graph.nodes.iter().collect();
    by_deg.sort_by(|a, b| b.degree.unwrap_or(0).cmp(&a.degree.unwrap_or(0)).then_with(|| a.id.cmp(&b.id)));
    let hub_id = by_deg.first().map(|n| n.id.clone()).unwrap_or_else(|| base_graph.nodes[0].id.clone());
    let target_id = by_deg
        .get((by_deg.len() / 5).clamp(1, by_deg.len().saturating_sub(1)))
        .map(|n| n.id.clone())
        .unwrap_or_else(|| base_graph.nodes[base_graph.nodes.len() - 1].id.clone());
    let q_runs = if scale >= 50_000 { 5 } else { 15 };
    let guard = GraphExecutionGuard::with_timeout_ms(60_000);

    let (schema_p50, schema_p95) = time_repeated(q_runs, || {
        let _ = engine.schema(&GraphScopeFilter::default(), &guard).unwrap();
    });
    let (trav1_p50, trav1_p95) = time_repeated(q_runs, || {
        let _ = engine
            .traverse(
                &GraphTraverseRequest {
                    node: hub_id.clone(),
                    hops: 1,
                    max_nodes: 100,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (trav2_p50, trav2_p95) = time_repeated(q_runs, || {
        let _ = engine
            .traverse(
                &GraphTraverseRequest {
                    node: hub_id.clone(),
                    hops: 2,
                    max_nodes: 200,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (sp_p50, sp_p95) = time_repeated(q_runs, || {
        let _ = engine
            .shortest_path(
                &GraphShortestPathRequest {
                    from: hub_id.clone(),
                    to: target_id.clone(),
                    include_claims: false,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (deg_p50, deg_p95) = time_repeated(q_runs, || {
        let _ = engine
            .centrality(
                &GraphCentralityRequest {
                    metric: "degree".into(),
                    top_k: 20,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (pr_p50, pr_p95) = time_repeated(q_runs, || {
        let _ = engine
            .centrality(
                &GraphCentralityRequest {
                    metric: "pagerank".into(),
                    top_k: 20,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (comm_p50, comm_p95) = time_repeated(q_runs, || {
        let _ = engine
            .communities(
                &GraphCommunitiesRequest {
                    top_k: 20,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (pat_contra_p50, pat_contra_p95) = time_repeated(q_runs, || {
        let _ = engine
            .patterns(
                &GraphPatternsRequest {
                    pattern: "contradictions".into(),
                    top_k: 20,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (pat_com_p50, pat_com_p95) = time_repeated(if scale >= 50_000 { 1 } else { 3 }, || {
        let _ = engine
            .patterns(
                &GraphPatternsRequest {
                    pattern: "unlinked_comentions".into(),
                    top_k: 20,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });
    let (orph_p50, orph_p95) = time_repeated(q_runs, || {
        let _ = engine
            .orphans(
                &GraphOrphansRequest {
                    limit: 50,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
    });

    // 5. Incremental update benchmarks (1% mutation, then 5% mutation)
    let g_1pct = mutate_graph(&base_graph, 0.01, "fp-1pct");
    let t_inc1 = Instant::now();
    let rep_inc1 = engine.sync(&g_1pct, "ov-1").expect("1% sync");
    let inc1_ms = (t_inc1.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    let g_5pct = mutate_graph(&g_1pct, 0.05, "fp-5pct");
    let t_inc5 = Instant::now();
    let rep_inc5 = engine.sync(&g_5pct, "ov-1").expect("5% sync");
    let inc5_ms = (t_inc5.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    let rss_mb = ((peak_rss_bytes() as f64) / (1024.0 * 1024.0) * 100.0).round() / 100.0;

    let out = json!({
        "engine": engine_name,
        "scaleNodes": scale,
        "edgeCount": edge_count,
        "canonicalJsonBytes": canonical_json_bytes,
        "indexDiskBytes": index_disk_bytes,
        "peakRssMb": rss_mb,
        "initialSyncMode": init_report.meta.last_sync_mode,
        "initialSyncMs": init_ms,
        "coldOpenMs": cold_open_ms,
        "noopSyncMs": noop_ms,
        "inc1PctMode": rep_inc1.meta.last_sync_mode,
        "inc1PctMs": inc1_ms,
        "inc5PctMode": rep_inc5.meta.last_sync_mode,
        "inc5PctMs": inc5_ms,
        "queriesMs": {
            "schema": { "p50": schema_p50, "p95": schema_p95 },
            "traverse1Hop": { "p50": trav1_p50, "p95": trav1_p95 },
            "traverse2Hop": { "p50": trav2_p50, "p95": trav2_p95 },
            "shortestPath": { "p50": sp_p50, "p95": sp_p95 },
            "centralityDegree": { "p50": deg_p50, "p95": deg_p95 },
            "centralityPagerank": { "p50": pr_p50, "p95": pr_p95 },
            "communities": { "p50": comm_p50, "p95": comm_p95 },
            "patternsContradictions": { "p50": pat_contra_p50, "p95": pat_contra_p95 },
            "patternsUnlinkedComentions": { "p50": pat_com_p50, "p95": pat_com_p95 },
            "orphans": { "p50": orph_p50, "p95": orph_p95 },
        }
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
