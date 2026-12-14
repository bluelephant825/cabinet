---
name: research-analysis
description: >-
  Conduct multi-step AI Research and Knowledge Analysis in Cabinet across
  structured datasets (Polars + Excel xlsx-sidecar), the LLM Wiki knowledge
  graph (petgraph + local-first semantic embeddings), and source documents
  (FTS5 / Markdown excerpts), strictly separating deterministic observations
  from semantic hypotheses and LLM interpretations with traceable evidence.
---

# Cabinet AI Research & Knowledge Analysis

Combine Cabinet's three sources of truth in a single evidence-grounded investigation:
1. **Structured data** (`tabular_profile`, `tabular_query`, `tabular_distribution`, `tabular_correlation`, `tabular_timeseries`, `tabular_anomalies`) — Polars LazyFrame pipelines over CSV, TSV, Parquet, JSON, NDJSON, Markdown tables, `.xlsx`/`.xlsm` workbooks (via `xlsx-sidecar`, macros never executed), or chained prior step outputs (`step:<id>`).
2. **Knowledge graph — structural & higher-order** (`graph_schema`, `graph_traverse`, `graph_shortest_path`, `graph_centrality`, `graph_communities`, `graph_patterns`, `graph_orphans`, `graph_compare`, `graph_temporal_analysis`, `graph_link_candidates`, `graph_personalized_pagerank`, `graph_contradiction_cascade`, `graph_k_core`) — derived read-only `petgraph` index over canonical `wiki/graph.json` plus mandatory historical snapshots under `.cabinet-state/analysis/snapshots/`, supporting subgraph scoping.
3. **Knowledge graph — local-first semantic** (`graph_semantic_bridges`, `graph_semantic_clusters`) — backed by Cabinet's rebuildable, vendor-independent local vector index under `.cabinet-state/analysis/embeddings/` integrated with `AiManager` (local neural runtimes preferred, pure-Rust local fallback always offline, cloud embeddings strictly opt-in and off by default).
4. **Source documents** (`doc_search`, `doc_read_excerpt`) — room-confined full-text search and verbatim quote verification.

## Core Principles

- **Never write arbitrary Python or raw Cypher.** Use only the validated, read-only structured tools exposed by the Analysis Orchestrator.
- **Strictly separate deterministic findings, semantic hypotheses, and LLM interpretations.**
  - *Observed Findings:* exact metrics, node/edge relationships, centrality/PPR ranks, k-core shells, contradiction cascades, and verbatim quotes emitted by the engines. Always surface `precision: "approximate"` / `"truncated"` notes transparently.
  - *Semantic Hypotheses:* outputs of `graph_semantic_bridges` and `graph_semantic_clusters` are **candidate relationships requiring user review** — NEVER present semantic similarity as proof of a factual relationship.
  - *LLM Interpretations:* explicitly reference `supportingStepIds` and `evidenceIds`, noting confidence scores and inferred-edge caveats.
- **Preserve local-first privacy.** Never send private documents to external cloud embedding providers without explicit user opt-in (`allowCloudEmbeddings: true`) and `AiManager` policy clearance.
- **Trace every conclusion to evidence.** Cite `[[page-slug]]` links, node/edge IDs, dataset paths, and verbatim quotes.
- **Keep charts data-separated.** Emit declarative Cabinet ECharts specs referencing step outputs so analyses export cleanly to Markdown/MDX reports, Cabinet pages (Save Chart to Page), Chart Editor refinements, and reproducible Jupyter `.ipynb` notebooks.
