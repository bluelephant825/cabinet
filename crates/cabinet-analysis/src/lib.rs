//! Cabinet unified tabular + knowledge-graph + document analysis crate.
//!
//! Designed strictly transport-independently so `cabinetd` OpenAPI routes,
//! `AiManager` chat loops, and a future `cabinet-analysis` MCP stdio server
//! share one validated analytical engine and portable `AnalysisArtifact` format.

pub mod artifact;
pub mod charts;
pub mod chat;
pub mod embeddings;
pub mod export_ipynb;
pub mod graph;
pub mod mcp;
pub mod orchestrator;
pub mod report;
pub mod retrieval;
pub mod semantic;
pub mod tabular;
pub mod xlsx;

pub use artifact::*;
pub use charts::*;
pub use chat::*;
pub use embeddings::*;
pub use export_ipynb::*;
pub use graph::*;
pub use mcp::*;
pub use orchestrator::*;
pub use report::*;
pub use retrieval::*;
pub use semantic::*;
pub use tabular::*;
pub use xlsx::*;

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;
    use tempfile::TempDir;

    use cabinet_core::db::CabinetDb;
    use cabinet_core::events::EventBus;
    use cabinet_core::search::SearchEngine;

    use crate::artifact::AnalysisCell;
    use crate::embeddings::{EmbeddingProviderSelection, EmbeddingSyncRequest};
    use crate::graph::petgraph_engine::PetgraphEngine;
    use crate::mcp::McpServerConfig;
    use crate::graph::{
        GRAPH_INDEX_SCHEMA_VERSION, GraphBudgetConfig, GraphCentralityRequest,
        GraphCommunitiesRequest, GraphEdge, GraphEngine, GraphEvidence, GraphExecutionGuard,
        GraphNode, GraphOrphansRequest, GraphPatternsRequest, GraphScopeFilter,
        GraphShortestPathRequest, GraphTraverseRequest, WikiGraph, WikiGraphStats,
    };
    use crate::orchestrator::{
        AnalysisOrchestrator, ExecuteToolRequest, PlannedStep, RunInvestigationRequest,
    };

    fn sample_graph(fp: &str) -> WikiGraph {
        WikiGraph {
            schema_version: 1,
            kind: "cabinet-wiki-graph".into(),
            cabinet_id: "test-cab".into(),
            generated_at: "2026-12-13T10:00:00Z".into(),
            job_id: "job-1".into(),
            inventory_fingerprint: fp.into(),
            stats: WikiGraphStats::default(),
            warnings: vec![],
            nodes: vec![
                GraphNode {
                    id: "page:concepts/photonics".into(),
                    node_type: "page".into(),
                    name: "Photonic Computing".into(),
                    summary: "Optical computation using silicon photonics.".into(),
                    tags: vec!["hardware".into()],
                    aliases: Some(vec!["Photonics".into()]),
                    page_path: Some("wiki/concepts/photonics.md".into()),
                    page_kind: Some("concept".into()),
                    entity_type: None,
                    entity_type_override: None,
                    category: None,
                    community: Some(0),
                    degree: Some(3),
                    provenance: Some("explicit".into()),
                    extractor: Some("frontmatter".into()),
                    confidence: Some(1.0),
                    validation_status: Some("deterministic".into()),
                    evidence: None,
                    source_id: None,
                    source_version_id: None,
                    created_at: Some("2026-01-10".into()),
                    updated_at: Some("2026-11-20".into()),
                    extracted_at: None,
                    prompt_version: None,
                },
                GraphNode {
                    id: "page:concepts/lasers".into(),
                    node_type: "page".into(),
                    name: "Integrated Lasers".into(),
                    summary: "On-chip coherent light sources.".into(),
                    tags: vec!["hardware".into()],
                    aliases: None,
                    page_path: Some("wiki/concepts/lasers.md".into()),
                    page_kind: Some("concept".into()),
                    entity_type: None,
                    entity_type_override: None,
                    category: None,
                    community: Some(0),
                    degree: Some(2),
                    provenance: Some("explicit".into()),
                    extractor: Some("frontmatter".into()),
                    confidence: Some(1.0),
                    validation_status: Some("deterministic".into()),
                    evidence: None,
                    source_id: None,
                    source_version_id: None,
                    created_at: Some("2026-02-01".into()),
                    updated_at: Some("2026-11-18".into()),
                    extracted_at: None,
                    prompt_version: None,
                },
                GraphNode {
                    id: "entity:ada".into(),
                    node_type: "entity".into(),
                    name: "Ada Researcher".into(),
                    summary: "Lead photonics researcher.".into(),
                    tags: vec![],
                    aliases: None,
                    page_path: Some("wiki/concepts/photonics.md".into()),
                    page_kind: None,
                    entity_type: Some("person".into()),
                    entity_type_override: None,
                    category: None,
                    community: Some(1),
                    degree: Some(2),
                    provenance: Some("inferred".into()),
                    extractor: Some("llm:test".into()),
                    confidence: Some(0.85),
                    validation_status: Some("quote-verified".into()),
                    evidence: Some(vec![GraphEvidence {
                        page_path: Some("wiki/concepts/photonics.md".into()),
                        source_id: None,
                        version_id: None,
                        quote: "Ada Researcher pioneered hybrid photonic interconnects.".into(),
                        start: None,
                        end: None,
                    }]),
                    source_id: None,
                    source_version_id: None,
                    created_at: None,
                    updated_at: None,
                    extracted_at: Some("2026-12-13T10:00:00Z".into()),
                    prompt_version: Some("2026-10-20.1".into()),
                },
                GraphNode {
                    id: "page:concepts/orphan".into(),
                    node_type: "page".into(),
                    name: "Unlinked Note".into(),
                    summary: "Isolated topic.".into(),
                    tags: vec![],
                    aliases: None,
                    page_path: Some("wiki/concepts/orphan.md".into()),
                    page_kind: Some("concept".into()),
                    entity_type: None,
                    entity_type_override: None,
                    category: None,
                    community: Some(2),
                    degree: Some(0),
                    provenance: Some("explicit".into()),
                    extractor: Some("frontmatter".into()),
                    confidence: Some(1.0),
                    validation_status: Some("deterministic".into()),
                    evidence: None,
                    source_id: None,
                    source_version_id: None,
                    created_at: Some("2026-03-01".into()),
                    updated_at: Some("2026-03-01".into()),
                    extracted_at: None,
                    prompt_version: None,
                },
            ],
            edges: vec![
                GraphEdge {
                    source: "page:concepts/photonics".into(),
                    target: "page:concepts/lasers".into(),
                    edge_type: "builds_on".into(),
                    direction: "forward".into(),
                    provenance: "explicit".into(),
                    extractor: "wikilink".into(),
                    confidence: 1.0,
                    description: None,
                    evidence: None,
                    validation_status: Some("deterministic".into()),
                    extracted_at: None,
                    source_date: Some("2026-11-20".into()),
                    prompt_version: None,
                },
                GraphEdge {
                    source: "entity:ada".into(),
                    target: "page:concepts/photonics".into(),
                    edge_type: "authored_by".into(),
                    direction: "forward".into(),
                    provenance: "inferred".into(),
                    extractor: "llm:test".into(),
                    confidence: 0.85,
                    description: Some("Research contribution".into()),
                    evidence: Some(vec![GraphEvidence {
                        page_path: Some("wiki/concepts/photonics.md".into()),
                        source_id: None,
                        version_id: None,
                        quote: "Ada Researcher pioneered hybrid photonic interconnects.".into(),
                        start: None,
                        end: None,
                    }]),
                    validation_status: Some("quote-verified".into()),
                    extracted_at: Some("2026-12-13T10:00:00Z".into()),
                    source_date: None,
                    prompt_version: Some("2026-10-20.1".into()),
                },
                GraphEdge {
                    source: "page:concepts/lasers".into(),
                    target: "entity:ada".into(),
                    edge_type: "contradicts".into(),
                    direction: "forward".into(),
                    provenance: "inferred".into(),
                    extractor: "llm:test".into(),
                    confidence: 0.9,
                    description: Some("Disagreement on thermal budget".into()),
                    evidence: Some(vec![GraphEvidence {
                        page_path: Some("wiki/concepts/lasers.md".into()),
                        source_id: None,
                        version_id: None,
                        quote: "Thermal drift limits laser integration below 10mW.".into(),
                        start: None,
                        end: None,
                    }]),
                    validation_status: Some("quote-verified".into()),
                    extracted_at: Some("2026-12-13T10:00:00Z".into()),
                    source_date: None,
                    prompt_version: Some("2026-10-20.1".into()),
                },
            ],
            layers: vec![],
        }
    }

    #[test]
    fn petgraph_sync_incremental_and_queries() {
        let tmp = TempDir::new().unwrap();
        let mut engine = PetgraphEngine::open(tmp.path().join("idx")).unwrap();

        let g1 = sample_graph("fp-1");
        let rep1 = engine.sync(&g1, "ov-1").unwrap();
        assert_eq!(rep1.meta.index_schema_version, GRAPH_INDEX_SCHEMA_VERSION);
        assert_eq!(rep1.meta.canonical_schema_version, 1);
        assert_eq!(rep1.meta.last_sync_mode, "full");
        assert_eq!(rep1.meta.node_count, 4);

        // No-op sync on identical fingerprint + overrides
        let rep_noop = engine.sync(&g1, "ov-1").unwrap();
        assert_eq!(rep_noop.meta.last_sync_mode, "noop");

        // Small mutation triggers incremental sync
        let mut g2 = sample_graph("fp-2");
        g2.nodes[0].summary = "Updated summary.".into();
        let rep_inc = engine.sync(&g2, "ov-1").unwrap();
        assert_eq!(rep_inc.meta.last_sync_mode, "incremental");
        assert_eq!(rep_inc.updated_nodes, 1);

        let guard = GraphExecutionGuard::default();

        let schema = engine.schema(&GraphScopeFilter::default(), &guard).unwrap();
        assert_eq!(schema.data["nodes"], 4);

        let trav = engine
            .traverse(
                &GraphTraverseRequest {
                    node: "Photonics".into(),
                    hops: 2,
                    max_nodes: 50,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert!(!trav.evidence.is_empty());

        let sp = engine
            .shortest_path(
                &GraphShortestPathRequest {
                    from: "Ada Researcher".into(),
                    to: "Integrated Lasers".into(),
                    include_claims: false,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert_eq!(sp.data["connected"], true);

        let cent = engine
            .centrality(
                &GraphCentralityRequest {
                    metric: "pagerank".into(),
                    top_k: 5,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert_eq!(cent.table.rows.len(), 4);

        let comm = engine
            .communities(
                &GraphCommunitiesRequest {
                    top_k: 5,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert!(!comm.table.rows.is_empty());

        let pat = engine
            .patterns(
                &GraphPatternsRequest {
                    pattern: "contradictions".into(),
                    top_k: 5,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert_eq!(pat.table.rows.len(), 1);

        let orph = engine
            .orphans(
                &GraphOrphansRequest {
                    limit: 10,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert_eq!(orph.table.rows.len(), 1);
    }

    #[test]
    fn phase3_embeddings_semantic_bridges_clusters_ppr_cascade_kcore_and_mcp() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path();
        fs::create_dir_all(data_dir.join("wiki/concepts")).unwrap();
        fs::write(
            data_dir.join("wiki/concepts/photonics.md"),
            "# Silicon Photonics\n\nOptical waveguides and laser modulators accelerate data center interconnects.\n",
        )
        .unwrap();
        fs::write(
            data_dir.join("wiki/concepts/optical_links.md"),
            "# Optical Interconnect Fabrics\n\nSilicon photonic laser waveguides reduce data center fabric power.\n",
        )
        .unwrap();
        fs::write(
            data_dir.join("wiki/concepts/old_benchmark.md"),
            "# Legacy Copper Benchmark\n\nEarlier copper interconnect projections later superseded.\n",
        )
        .unwrap();
        fs::write(
            data_dir.join("wiki/concepts/cost_model.md"),
            "# Cluster Cost Model\n\nDerived directly from the legacy copper benchmark projections.\n",
        )
        .unwrap();

        // Build a graph with:
        // - Component A (K4 clique -> k-core = 3): page:a1, page:a2, page:a3, page:a4 (photonics cluster)
        // - Component B (disconnected semantically-similar cluster!): page:b1 (optical_links), page:b2
        // - Component C (contradiction/supersedes cascade): page:new_study --[supersedes]--> page:old_benchmark <--[derived_from]-- page:cost_model <--[cites]-- claim:budget_claim
        // - Isolated node: page:iso (k-core = 0)
        let mk_node = |id: &str, nt: &str, name: &str, sum: &str, pp: Option<&str>, comm: i64| GraphNode {
            id: id.into(),
            node_type: nt.into(),
            name: name.into(),
            summary: sum.into(),
            tags: vec![],
            aliases: None,
            page_path: pp.map(str::to_string),
            page_kind: Some("concept".into()),
            entity_type: None,
            entity_type_override: None,
            category: None,
            community: Some(comm),
            degree: Some(2),
            provenance: Some("explicit".into()),
            extractor: Some("test".into()),
            confidence: Some(0.95),
            validation_status: None,
            evidence: None,
            source_id: None,
            source_version_id: None,
            created_at: Some("2026-12-14".into()),
            updated_at: Some("2026-12-14".into()),
            extracted_at: Some("2026-12-14T10:00:00Z".into()),
            prompt_version: None,
        };
        let mk_edge = |s: &str, t: &str, et: &str, quote: Option<&str>| GraphEdge {
            source: s.into(),
            target: t.into(),
            edge_type: et.into(),
            direction: "forward".into(),
            provenance: "explicit".into(),
            confidence: 0.92,
            description: quote.map(str::to_string),
            extractor: "test".into(),
            validation_status: None,
            evidence: quote.map(|q| {
                vec![GraphEvidence {
                    page_path: Some("wiki/concepts/old_benchmark.md".into()),
                    source_id: None,
                    version_id: None,
                    quote: q.into(),
                    start: None,
                    end: None,
                }]
            }),
            extracted_at: Some("2026-12-14T10:00:00Z".into()),
            source_date: None,
            prompt_version: None,
        };

        let mut g = WikiGraph {
            schema_version: 1,
            kind: "cabinet-wiki-graph".into(),
            cabinet_id: "phase3-cab".into(),
            generated_at: "2026-12-14T10:00:00Z".into(),
            job_id: "job-p3".into(),
            inventory_fingerprint: "fp-p3-1".into(),
            stats: WikiGraphStats::default(),
            warnings: vec![],
            nodes: vec![
                mk_node("page:a1", "page", "Silicon Photonics", "Optical waveguides and laser interconnects for data centers", Some("wiki/concepts/photonics.md"), 0),
                mk_node("page:a2", "page", "Laser Modulators", "Photonic laser modulators for silicon optical links", None, 0),
                mk_node("page:a3", "page", "Waveguide Routing", "Integrated silicon photonic waveguides on chip", None, 0),
                mk_node("page:a4", "page", "Co-Packaged Optics", "Co-packaged silicon photonics optical transceivers", None, 0),
                mk_node("page:b1", "page", "Optical Interconnect Fabrics", "Silicon photonic laser waveguides reduce data center fabric power", Some("wiki/concepts/optical_links.md"), 1),
                mk_node("page:b2", "page", "Datacenter Optical Links", "Laser waveguide silicon photonics links for AI clusters", None, 1),
                mk_node("page:new_study", "page", "2026 Optical Study", "Updated benchmark superseding legacy copper assumptions", None, 2),
                mk_node("page:old_benchmark", "page", "Legacy Copper Benchmark", "Superseded copper power projections", Some("wiki/concepts/old_benchmark.md"), 2),
                mk_node("page:cost_model", "page", "Cluster Cost Model", "Cost model derived from legacy copper benchmark", Some("wiki/concepts/cost_model.md"), 2),
                mk_node("claim:budget", "claim", "Budget Projection Claim", "Assumes copper TCO stays below $1M based on cluster cost model", None, 2),
                mk_node("page:iso", "page", "Isolated Botanical Note", "Taxonomy of alpine mosses and lichens", None, 3),
            ],
            edges: vec![
                // K4 clique on a1..a4 (all 6 edges -> core number 3)
                mk_edge("page:a1", "page:a2", "related", None),
                mk_edge("page:a1", "page:a3", "related", None),
                mk_edge("page:a1", "page:a4", "related", None),
                mk_edge("page:a2", "page:a3", "related", None),
                mk_edge("page:a2", "page:a4", "related", None),
                mk_edge("page:a3", "page:a4", "related", None),
                // Disconnected component B (only linked internally)
                mk_edge("page:b1", "page:b2", "related", None),
                // Contradiction/supersedes cascade chain
                mk_edge("page:new_study", "page:old_benchmark", "supersedes", Some("2026 measurements supersede legacy copper assumptions.")),
                mk_edge("page:cost_model", "page:old_benchmark", "derived_from", None),
                mk_edge("claim:budget", "page:cost_model", "cites", None),
            ],
            layers: vec![],
        };
        g.stats.nodes = g.nodes.len();
        g.stats.edges = g.edges.len();
        fs::write(data_dir.join("wiki/graph.json"), serde_json::to_string_pretty(&g).unwrap()).unwrap();

        let db = CabinetDb::open(data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.to_path_buf()).unwrap();
        let events = EventBus::new(64);
        let orch = AnalysisOrchestrator::new(data_dir.to_path_buf(), db, search, events);

        // 1. Privacy gate: cloud provider must be REJECTED unless allowCloudEmbeddings=true
        let cloud_err = orch
            .sync_embeddings(&EmbeddingSyncRequest {
                graph_path: "wiki/graph.json".into(),
                selection: EmbeddingProviderSelection {
                    provider_id: Some("openai-api".into()),
                    model_id: Some("text-embedding-3-small".into()),
                    allow_cloud_embeddings: false,
                    room_path: None,
                    dimensions: None,
                },
                force_rebuild: false,
                background: false,
                budget: None,
            })
            .unwrap_err();
        assert!(cloud_err.to_string().contains("blocked by default"));

        // 2. Local-first embedding sync + content-hash incremental reuse + cache version invalidation
        let sync1 = orch
            .sync_embeddings(&EmbeddingSyncRequest {
                graph_path: "wiki/graph.json".into(),
                selection: EmbeddingProviderSelection {
                    provider_id: Some("cabinet-local".into()),
                    ..Default::default()
                },
                force_rebuild: false,
                background: false,
                budget: None,
            })
            .unwrap();
        assert_eq!(sync1.state, "completed");
        assert_eq!(sync1.embedded_items, 11);
        assert_eq!(sync1.reused_items, 0);
        assert_eq!(sync1.dimensions, 384);

        // Second sync with unchanged graph reuses 100% of vectors
        let sync2 = orch
            .sync_embeddings(&EmbeddingSyncRequest {
                graph_path: "wiki/graph.json".into(),
                selection: EmbeddingProviderSelection {
                    provider_id: Some("cabinet-local".into()),
                    ..Default::default()
                },
                force_rebuild: false,
                background: false,
                budget: None,
            })
            .unwrap();
        assert_eq!(sync2.reused_items, 11);
        assert_eq!(sync2.embedded_items, 0);
        assert!(!sync2.rebuilt_from_scratch);

        // Changing 1 node invalidates only that node
        g.nodes[10].summary = "Updated moss taxonomy note".into();
        g.inventory_fingerprint = "fp-p3-2".into();
        fs::write(data_dir.join("wiki/graph.json"), serde_json::to_string_pretty(&g).unwrap()).unwrap();
        let sync3 = orch
            .sync_embeddings(&EmbeddingSyncRequest {
                graph_path: "wiki/graph.json".into(),
                selection: EmbeddingProviderSelection {
                    provider_id: Some("cabinet-local".into()),
                    ..Default::default()
                },
                force_rebuild: false,
                background: false,
                budget: None,
            })
            .unwrap();
        assert_eq!(sync3.reused_items, 10);
        assert_eq!(sync3.embedded_items, 1);

        // Changing dimensions invalidates cache spec and rebuilds cleanly
        let sync_dim = orch
            .sync_embeddings(&EmbeddingSyncRequest {
                graph_path: "wiki/graph.json".into(),
                selection: EmbeddingProviderSelection {
                    provider_id: Some("cabinet-local".into()),
                    dimensions: Some(256),
                    ..Default::default()
                },
                force_rebuild: false,
                background: false,
                budget: None,
            })
            .unwrap();
        assert!(sync_dim.rebuilt_from_scratch);
        assert_eq!(sync_dim.dimensions, 256);

        // 3. graph_semantic_bridges discovers disconnected photonic pages as hypotheses with evidence
        let bridges = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_semantic_bridges".into(),
                params: json!({
                    "graphPath": "wiki/graph.json",
                    "minSimilarity": 0.20,
                    "minGraphDistance": 3,
                    "topK": 10,
                    "embeddingSelection": { "providerId": "cabinet-local" }
                }),
                session_id: None,
                step_id: Some("s_bridges".into()),
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        let b_table = bridges.step.table.as_ref().unwrap();
        assert!(!b_table.rows.is_empty(), "Expected disconnected photonic bridge candidates");
        assert!(
            b_table
                .rows
                .iter()
                .any(|r| r.contains(&AnalysisCell::String("hypothesis_requires_review".into()))),
            "Semantic bridges must be flagged as hypotheses requiring review"
        );
        assert!(!bridges.step.evidence.is_empty(), "Bridges must carry source evidence");

        // 4. graph_semantic_clusters groups photonic nodes across disconnected structural communities
        let clusters = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_semantic_clusters".into(),
                params: json!({
                    "graphPath": "wiki/graph.json",
                    "similarityThreshold": 0.20,
                    "minClusterSize": 2,
                    "embeddingSelection": { "providerId": "cabinet-local" }
                }),
                session_id: None,
                step_id: Some("s_clusters".into()),
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        assert!(!clusters.step.table.as_ref().unwrap().rows.is_empty());

        // 5. graph_personalized_pagerank seeded from active page path
        let ppr = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_personalized_pagerank".into(),
                params: json!({
                    "graphPath": "wiki/graph.json",
                    "seedPagePath": "wiki/concepts/photonics.md",
                    "topK": 10
                }),
                session_id: None,
                step_id: Some("s_ppr".into()),
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        let ppr_rows = &ppr.step.table.as_ref().unwrap().rows;
        assert!(!ppr_rows.is_empty());
        assert_eq!(ppr_rows[0][1], AnalysisCell::String("Silicon Photonics".into()));
        assert_eq!(ppr.step.data.as_ref().unwrap()["converged"], true);

        // 6. graph_contradiction_cascade traces old_benchmark -> cost_model -> budget claim
        let cascade = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_contradiction_cascade".into(),
                params: json!({
                    "graphPath": "wiki/graph.json",
                    "maxDepth": 4,
                    "topK": 20
                }),
                session_id: None,
                step_id: Some("s_cascade".into()),
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        let c_data = cascade.step.data.as_ref().unwrap();
        assert_eq!(c_data["contestedRootCount"], 1);
        assert!(c_data["downstreamImpactedCount"].as_u64().unwrap() >= 2);
        let c_rows = &cascade.step.table.as_ref().unwrap().rows;
        assert!(c_rows.iter().any(|r| r[0] == AnalysisCell::String("Cluster Cost Model".into())));
        assert!(c_rows.iter().any(|r| r[0] == AnalysisCell::String("Budget Projection Claim".into())));
        assert!(!cascade.step.evidence.is_empty());

        // 7. graph_k_core finds exact K4 clique degeneracy k=3 and isolated k=0
        let kcore = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_k_core".into(),
                params: json!({
                    "graphPath": "wiki/graph.json",
                    "topK": 20
                }),
                session_id: None,
                step_id: Some("s_kcore".into()),
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        let k_data = kcore.step.data.as_ref().unwrap();
        assert_eq!(k_data["maxCore"], 3);
        assert_eq!(k_data["innermostCoreCount"], 4);

        // 8. MCP exposes all 23 tools including all 5 Phase 3 tools
        let mcp_cfg = McpServerConfig {
            room_path: ".".into(),
            graph_backend: None,
        };
        let mcp_req = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
        let mcp_tools = crate::mcp::handle_mcp_request(&orch, &mcp_cfg, &mcp_req).unwrap();
        let tool_names: Vec<String> = mcp_tools["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str().map(str::to_string))
            .collect();
        for expected in [
            "graph_semantic_bridges",
            "graph_semantic_clusters",
            "graph_personalized_pagerank",
            "graph_contradiction_cascade",
            "graph_k_core",
        ] {
            assert!(
                tool_names.iter().any(|n| n == expected),
                "MCP tools/list missing {expected}"
            );
        }
    }

    #[test]
    fn unified_multi_step_graph_document_and_polars_investigation() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("wiki/concepts")).unwrap();
        fs::create_dir_all(data_dir.join("datasets")).unwrap();

        fs::write(
            data_dir.join("wiki/concepts/photonics.md"),
            "---\ntitle: Photonic Computing\n---\n# Photonic Computing\n\nAda Researcher pioneered hybrid photonic interconnects with 10x lower energy.\n",
        )
        .unwrap();
        fs::write(
            data_dir.join("wiki/graph.json"),
            serde_json::to_string_pretty(&sample_graph("fp-unified")).unwrap(),
        )
        .unwrap();
        fs::write(
            data_dir.join("datasets/metrics.csv"),
            "node_id,funding_musd,year\npage:concepts/photonics,42.5,2026\npage:concepts/lasers,18.0,2026\n",
        )
        .unwrap();

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        search.rebuild_index().unwrap();
        let events = EventBus::new(64);
        let orch = AnalysisOrchestrator::new(data_dir.clone(), db, search, events);

        // Chain: 1) graph_centrality -> 2) Polars join(step:g_cent, datasets/metrics.csv) -> 3) doc_search -> 4) doc_read_excerpt
        let artifact = orch
            .run_investigation(RunInvestigationRequest {
                title: "Photonics centrality vs funding".into(),
                room_path: "".into(),
                conversation_id: Some("conv-1".into()),
                inputs: vec![],
                steps: vec![
                    PlannedStep {
                        id: Some("g_cent".into()),
                        tool: "graph_centrality".into(),
                        params: json!({ "metric": "degree", "topK": 10 }),
                    },
                    PlannedStep {
                        id: Some("joined".into()),
                        tool: "tabular_query".into(),
                        params: json!({
                            "source": { "path": "datasets/metrics.csv" },
                            "join": {
                                "rightSource": { "path": "step:g_cent" },
                                "leftOn": ["node_id"],
                                "rightOn": ["node_id"],
                                "how": "inner"
                            },
                            "sort": [{ "column": "funding_musd", "direction": "desc" }]
                        }),
                    },
                    PlannedStep {
                        id: Some("docs".into()),
                        tool: "doc_search".into(),
                        params: json!({ "query": "photonic" }),
                    },
                    PlannedStep {
                        id: Some("quote".into()),
                        tool: "doc_read_excerpt".into(),
                        params: json!({
                            "pagePath": "wiki/concepts/photonics.md",
                            "needle": "Ada Researcher"
                        }),
                    },
                ],
                visualizations: vec![],
                conclusions: vec![],
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();

        assert_eq!(artifact.steps.len(), 4);
        let joined_table = artifact.steps[1].table.as_ref().unwrap();
        assert_eq!(joined_table.total_rows, 2);
        assert!(!artifact.evidence.is_empty());

        // Path traversal is blocked fail-closed
        let escape = orch.execute_tool(ExecuteToolRequest {
            tool: "tabular_profile".into(),
            params: json!({ "source": { "path": "../../etc/passwd" } }),
            session_id: None,
            step_id: None,
            room_path: None,
            graph_backend: None,
            run_id: None,
            max_execution_ms: None,
        });
        assert!(escape.is_err());

        // Persisted session listing & reload
        let sessions = orch.list_sessions(None, 20).unwrap();
        assert_eq!(sessions.len(), 1);
        let reloaded = orch.get_session(&artifact.id).unwrap().unwrap();
        assert_eq!(reloaded.steps.len(), 4);

        // Historical graph snapshots: capture, recover, mutate, capture v2, diff
        let snaps1 = orch.list_graph_snapshots("wiki/graph.json").unwrap();
        assert_eq!(snaps1.len(), 1);
        let recovered = orch
            .recover_graph_snapshot("wiki/graph.json", &snaps1[0].snapshot_id)
            .unwrap();
        assert_eq!(recovered.nodes.len(), 4);

        let mut g2 = sample_graph("fp-unified-v2");
        g2.nodes.retain(|n| n.id != "page:concepts/orphan");
        fs::write(
            data_dir.join("wiki/graph.json"),
            serde_json::to_string_pretty(&g2).unwrap(),
        )
        .unwrap();
        orch.sync_graph(&crate::GraphSyncRequest {
            graph_path: "wiki/graph.json".into(),
            backend: None,
        })
        .unwrap();
        let snaps2 = orch.list_graph_snapshots("wiki/graph.json").unwrap();
        assert_eq!(snaps2.len(), 2);
        let diff = orch
            .diff_graph_snapshots(
                "wiki/graph.json",
                &snaps2[1].snapshot_id,
                &snaps2[0].snapshot_id,
            )
            .unwrap();
        assert_eq!(diff.removed_nodes, 1);

        // Research chat + ECharts auto-visualization + Markdown/MDX report export
        let ai_cfg = std::sync::Arc::new(cabinet_core::config::CoreConfig {
            data_dir: data_dir.clone(),
            data_parent_dir: data_dir.clone(),
            search_db_path: data_dir.join(".cabinet-search.db"),
            host: "127.0.0.1".into(),
            port: 3002,
            bearer_token: None,
            watch: false,
            static_dir: None,
        });
        let ai_mgr = cabinet_core::ai_manager::AiManager::new(
            ai_cfg,
            CabinetDb::open(&data_dir).unwrap(),
            EventBus::new(16),
        );
        let chat_res = crate::run_research_chat(
            &orch,
            &ai_mgr,
            crate::ResearchChatRequest {
                question: "Which photonics nodes are most central and what evidence supports them?".into(),
                session_id: None,
                room_path: "".into(),
                conversation_id: None,
                datasets: vec!["datasets/metrics.csv".into()],
                dataset_sheets: Default::default(),
                graph_scope: Some(GraphScopeFilter {
                    graph_path: Some("wiki/graph.json".into()),
                    subgraph_node_ids: vec![
                        "page:concepts/photonics".into(),
                        "page:concepts/lasers".into(),
                        "entity:ada".into(),
                    ],
                    ..GraphScopeFilter::default()
                }),
                active_page_path: None,
                provider_id: None,
                model_id: None,
                graph_backend: None,
            },
        )
        .unwrap();
        assert!(!chat_res.executed_steps.is_empty());
        assert!(!chat_res.artifact.visualizations.is_empty());

        let exported = orch
            .export_session_report(
                &chat_res.session_id,
                &crate::ExportReportRequest {
                    target_path: Some("reports/photonics-study.md".into()),
                    title: Some("Photonics Study".into()),
                    include_tables: true,
                    include_evidence: true,
                },
            )
            .unwrap();
        assert_eq!(exported.path, "reports/photonics-study.md");
        assert!(exported.markdown.contains("```echarts"));
        assert!(exported.markdown.contains("## Key Deterministic Findings"));
        assert!(exported.markdown.contains("## Sources & Evidence"));
        assert!(data_dir.join("reports/photonics-study.md").is_file());
    }

    #[test]
    fn mandatory_snapshots_reconstruct_effective_graph_and_entity_overrides() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("wiki")).unwrap();
        fs::create_dir_all(data_dir.join(".cabinet-state/llm-wiki/graph")).unwrap();

        fs::write(
            data_dir.join("wiki/graph.json"),
            serde_json::to_string_pretty(&sample_graph("fp-ov-1")).unwrap(),
        )
        .unwrap();

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let events = EventBus::new(16);
        let orch = AnalysisOrchestrator::new(data_dir.clone(), db, search, events);

        // Initial sync creates snapshot #1 with no overrides
        orch.sync_graph(&crate::GraphSyncRequest {
            graph_path: "wiki/graph.json".into(),
            backend: None,
        })
        .unwrap();
        let snaps1 = orch.list_graph_snapshots("wiki/graph.json").unwrap();
        assert_eq!(snaps1.len(), 1);
        assert_eq!(snaps1[0].override_count, 0);

        // Mutate ONLY entity overrides (same inventoryFingerprint!) -> mandatory snapshot #2
        fs::write(
            data_dir.join(".cabinet-state/llm-wiki/graph/entity-types.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "cabinetId": "test-cab",
                "overrides": [
                    { "nodeId": "entity:ada", "name": "Ada Researcher", "entityType": "organization" }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        orch.sync_graph(&crate::GraphSyncRequest {
            graph_path: "wiki/graph.json".into(),
            backend: None,
        })
        .unwrap();
        let snaps2 = orch.list_graph_snapshots("wiki/graph.json").unwrap();
        assert_eq!(snaps2.len(), 2);
        assert_eq!(snaps2[0].override_count, 1);

        // Independently recover both the effective graph AND the exact entity override list
        let recovered = orch
            .recover_graph_snapshot_full("wiki/graph.json", &snaps2[0].snapshot_id)
            .unwrap();
        assert_eq!(recovered.entity_overrides.len(), 1);
        assert_eq!(recovered.entity_overrides[0].node_id, "entity:ada");
        assert_eq!(recovered.entity_overrides[0].entity_type, "organization");
        let ada = recovered
            .graph
            .nodes
            .iter()
            .find(|n| n.id == "entity:ada")
            .unwrap();
        assert_eq!(ada.entity_type_override.as_deref(), Some("organization"));
        assert_eq!(ada.validation_status.as_deref(), Some("user-override"));

        let diff = orch
            .diff_graph_snapshots(
                "wiki/graph.json",
                &snaps2[1].snapshot_id,
                &snaps2[0].snapshot_id,
            )
            .unwrap();
        assert!(diff.overrides_changed);
        assert_eq!(diff.updated_nodes, 1);
    }

    #[test]
    fn bidirectional_bfs_and_graph_resource_budgets_enforced() {
        let tmp = TempDir::new().unwrap();
        let mut engine = PetgraphEngine::open(tmp.path().join("idx")).unwrap();
        let g = sample_graph("fp-budget");
        engine.sync(&g, "none").unwrap();

        // 0-hop self path
        let guard = GraphExecutionGuard::default();
        let self_sp = engine
            .shortest_path(
                &GraphShortestPathRequest {
                    from: "page:concepts/photonics".into(),
                    to: "page:concepts/photonics".into(),
                    include_claims: false,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert_eq!(self_sp.data["connected"], true);
        assert_eq!(self_sp.data["hops"].as_array().unwrap().len(), 0);

        // Cooperative cancellation halts query cleanly
        let cancel_guard = GraphExecutionGuard::default();
        cancel_guard.cancel();
        let cancelled = engine.centrality(
            &GraphCentralityRequest {
                metric: "betweenness".into(),
                top_k: 5,
                scope: GraphScopeFilter::default(),
            },
            &cancel_guard,
        );
        assert!(cancelled.is_err());
        assert!(cancelled.err().unwrap().to_string().contains("cancelled"));

        // Explicit betweenness node cap rejects oversized scopes
        let mut strict_cfg = GraphBudgetConfig::default();
        strict_cfg.betweenness_max_nodes = 10; // clamped min is 10
        let strict_guard = GraphExecutionGuard::new(
            strict_cfg,
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        );
        // 4 nodes passes; verify pivot calculation rejects >10 nodes
        assert!(strict_guard.betweenness_pivots(4, 3).is_ok());
        assert!(strict_guard.betweenness_pivots(25, 100).is_err());

        // Memory budget rejects excessive allocation requests
        assert!(strict_guard.check_memory(usize::MAX, "test_op").is_err());

        // Visited node budget enforces cap
        assert!(strict_guard.check_visited(strict_guard.config.max_visited_nodes + 1, "bfs").is_err());
    }

    #[test]
    fn snapshot_retention_baseline_safe_pruning_and_sha256_vector() {
        // Verify FIPS 180-4 SHA-256 matches NIST test vector for "abc"
        assert_eq!(
            crate::export_ipynb::sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        let tmp = TempDir::new().unwrap();
        let store = crate::graph::snapshots::GraphSnapshotStore::with_policy(
            tmp.path(),
            crate::graph::snapshots::SnapshotRetentionPolicy {
                max_snapshots: 2,
                max_total_bytes: 1, // Deliberately tiny byte cap: safe pruning must NEVER remove the last valid snapshot
            },
        );
        let g1 = sample_graph("fp-ret-1");
        let s1 = store.capture_if_changed(&g1, "ov-1", &[]).unwrap().unwrap();
        assert!(s1.is_baseline);

        let g2 = sample_graph("fp-ret-2");
        let s2 = store.capture_if_changed(&g2, "ov-1", &[]).unwrap().unwrap();
        assert!(!s2.is_baseline);

        let remaining = store.list(&g1.cabinet_id).unwrap();
        // Safe pruning enforced tiny byte limit while strictly retaining the last valid recoverable snapshot
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].snapshot_id, s2.snapshot_id);
        let recovered = store.recover_full(&g1.cabinet_id, &s2.snapshot_id).unwrap();
        assert_eq!(recovered.graph.inventory_fingerprint, "fp-ret-2");

        // Now verify pinned snapshot protection: pin s2 and add s3 -> BOTH s2 (pinned) and s3 (latest) survive pruning!
        let mut pinned = std::collections::HashSet::new();
        pinned.insert(s2.snapshot_id.clone());
        let g3 = sample_graph("fp-ret-3");
        let s3 = store
            .capture_if_changed_with_pinned(&g3, "ov-1", &[], &pinned)
            .unwrap()
            .unwrap();
        let after_pinned = store.list(&g1.cabinet_id).unwrap();
        assert_eq!(after_pinned.len(), 2);
        assert!(after_pinned.iter().any(|e| e.snapshot_id == s2.snapshot_id));
        assert!(after_pinned.iter().any(|e| e.snapshot_id == s3.snapshot_id));
    }

    #[test]
    fn phase2_reproducible_ipynb_export_and_drift_detection() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("wiki")).unwrap();
        fs::create_dir_all(data_dir.join("datasets")).unwrap();
        fs::write(
            data_dir.join("wiki/graph.json"),
            serde_json::to_string_pretty(&sample_graph("fp-nb-1")).unwrap(),
        )
        .unwrap();
        fs::write(
            data_dir.join("datasets/funding.csv"),
            "node_id,amount\npage:concepts/photonics,42.5\npage:concepts/lasers,18.0\n",
        )
        .unwrap();

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let events = EventBus::new(16);
        let orch = AnalysisOrchestrator::new(data_dir.clone(), db, search, events);

        let artifact = orch
            .run_investigation(RunInvestigationRequest {
                title: "Reproducible Photonics Study".into(),
                room_path: "".into(),
                conversation_id: None,
                inputs: vec![],
                steps: vec![
                    PlannedStep {
                        id: Some("prof".into()),
                        tool: "tabular_profile".into(),
                        params: json!({ "source": { "path": "datasets/funding.csv" } }),
                    },
                    PlannedStep {
                        id: Some("cent".into()),
                        tool: "graph_centrality".into(),
                        params: json!({ "metric": "pagerank", "topK": 10 }),
                    },
                ],
                visualizations: vec![],
                conclusions: vec![],
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();

        let exported = orch
            .export_session_notebook(
                &artifact.id,
                &crate::ExportNotebookRequest {
                    target_path: Some("notebooks/photonics.ipynb".into()),
                    title: None,
                    preserve_inputs: true,
                },
            )
            .unwrap();
        assert_eq!(exported.path, "notebooks/photonics.ipynb");
        assert!(exported.cell_count >= 5);
        assert_eq!(exported.provenance.inputs.len(), 2);
        assert!(exported.provenance.inputs.iter().any(|i| i.snapshot_id.is_some()));
        assert!(exported.provenance.inputs.iter().all(|i| i.preserved_path.is_some()));

        // Immediately after export: zero drift
        let drift0 = orch.check_notebook_drift("notebooks/photonics.ipynb").unwrap();
        assert!(drift0.is_cabinet_analysis_notebook);
        assert!(!drift0.drifted);
        assert!(drift0.can_reproduce_from_preserved);

        // Mutate the live CSV dataset -> drift MUST be detected while preserved versions stay available
        fs::write(
            data_dir.join("datasets/funding.csv"),
            "node_id,amount\npage:concepts/photonics,99.9\npage:concepts/lasers,18.0\n",
        )
        .unwrap();
        let drift1 = orch.check_notebook_drift("notebooks/photonics.ipynb").unwrap();
        assert!(drift1.drifted);
        assert!(drift1.can_reproduce_from_preserved);
        assert!(drift1
            .inputs
            .iter()
            .any(|i| i.path == "datasets/funding.csv" && i.status == "modified" && i.preserved_available));
    }

    #[test]
    fn phase2_temporal_compare_link_prediction_and_tabular_anomalies() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("wiki")).unwrap();
        fs::create_dir_all(data_dir.join("datasets")).unwrap();

        // Graph where `page:concepts/lasers` and `entity:beta` share 2 neighbors (`photonics` & `ada`) without a direct edge
        let mut g = sample_graph("fp-p2-1");
        g.nodes.push(GraphNode {
            id: "entity:beta".into(),
            node_type: "entity".into(),
            name: "Beta Optics".into(),
            summary: "Photonic foundry partner.".into(),
            tags: vec![],
            aliases: None,
            page_path: Some("wiki/concepts/photonics.md".into()),
            page_kind: None,
            entity_type: Some("organization".into()),
            entity_type_override: None,
            category: None,
            community: Some(1),
            degree: Some(2),
            provenance: Some("explicit".into()),
            extractor: Some("frontmatter".into()),
            confidence: Some(1.0),
            validation_status: Some("deterministic".into()),
            evidence: None,
            source_id: None,
            source_version_id: None,
            created_at: Some("2026-04-12".into()),
            updated_at: Some("2026-12-01".into()),
            extracted_at: None,
            prompt_version: None,
        });
        g.edges.push(GraphEdge {
            source: "entity:beta".into(),
            target: "page:concepts/photonics".into(),
            edge_type: "related".into(),
            direction: "forward".into(),
            provenance: "explicit".into(),
            extractor: "wikilink".into(),
            confidence: 1.0,
            description: None,
            evidence: None,
            validation_status: Some("deterministic".into()),
            extracted_at: None,
            source_date: Some("2026-12-01".into()),
            prompt_version: None,
        });
        g.edges.push(GraphEdge {
            source: "entity:beta".into(),
            target: "entity:ada".into(),
            edge_type: "related".into(),
            direction: "forward".into(),
            provenance: "explicit".into(),
            extractor: "wikilink".into(),
            confidence: 1.0,
            description: None,
            evidence: None,
            validation_status: Some("deterministic".into()),
            extracted_at: None,
            source_date: Some("2026-12-01".into()),
            prompt_version: None,
        });

        fs::write(
            data_dir.join("wiki/graph.json"),
            serde_json::to_string_pretty(&g).unwrap(),
        )
        .unwrap();
        fs::write(
            data_dir.join("datasets/latency.csv"),
            "day,ms\n2026-01-01,10.1\n2026-01-02,10.4\n2026-01-03,9.9\n2026-01-04,10.2\n2026-01-05,10.0\n2026-01-06,85.0\n2026-01-07,10.3\n",
        )
        .unwrap();

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let events = EventBus::new(16);
        let orch = AnalysisOrchestrator::new(data_dir.clone(), db, search, events);

        // 1. Link prediction finds missing link between `entity:beta` and `page:concepts/lasers`
        let links = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_link_candidates".into(),
                params: json!({ "method": "combined", "minShared": 2, "topK": 10 }),
                session_id: None,
                step_id: None,
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        assert!(links.step.table.as_ref().unwrap().total_rows >= 1);

        // 2. Temporal analysis produces monthly timeline buckets
        let temp = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_temporal_analysis".into(),
                params: json!({ "bucket": "month", "includeSnapshots": true }),
                session_id: None,
                step_id: None,
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        assert!(temp.step.table.as_ref().unwrap().total_rows >= 2);

        // 3. Community comparison works on communities 0 vs 1
        let cmp_comm = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_compare".into(),
                params: json!({ "mode": "communities", "communityA": 0, "communityB": 1 }),
                session_id: None,
                step_id: None,
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        assert_eq!(cmp_comm.step.table.as_ref().unwrap().total_rows, 6);

        // 4. Snapshot comparison works after mutating graph
        g.inventory_fingerprint = "fp-p2-2".into();
        g.nodes.retain(|n| n.id != "page:concepts/orphan");
        fs::write(
            data_dir.join("wiki/graph.json"),
            serde_json::to_string_pretty(&g).unwrap(),
        )
        .unwrap();
        let cmp_snap = orch
            .execute_tool(ExecuteToolRequest {
                tool: "graph_compare".into(),
                params: json!({ "mode": "snapshots" }),
                session_id: None,
                step_id: None,
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        assert_eq!(cmp_snap.step.data.as_ref().unwrap()["diff"]["removedNodes"], 1);

        // 5. Tabular anomaly detection catches 85.0 spike via modified_zscore
        let anom = orch
            .execute_tool(ExecuteToolRequest {
                tool: "tabular_anomalies".into(),
                params: json!({
                    "source": { "path": "datasets/latency.csv" },
                    "column": "ms",
                    "labelColumn": "day",
                    "method": "modified_zscore"
                }),
                session_id: None,
                step_id: None,
                room_path: None,
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        assert_eq!(anom.step.table.as_ref().unwrap().total_rows, 1);
    }

    #[test]
    fn phase2_mcp_stdio_room_confinement_and_readonly() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("study/datasets")).unwrap();
        fs::create_dir_all(data_dir.join("secret")).unwrap();
        fs::write(
            data_dir.join("study/datasets/nums.csv"),
            "k,v\na,1\nb,2\n",
        )
        .unwrap();
        fs::write(data_dir.join("secret/private.csv"), "k,v\nx,999\n").unwrap();

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let events = EventBus::new(16);
        let orch = AnalysisOrchestrator::new(data_dir, db, search, events);
        let cfg = crate::mcp::McpServerConfig {
            room_path: "study".into(),
            graph_backend: None,
        };

        let input = [
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }).to_string(),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }).to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "tabular_profile",
                    "arguments": { "source": { "path": "datasets/nums.csv" } }
                }
            })
            .to_string(),
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "tabular_profile",
                    "arguments": { "source": { "path": "../secret/private.csv" } }
                }
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";

        let mut out_buf: Vec<u8> = Vec::new();
        crate::mcp::serve_mcp_stdio(&orch, &cfg, input.as_bytes(), &mut out_buf).unwrap();
        let lines: Vec<serde_json::Value> = String::from_utf8(out_buf)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0]["result"]["serverInfo"]["name"], "cabinet-analysis");
        assert_eq!(lines[1]["result"]["tools"].as_array().unwrap().len(), 23);
        assert_eq!(lines[2]["result"]["isError"], false);
        assert_eq!(lines[3]["result"]["isError"], true);
    }

    #[test]
    fn research_chat_preserves_question_avoids_unauthorized_and_produces_readable_report() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("wiki/concepts")).unwrap();

        // Write real markdown source pages so automatic excerpt retrieval grounds top central nodes
        fs::write(
            data_dir.join("wiki/concepts/photonics.md"),
            "# Photonics\n\nIntegrated silicon photonics interconnects reduce datacenter optical power draw by 40%.\n",
        )
        .unwrap();
        fs::write(
            data_dir.join("wiki/concepts/lasers.md"),
            "# Lasers\n\nCoherent laser arrays drive high-bandwidth optical links across photonics racks.\n",
        )
        .unwrap();

        // Add a high-in-degree taxonomy topic node (`Organization`) to ensure PageRank on concepts
        // prioritizes actual pages/entities instead of generic taxonomy buckets.
        let mut g = sample_graph("fp-chat-ux-1");
        g.nodes.push(GraphNode {
            id: "topic:organization".into(),
            node_type: "topic".into(),
            name: "Organization".into(),
            summary: "Generic taxonomy tag.".into(),
            tags: vec![],
            aliases: None,
            page_path: None,
            page_kind: None,
            entity_type: None,
            entity_type_override: None,
            category: None,
            community: Some(0),
            degree: Some(3),
            provenance: Some("explicit".into()),
            extractor: Some("tag".into()),
            confidence: Some(1.0),
            validation_status: Some("deterministic".into()),
            evidence: None,
            source_id: None,
            source_version_id: None,
            created_at: None,
            updated_at: None,
            extracted_at: None,
            prompt_version: None,
        });
        for src in ["page:concepts/photonics", "page:concepts/lasers", "entity:ada"] {
            g.edges.push(GraphEdge {
                source: src.into(),
                target: "topic:organization".into(),
                edge_type: "tagged_with".into(),
                direction: "forward".into(),
                provenance: "explicit".into(),
                extractor: "tag".into(),
                confidence: 1.0,
                description: None,
                evidence: None,
                validation_status: Some("deterministic".into()),
                extracted_at: None,
                source_date: None,
                prompt_version: None,
            });
        }
        fs::write(
            data_dir.join("wiki/graph.json"),
            serde_json::to_string_pretty(&g).unwrap(),
        )
        .unwrap();

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let events = EventBus::new(16);
        let orch = AnalysisOrchestrator::new(data_dir.clone(), db.clone(), search, events.clone());
        let cfg = std::sync::Arc::new(cabinet_core::config::CoreConfig {
            data_dir: data_dir.clone(),
            data_parent_dir: data_dir.clone(),
            search_db_path: data_dir.join(".cabinet-state/search-index.db"),
            bearer_token: None,
            host: "127.0.0.1".into(),
            port: 0,
            watch: false,
            static_dir: None,
        });
        let ai_manager = cabinet_core::ai_manager::AiManager::new(cfg, db, events);

        // 1. Clean title never chops mid-word; 82-char question stays 100% intact
        let exact_q =
            "Which concepts are most central in this selection and what evidence supports them?";
        assert_eq!(crate::chat::make_clean_title(exact_q), exact_q);
        let long_q = "Compare how photonics manufacturing supply chains, coherent laser architectures, and enterprise AI infrastructure adoption have evolved across every room over the last two years";
        let clean_long = crate::chat::make_clean_title(long_q);
        assert!(clean_long.ends_with('…'));
        assert!(clean_long.chars().count() <= 96);

        // 2. Unconfigured HTTP API providers must NEVER be auto-selected (prevents 401 unauthorized)
        assert!(
            crate::chat::find_default_gateway_model(&ai_manager).is_none()
                || ai_manager
                    .get_catalog(false)
                    .unwrap()
                    .providers
                    .iter()
                    .any(|p| p.enabled && (p.configured || p.reachable))
        );

        // 3. Deterministic planner picks `pagerank` (not `support_ratio`) on substantive nodes and skips bogus 0-hit FTS5 queries
        let req = crate::ResearchChatRequest {
            question: exact_q.into(),
            session_id: None,
            room_path: String::new(),
            conversation_id: None,
            datasets: vec![],
            dataset_sheets: Default::default(),
            graph_scope: Some(GraphScopeFilter {
                graph_path: Some("wiki/graph.json".into()),
                ..Default::default()
            }),
            active_page_path: None,
            provider_id: None,
            model_id: None,
            graph_backend: None,
        };
        let planned = crate::chat::build_deterministic_plan(&req, true);
        let cent = planned
            .iter()
            .find(|s| s.tool == "graph_centrality")
            .expect("planned centrality");
        assert_eq!(cent.params["metric"], "pagerank");
        assert_eq!(cent.params["nodeTypes"], json!(["page", "entity", "claim"]));
        assert!(
            !planned.iter().any(|s| s.tool == "doc_search"),
            "generic analysis meta-words should not trigger bogus doc_search"
        );

        // 4. Full chat run preserves untruncated question, avoids `unauthorized` error, retrieves excerpts, and exports a readable report
        let resp = crate::run_research_chat(&orch, &ai_manager, req).unwrap();
        assert_eq!(resp.artifact.title, exact_q);
        assert_eq!(resp.artifact.question.as_deref(), Some(exact_q));
        assert_eq!(resp.artifact.prompts, vec![exact_q.to_string()]);
        if let Some(ref notice) = resp.ai_notice {
            assert!(
                !notice.to_ascii_lowercase().contains("unauthorized"),
                "must never surface raw HTTP gateway unauthorized error: {notice}"
            );
        }
        assert!(
            resp.executed_steps
                .iter()
                .any(|s| s.tool == "doc_read_excerpt"),
            "should automatically read verbatim excerpts for top central pages"
        );
        // Ensure `Organization` taxonomy tag was NOT ranked #1
        let cent_step = resp
            .executed_steps
            .iter()
            .find(|s| s.tool == "graph_centrality")
            .unwrap();
        let top_name = cent_step.data.as_ref().unwrap()["ranked"][0]["name"]
            .as_str()
            .unwrap();
        assert_ne!(top_name, "Organization");

        let report_md = crate::render_markdown_report(&resp.artifact, None, true, true);
        assert!(report_md.contains(&format!("# {exact_q}")));
        assert!(report_md.contains(&format!("> **Research Question:** {exact_q}")));
        assert!(report_md.contains("## Executive Summary"));
        assert!(
            !report_md.contains("ev:node:"),
            "Markdown report must not leak raw ev:node: machine IDs"
        );
        assert!(
            !report_md.contains("[graph_structure]"),
            "Markdown report must use human-readable section/category labels"
        );
        assert!(
            !report_md.contains("matched 0 pages"),
            "Markdown report must omit empty 0-hit document searches"
        );
        assert!(
            report_md.contains("silicon photonics") || report_md.contains("Coherent laser"),
            "Markdown report should include verbatim supporting source excerpts"
        );
    }

    fn write_test_ooxml_workbook(path: &std::path::Path, include_vba: bool) {
        use std::io::Write;
        let file = fs::File::create(path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();

        let content_types = r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#;
        zw.start_file("[Content_Types].xml", opts).unwrap();
        zw.write_all(content_types.as_bytes()).unwrap();

        let root_rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#;
        zw.start_file("_rels/.rels", opts).unwrap();
        zw.write_all(root_rels.as_bytes()).unwrap();

        let workbook_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Q1" sheetId="1" r:id="rId1"/>
    <sheet name="Q2" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"#;
        zw.start_file("xl/workbook.xml", opts).unwrap();
        zw.write_all(workbook_xml.as_bytes()).unwrap();

        let wb_rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"#;
        zw.start_file("xl/_rels/workbook.xml.rels", opts).unwrap();
        zw.write_all(wb_rels.as_bytes()).unwrap();

        // Sheet1 ("Q1"): integer units, float revenue, cached formula total, uncached formula, Excel #DIV/0! error, boolean active flag
        let sheet1_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:E4"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Region</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Units</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Revenue</t></is></c>
      <c r="D1" t="inlineStr"><is><t>Computed</t></is></c>
      <c r="E1" t="inlineStr"><is><t>Active</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>North</t></is></c>
      <c r="B2"><v>10</v></c>
      <c r="C2"><v>125.5</v></c>
      <c r="D2"><f>B2*C2</f><v>1255</v></c>
      <c r="E2" t="b"><v>1</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>South</t></is></c>
      <c r="B3"><v>20</v></c>
      <c r="C3" t="e"><v>#DIV/0!</v></c>
      <c r="D3"><f>B3*2</f></c>
      <c r="E3" t="b"><v>0</v></c>
    </row>
    <row r="4">
      <c r="A4" t="inlineStr"><is><t>West</t></is></c>
      <c r="B4"><v>15</v></c>
      <c r="C4"><v>200.25</v></c>
      <c r="D4"><f>B4*C4</f><v>3003.75</v></c>
      <c r="E4" t="b"><v>1</v></c>
    </row>
  </sheetData>
</worksheet>"#;
        zw.start_file("xl/worksheets/sheet1.xml", opts).unwrap();
        zw.write_all(sheet1_xml.as_bytes()).unwrap();

        // Sheet2 ("Q2"): additional rows for multi-sheet ingestion
        let sheet2_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:C3"/>
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Region</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Units</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Revenue</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>North</t></is></c>
      <c r="B2"><v>30</v></c>
      <c r="C2"><v>410.0</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>East</t></is></c>
      <c r="B3"><v>25</v></c>
      <c r="C3"><v>320.5</v></c>
    </row>
  </sheetData>
</worksheet>"#;
        zw.start_file("xl/worksheets/sheet2.xml", opts).unwrap();
        zw.write_all(sheet2_xml.as_bytes()).unwrap();

        if include_vba {
            zw.start_file("xl/vbaProject.bin", opts).unwrap();
            zw.write_all(b"DUMMY_VBA_MACRO_PAYLOAD_NEVER_EXECUTED").unwrap();
        }
        zw.finish().unwrap();
    }

    #[test]
    fn step2_xlsx_and_xlsm_multisheet_formulas_errors_and_no_macros() {
        // Skip only if xlsx-sidecar is genuinely absent in a minimal CI container
        if cabinet_core::documents::find_xlsx_binary().is_none() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("finance")).unwrap();

        write_test_ooxml_workbook(&data_dir.join("finance/sales.xlsm"), true);

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let events = EventBus::new(16);
        let orch = AnalysisOrchestrator::new(data_dir.clone(), db, search, events);

        // 1. Metadata inspection detects sheets + macro project without executing macros
        let info = orch.inspect_xlsx_workbook("finance/sales.xlsm").unwrap();
        assert!(info.is_macro_enabled);
        assert!(info.has_vba_project);
        assert_eq!(info.sheets.len(), 2);
        assert_eq!(info.sheets[0].name, "Q1");
        assert_eq!(info.sheets[1].name, "Q2");
        assert!(info.caveats.iter().any(|c| c.contains("macros are never executed")));

        // 2. Single-sheet tabular_profile infers types, reads cached formulas, coerces #DIV/0! & uncached formulas to null
        let prof_q1 = orch
            .execute_tool(ExecuteToolRequest {
                tool: "tabular_profile".into(),
                params: json!({
                    "source": { "path": "finance/sales.xlsm", "sheet": "Q1" },
                    "sampleRows": 10
                }),
                session_id: None,
                step_id: Some("xlsm_q1".into()),
                room_path: Some("finance".into()),
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        assert_eq!(prof_q1.step.data.as_ref().unwrap()["rowCount"], 3);
        assert_eq!(prof_q1.step.data.as_ref().unwrap()["columnCount"], 5);
        assert_eq!(prof_q1.step.data.as_ref().unwrap()["workbook"]["formulaCachedCount"], 2);
        assert_eq!(prof_q1.step.data.as_ref().unwrap()["workbook"]["formulaUncachedCount"], 1);
        assert_eq!(prof_q1.step.data.as_ref().unwrap()["workbook"]["errorCellCount"], 1);
        assert!(prof_q1.step.caveats.iter().any(|c| c.contains("never executed")));
        assert!(prof_q1.step.caveats.iter().any(|c| c.contains("cached values")));
        assert!(prof_q1.step.caveats.iter().any(|c| c.contains("no cached value")));
        assert!(prof_q1.step.caveats.iter().any(|c| c.contains("Excel error cell")));

        // Verify inferred Polars dtypes (Units -> i64, Revenue -> f64, Active -> bool, Region -> str)
        let cols = prof_q1.step.data.as_ref().unwrap()["columns"].as_array().unwrap();
        let dtype_of = |name: &str| {
            cols.iter()
                .find(|c| c["name"] == name)
                .and_then(|c| c["dtype"].as_str())
                .unwrap_or("")
        };
        assert_eq!(dtype_of("Region"), "str");
        assert_eq!(dtype_of("Units"), "i64");
        assert_eq!(dtype_of("Revenue"), "f64");
        assert_eq!(dtype_of("Active"), "bool");

        // 3. Multi-sheet Polars aggregation across Q1 + Q2 adds `_sheet` column and sums Units cleanly
        let query_multi = orch
            .execute_tool(ExecuteToolRequest {
                tool: "tabular_query".into(),
                params: json!({
                    "source": { "path": "finance/sales.xlsm", "sheets": ["Q1", "Q2"] },
                    "groupBy": ["_sheet"],
                    "aggregates": [
                        { "op": "sum", "column": "Units", "as": "total_units" },
                        { "op": "count", "as": "rows" }
                    ],
                    "sort": [{ "column": "_sheet", "direction": "asc" }]
                }),
                session_id: None,
                step_id: Some("xlsm_multi".into()),
                room_path: Some("finance".into()),
                graph_backend: None,
                run_id: None,
                max_execution_ms: None,
            })
            .unwrap();
        let tbl = query_multi.step.table.as_ref().unwrap();
        assert_eq!(tbl.rows.len(), 2);
        // Q1: 10 + 20 + 15 = 45; Q2: 30 + 25 = 55
        assert_eq!(tbl.rows[0][0], crate::AnalysisCell::String("Q1".into()));
        assert_eq!(tbl.rows[0][1], crate::AnalysisCell::Int(45));
        assert_eq!(tbl.rows[1][0], crate::AnalysisCell::String("Q2".into()));
        assert_eq!(tbl.rows[1][1], crate::AnalysisCell::Int(55));
    }

    #[test]
    fn step2_save_chart_to_page_and_chart_editor_update() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().to_path_buf();
        fs::create_dir_all(data_dir.join("research")).unwrap();
        fs::write(
            data_dir.join("research/notes.md"),
            "# Research Notes\n\nInitial findings before chart insertion.\n",
        )
        .unwrap();

        let db = CabinetDb::open(&data_dir).unwrap();
        let search = SearchEngine::open_in_memory(data_dir.clone()).unwrap();
        let events = EventBus::new(16);
        let orch = AnalysisOrchestrator::new(data_dir.clone(), db, search, events);

        let mut art = crate::AnalysisArtifact::new(
            "research".into(),
            "Q1 Revenue Analysis".into(),
            None,
            vec![crate::AnalysisInput {
                kind: "dataset".into(),
                path: "research/sales.csv".into(),
                format: Some("csv".into()),
                fingerprint: None,
                content_hash: Some("abcdef1234567890".into()),
                snapshot_id: None,
                overrides_hash: None,
                preserved_path: None,
                subgraph_node_ids: vec![],
            }],
        );
        art.question = Some("How does revenue vary by region?".into());
        art.visualizations.push(crate::AnalysisVisualization {
            id: "viz_1".into(),
            title: "Revenue by Region".into(),
            chart_type: "bar".into(),
            source_step_id: None,
            echarts_option: Some(json!({
                "version": 1,
                "type": "bar",
                "title": "Revenue by Region",
                "data": { "categories": ["North", "South"], "series": [{ "name": "Revenue", "values": [125, 200] }] }
            })),
            bindings: None,
        });
        orch.save_artifact(&art).unwrap();

        // 1. Refine visualization via Chart Editor handoff endpoint
        let updated = orch
            .update_session_visualization(
                &art.id,
                "viz_1",
                &crate::UpdateVisualizationRequest {
                    echarts_option: json!({
                        "version": 1,
                        "type": "line",
                        "title": "Refined Revenue Trend",
                        "data": { "categories": ["North", "South"], "series": [{ "name": "Revenue", "values": [125, 200] }] }
                    }),
                    title: None,
                    chart_type: None,
                },
            )
            .unwrap();
        assert_eq!(updated.title, "Refined Revenue Trend");
        assert_eq!(updated.chart_type, "line");

        // 2. Save refined chart into a brand-new Cabinet page with provenance
        let created = orch
            .save_session_chart_to_page(
                &art.id,
                &crate::SaveChartToPageRequest {
                    visualization_id: Some("viz_1".into()),
                    chart_spec: None,
                    target_path: Some("research/charts/revenue-trend.md".into()),
                    mode: "create".into(),
                    heading: None,
                },
            )
            .unwrap();
        assert_eq!(created.path, "research/charts/revenue-trend.md");
        let new_md = fs::read_to_string(data_dir.join(&created.path)).unwrap();
        assert!(new_md.contains("```echarts"));
        assert!(new_md.contains("\"type\": \"line\""));
        assert!(new_md.contains("Refined Revenue Trend"));
        assert!(new_md.contains(&art.id));
        assert!(new_md.contains("How does revenue vary by region?"));
        assert!(new_md.contains("abcdef123456"));

        // 3. Append chart into an existing page preserving original prose
        let appended = orch
            .save_session_chart_to_page(
                &art.id,
                &crate::SaveChartToPageRequest {
                    visualization_id: Some("viz_1".into()),
                    chart_spec: None,
                    target_path: Some("research/notes.md".into()),
                    mode: "append".into(),
                    heading: Some("Embedded Regional Chart".into()),
                },
            )
            .unwrap();
        assert_eq!(appended.mode, "append");
        let appended_md = fs::read_to_string(data_dir.join("research/notes.md")).unwrap();
        assert!(appended_md.contains("Initial findings before chart insertion."));
        assert!(appended_md.contains("## Embedded Regional Chart"));
        assert!(appended_md.contains("```echarts"));
        assert!(appended_md.contains(&art.id));

        // 4. Reject path traversal
        let bad = orch.save_session_chart_to_page(
            &art.id,
            &crate::SaveChartToPageRequest {
                visualization_id: Some("viz_1".into()),
                chart_spec: None,
                target_path: Some("../escape.md".into()),
                mode: "create".into(),
                heading: None,
            },
        );
        assert!(bad.is_err());
    }

    #[cfg(feature = "ladybug")]
    #[test]
    fn ladybug_sync_incremental_and_queries() {
        use crate::graph::ladybug_engine::LadybugEngine;

        let tmp = TempDir::new().unwrap();
        let mut engine = LadybugEngine::open(tmp.path().join("lb")).unwrap();
        let guard = GraphExecutionGuard::default();

        let g1 = sample_graph("fp-lb-1");
        let rep1 = engine.sync(&g1, "ov-1").unwrap();
        assert_eq!(rep1.meta.backend, "ladybug");
        assert_eq!(rep1.meta.last_sync_mode, "full");

        let rep_noop = engine.sync(&g1, "ov-1").unwrap();
        assert_eq!(rep_noop.meta.last_sync_mode, "noop");

        let mut g2 = sample_graph("fp-lb-2");
        g2.nodes[0].summary = "Updated via incremental tx".into();
        let rep_inc = engine.sync(&g2, "ov-1").unwrap();
        assert_eq!(rep_inc.meta.last_sync_mode, "incremental");

        let schema = engine.schema(&GraphScopeFilter::default(), &guard).unwrap();
        assert_eq!(schema.data["nodes"], 4);

        let sp = engine
            .shortest_path(
                &GraphShortestPathRequest {
                    from: "entity:ada".into(),
                    to: "page:concepts/lasers".into(),
                    include_claims: false,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert_eq!(sp.data["connected"], true);

        let orph = engine
            .orphans(
                &GraphOrphansRequest {
                    limit: 10,
                    scope: GraphScopeFilter::default(),
                },
                &guard,
            )
            .unwrap();
        assert_eq!(orph.table.rows.len(), 1);
    }
}
