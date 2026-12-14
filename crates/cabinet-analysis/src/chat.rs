use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::ai_manager::{AiManager, ExecutionKind, GatewayCompleteRequest};
use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::runner::{
    find_cli_provider_candidates, is_cli_provider_id, run_headless_cli_completion,
};

use crate::artifact::{
    AnalysisArtifact, AnalysisCell, AnalysisConclusion, AnalysisInput, AnalysisStep, EvidenceRef,
};
use crate::charts::auto_suggest_visualizations;
use crate::graph::GraphScopeFilter;
use crate::orchestrator::{AnalysisOrchestrator, ExecuteToolRequest, PlannedStep};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResearchChatRequest {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub room_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    /// Selected structured datasets (room-relative paths: `.csv`, `.tsv`, `.parquet`, `.json`, `.ndjson`, `.md`, `.xlsx`, `.xlsm`).
    #[serde(default)]
    pub datasets: Vec<String>,
    /// Optional per-workbook sheet selection (key: room-relative `.xlsx`/`.xlsm` path, value: sheet names/indices or `["*"]`).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub dataset_sheets: HashMap<String, Vec<String>>,
    /// Optional knowledge graph scope (including subgraph node IDs selected in the graph viewer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_scope: Option<GraphScopeFilter>,
    /// Optional currently open document path (used to seed Personalized PageRank or local context).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_page_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_backend: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResearchChatResponse {
    pub session_id: String,
    pub answer: String,
    /// `"gateway"` (AiManager HTTP/local LLM), `"cli_synthesis"` (local CLI agent), or `"deterministic_fallback"`.
    pub ai_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_notice: Option<String>,
    pub executed_steps: Vec<AnalysisStep>,
    pub artifact: AnalysisArtifact,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlannerOutput {
    #[serde(default)]
    steps: Vec<PlannedStep>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SynthesisOutput {
    #[serde(default)]
    title: Option<String>,
    answer: String,
    #[serde(default)]
    conclusions: Vec<SynthesisConclusionItem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SynthesisConclusionItem {
    summary: String,
    #[serde(default)]
    supporting_step_ids: Vec<String>,
    #[serde(default)]
    evidence_ids: Vec<String>,
    #[serde(default)]
    uncertainty_notes: Option<String>,
}

/// Produce a clean, word-boundary-safe title without chopping mid-word.
/// Questions up to 96 characters are kept intact; longer questions break on a
/// word boundary with an ellipsis while `artifact.question` keeps the full prompt.
pub(crate) fn make_clean_title(question: &str) -> String {
    let cleaned = question
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.is_empty() {
        return "Research Investigation".into();
    }
    const MAX_LEN: usize = 96;
    if cleaned.chars().count() <= MAX_LEN {
        return cleaned;
    }
    let mut result = String::new();
    for word in cleaned.split(' ') {
        let candidate_len = if result.is_empty() {
            word.chars().count()
        } else {
            result.chars().count() + 1 + word.chars().count()
        };
        if candidate_len > MAX_LEN.saturating_sub(1) {
            break;
        }
        if !result.is_empty() {
            result.push(' ');
        }
        result.push_str(word);
    }
    if result.is_empty() {
        let fallback: String = cleaned.chars().take(MAX_LEN.saturating_sub(1)).collect();
        format!("{fallback}…")
    } else {
        format!("{}…", result.trim_end_matches(&[',', ';', ':', '-'][..]))
    }
}

fn extract_json_block(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if (trimmed.starts_with('{') && trimmed.ends_with('}'))
        || (trimmed.starts_with('[') && trimmed.ends_with(']'))
    {
        return Some(trimmed.to_string());
    }
    if let Some(start) = trimmed.find("```json") {
        let rest = &trimmed[start + 7..];
        if let Some(end) = rest.find("```") {
            return Some(rest[..end].trim().to_string());
        }
    }
    if let Some(start) = trimmed.find("```") {
        let rest = &trimmed[start + 3..];
        if let Some(end) = rest.find("```") {
            let candidate = rest[..end].trim();
            if candidate.starts_with('{') || candidate.starts_with('[') {
                return Some(candidate.to_string());
            }
        }
    }
    let first_brace = trimmed.find('{')?;
    let last_brace = trimmed.rfind('}')?;
    if last_brace > first_brace {
        return Some(trimmed[first_brace..=last_brace].to_string());
    }
    None
}

fn is_analysis_stopword(w: &str) -> bool {
    matches!(
        w,
        "what"
            | "which"
            | "where"
            | "when"
            | "have"
            | "about"
            | "with"
            | "from"
            | "that"
            | "this"
            | "these"
            | "those"
            | "most"
            | "many"
            | "show"
            | "find"
            | "analyze"
            | "analyse"
            | "analysis"
            | "graph"
            | "dataset"
            | "datasets"
            | "data"
            | "nodes"
            | "node"
            | "notes"
            | "note"
            | "knowledge"
            | "base"
            | "wiki"
            | "over"
            | "into"
            | "your"
            | "their"
            | "them"
            | "they"
            | "between"
            | "across"
            | "within"
            | "concepts"
            | "concept"
            | "central"
            | "centrality"
            | "selection"
            | "selected"
            | "subgraph"
            | "evidence"
            | "supports"
            | "support"
            | "supporting"
            | "contradictions"
            | "contradiction"
            | "conflicts"
            | "conflict"
            | "communities"
            | "community"
            | "clusters"
            | "cluster"
            | "bridges"
            | "bridge"
            | "missing"
            | "orphans"
            | "orphan"
            | "topics"
            | "topic"
            | "entities"
            | "entity"
            | "claims"
            | "claim"
            | "relationships"
            | "relationship"
            | "patterns"
            | "pattern"
            | "summary"
            | "summarize"
            | "summarise"
            | "profile"
            | "distributions"
            | "distribution"
            | "correlations"
            | "correlation"
            | "anomalies"
            | "anomaly"
            | "outliers"
            | "outlier"
            | "report"
            | "explain"
            | "highlight"
            | "combine"
            | "relevant"
            | "findings"
            | "finding"
            | "sources"
            | "source"
            | "documents"
            | "document"
            | "pages"
            | "page"
            | "strong"
            | "strongest"
            | "lacking"
            | "disconnected"
            | "unlinked"
            | "incoming"
            | "outgoing"
            | "references"
            | "reference"
            | "co-mentioned"
            | "mentioned"
            | "identify"
            | "compute"
            | "chart"
            | "numeric"
            | "columns"
            | "column"
            | "compare"
            | "comparison"
            | "evolution"
            | "history"
            | "timeline"
            | "time"
            | "links"
            | "link"
    )
}

/// Build an intent-aware deterministic investigation plan across structured datasets,
/// the knowledge graph (or selected subgraph), and source documents.
pub(crate) fn build_deterministic_plan(
    req: &ResearchChatRequest,
    room_has_graph: bool,
) -> Vec<PlannedStep> {
    let q = req.question.to_ascii_lowercase();
    let mut steps = Vec::new();

    // 1. Structured datasets: profile each selected dataset (respecting optional Excel sheet selection)
    for (idx, path) in req.datasets.iter().take(3).enumerate() {
        let mut src = json!({ "path": path });
        if let Some(sheets) = req.dataset_sheets.get(path) {
            if sheets.len() == 1 {
                src["sheet"] = json!(sheets[0]);
            } else if sheets.len() > 1 {
                src["sheets"] = json!(sheets);
            }
        }
        steps.push(PlannedStep {
            id: Some(format!("ds_profile_{}", idx + 1)),
            tool: "tabular_profile".into(),
            params: json!({
                "source": src,
                "sampleRows": 10
            }),
        });
        if q.contains("correlat") {
            steps.push(PlannedStep {
                id: Some(format!("ds_corr_{}", idx + 1)),
                tool: "tabular_correlation".into(),
                params: json!({ "source": src }),
            });
        }
    }

    // 2. Knowledge graph (if explicitly scoped or present in room)
    let has_explicit_scope = req.graph_scope.is_some();
    let should_run_graph = has_explicit_scope || (room_has_graph && req.datasets.is_empty());
    if should_run_graph {
        let mut base_obj = if let Some(ref scope) = req.graph_scope {
            let scope_json = serde_json::to_value(scope).unwrap_or_else(|_| json!({}));
            scope_json.as_object().cloned().unwrap_or_default()
        } else {
            let mut m = serde_json::Map::new();
            m.insert(
                "graphPath".into(),
                json!(default_graph_path_for_room(&req.room_path)),
            );
            m
        };
        if !base_obj.contains_key("graphPath") {
            base_obj.insert(
                "graphPath".into(),
                json!(default_graph_path_for_room(&req.room_path)),
            );
        }
        let gpath = base_obj
            .get("graphPath")
            .and_then(Value::as_str)
            .unwrap_or("wiki/graph.json")
            .to_string();

        let has_subgraph = req
            .graph_scope
            .as_ref()
            .map(|s| !s.subgraph_node_ids.is_empty())
            .unwrap_or(false);
        let has_explicit_node_types = req
            .graph_scope
            .as_ref()
            .map(|s| !s.node_types.is_empty())
            .unwrap_or(false);

        steps.push(PlannedStep {
            id: Some("g_schema".into()),
            tool: "graph_schema".into(),
            params: Value::Object(base_obj.clone()),
        });

        let wants_orphans = q.contains("orphan") || q.contains("isolat") || q.contains("unlinked");
        let wants_contradictions = q.contains("contradict")
            || q.contains("conflict")
            || q.contains("disagree")
            || q.contains("missing")
            || q.contains("pattern")
            || q.contains("co-mention");
        let wants_communities = q.contains("cluster")
            || q.contains("communit")
            || q.contains("group")
            || q.contains("bridge");
        let wants_semantic_bridges = q.contains("semantic bridge")
            || q.contains("hidden connection")
            || q.contains("distant")
            || q.contains("disconnected")
            || (q.contains("semantic") && (q.contains("bridge") || q.contains("link") || q.contains("connect")));
        let wants_semantic_clusters = q.contains("semantic cluster")
            || q.contains("semantic group")
            || q.contains("terminolog")
            || q.contains("thematic")
            || (q.contains("semantic") && q.contains("similar"));
        let wants_ppr = q.contains("personalized pagerank")
            || q.contains("ppr")
            || ((has_subgraph || req.active_page_path.is_some())
                && (q.contains("related to")
                    || q.contains("seeded")
                    || q.contains("most relevant")
                    || q.contains("around this")));
        let wants_cascade = q.contains("cascade")
            || q.contains("superseded")
            || q.contains("contested")
            || q.contains("disputed")
            || q.contains("fragil")
            || (q.contains("contradict")
                && (q.contains("depend") || q.contains("impact") || q.contains("conclusion") || q.contains("claim")));
        let wants_k_core = q.contains("k-core")
            || q.contains("kcore")
            || q.contains("k core")
            || q.contains("core-periphery")
            || q.contains("backbone")
            || q.contains("degeneracy");
        let wants_support_ratio = q.contains("support ratio")
            || q.contains("few supporting")
            || q.contains("lacking strong")
            || q.contains("lacking source")
            || q.contains("under-supported")
            || q.contains("weakly supported")
            || (q.contains("incoming") && q.contains("few"));
        let explicitly_wants_topics = q.contains("topic")
            || q.contains("tag")
            || q.contains("categor")
            || q.contains("taxonom");

        let metric = if wants_support_ratio {
            "support_ratio"
        } else if q.contains("bridge") || q.contains("connect") || q.contains("between") {
            "betweenness"
        } else {
            "pagerank"
        };
        let mut cent_obj = base_obj.clone();
        cent_obj.insert("metric".into(), json!(metric));
        cent_obj.insert("topK".into(), json!(15));
        // When ranking central concepts across the whole graph, focus on substantive
        // pages, entities, and claims rather than generic taxonomy topic buckets
        // (e.g. `Organization`, `Person`, `Software`) unless the user asked for topics.
        if !has_subgraph && !has_explicit_node_types && !explicitly_wants_topics && !wants_support_ratio
        {
            cent_obj.insert("nodeTypes".into(), json!(["page", "entity", "claim"]));
        }
        steps.push(PlannedStep {
            id: Some("g_centrality".into()),
            tool: "graph_centrality".into(),
            params: Value::Object(cent_obj),
        });

        if wants_communities || !wants_orphans {
            let mut comm_obj = base_obj.clone();
            comm_obj.insert("topK".into(), json!(12));
            steps.push(PlannedStep {
                id: Some("g_communities".into()),
                tool: "graph_communities".into(),
                params: Value::Object(comm_obj),
            });
        }
        if wants_contradictions {
            let mut pat_obj = base_obj.clone();
            pat_obj.insert("pattern".into(), json!("all"));
            pat_obj.insert("topK".into(), json!(15));
            steps.push(PlannedStep {
                id: Some("g_patterns".into()),
                tool: "graph_patterns".into(),
                params: Value::Object(pat_obj),
            });
        }
        if wants_orphans {
            let mut orphan_obj = base_obj.clone();
            orphan_obj.insert("limit".into(), json!(25));
            steps.push(PlannedStep {
                id: Some("g_orphans".into()),
                tool: "graph_orphans".into(),
                params: Value::Object(orphan_obj),
            });
        }
        if wants_semantic_bridges {
            steps.push(PlannedStep {
                id: Some("g_semantic_bridges".into()),
                tool: "graph_semantic_bridges".into(),
                params: json!({
                    "graphPath": gpath,
                    "scope": Value::Object(base_obj.clone()),
                    "minSimilarity": 0.35,
                    "minGraphDistance": 3,
                    "topK": 20,
                    "embeddingSelection": {
                        "roomPath": req.room_path,
                        "allowCloudEmbeddings": false
                    }
                }),
            });
        }
        if wants_semantic_clusters {
            steps.push(PlannedStep {
                id: Some("g_semantic_clusters".into()),
                tool: "graph_semantic_clusters".into(),
                params: json!({
                    "graphPath": gpath,
                    "scope": Value::Object(base_obj.clone()),
                    "similarityThreshold": 0.35,
                    "minClusterSize": 2,
                    "maxClusters": 12,
                    "embeddingSelection": {
                        "roomPath": req.room_path,
                        "allowCloudEmbeddings": false
                    }
                }),
            });
        }
        if wants_ppr {
            let mut ppr_params = json!({
                "graphPath": gpath,
                "scope": Value::Object(base_obj.clone()),
                "topK": 20
            });
            if let Some(ref pp) = req.active_page_path {
                if !pp.trim().is_empty() {
                    ppr_params["seedPagePath"] = json!(pp);
                }
            }
            if has_subgraph {
                if let Some(ref gs) = req.graph_scope {
                    ppr_params["seedNodeIds"] = json!(gs.subgraph_node_ids);
                }
            }
            if ppr_params.get("seedPagePath").is_some() || ppr_params.get("seedNodeIds").is_some() {
                steps.push(PlannedStep {
                    id: Some("g_ppr".into()),
                    tool: "graph_personalized_pagerank".into(),
                    params: ppr_params,
                });
            }
        }
        if wants_cascade {
            let mut cascade_params = json!({
                "graphPath": gpath,
                "scope": Value::Object(base_obj.clone()),
                "maxDepth": 4,
                "topK": 25
            });
            if has_subgraph {
                if let Some(ref gs) = req.graph_scope {
                    cascade_params["seedNodeIds"] = json!(gs.subgraph_node_ids);
                }
            }
            steps.push(PlannedStep {
                id: Some("g_cascade".into()),
                tool: "graph_contradiction_cascade".into(),
                params: cascade_params,
            });
        }
        if wants_k_core {
            steps.push(PlannedStep {
                id: Some("g_kcore".into()),
                tool: "graph_k_core".into(),
                params: json!({
                    "graphPath": gpath,
                    "scope": Value::Object(base_obj.clone()),
                    "topK": 30
                }),
            });
        }
    }

    // 3. Domain-specific FTS5 document retrieval (only when the prompt contains
    // substantive topical keywords, never generic analysis meta-words).
    let keywords: Vec<&str> = req
        .question
        .split(|c: char| !c.is_alphanumeric() && c != '-' && c != '_')
        .filter(|w| w.len() >= 4)
        .filter(|w| !is_analysis_stopword(&w.to_ascii_lowercase()))
        .take(4)
        .collect();
    if !keywords.is_empty() {
        let mut doc_params = json!({
            "query": keywords.join(" "),
            "limit": 8
        });
        if !req.room_path.trim().is_empty() {
            let cabinet_slug = req
                .room_path
                .trim_matches('/')
                .split('/')
                .next()
                .unwrap_or("");
            if !cabinet_slug.is_empty() {
                doc_params["cabinet"] = json!(cabinet_slug);
            }
        }
        steps.push(PlannedStep {
            id: Some("doc_evidence".into()),
            tool: "doc_search".into(),
            params: doc_params,
        });
    }

    if steps.is_empty() {
        steps.push(PlannedStep {
            id: Some("doc_evidence".into()),
            tool: "doc_search".into(),
            params: json!({
                "query": req.question.chars().take(80).collect::<String>(),
                "limit": 8
            }),
        });
    }

    steps
}

fn default_graph_path_for_room(room_path: &str) -> String {
    let trimmed = room_path.trim_matches('/');
    if trimmed.is_empty() {
        "wiki/graph.json".into()
    } else {
        format!("{trimmed}/wiki/graph.json")
    }
}

/// Find the default *actually ready* AiManager gateway deployment (HTTP API with
/// configured API key, or a reachable LocalRuntime such as Ollama). Never selects
/// unconfigured HTTP API providers or CLI-only providers.
pub(crate) fn find_default_gateway_model(ai_manager: &AiManager) -> Option<(String, String)> {
    let cfg = ai_manager.read_config();
    let catalog = ai_manager.get_catalog(false).ok()?;

    let ready_provider_ids: HashSet<&str> = catalog
        .providers
        .iter()
        .filter(|p| {
            p.enabled
                && match p.execution_kind {
                    ExecutionKind::HttpApi => p.configured,
                    ExecutionKind::LocalRuntime => p.reachable,
                    ExecutionKind::Cli => false,
                }
        })
        .map(|p| p.id.as_str())
        .collect();

    if ready_provider_ids.is_empty() {
        return None;
    }

    // Prefer configured default model in first fallback chain if its provider is ready
    for chain in &cfg.fallback_chains {
        for dep_id in &chain.deployment_ids {
            for model in &catalog.models {
                if let Some(dep) = model
                    .deployments
                    .iter()
                    .find(|d| &d.id == dep_id && ready_provider_ids.contains(d.provider_id.as_str()))
                {
                    return Some((dep.provider_id.clone(), dep.upstream_model_id.clone()));
                }
            }
        }
    }

    // Otherwise pick the first ready provider with a deployed model
    for provider in &catalog.providers {
        if !ready_provider_ids.contains(provider.id.as_str()) {
            continue;
        }
        for model in &catalog.models {
            if let Some(dep) = model
                .deployments
                .iter()
                .find(|d| d.provider_id == provider.id)
            {
                return Some((dep.provider_id.clone(), dep.upstream_model_id.clone()));
            }
        }
    }
    None
}

fn call_gateway(
    ai_manager: &AiManager,
    req: &ResearchChatRequest,
    system_prompt: &str,
    user_prompt: &str,
    max_tokens: u32,
) -> CoreResult<(String, String)> {
    let (provider_id, model_id) = match (&req.provider_id, &req.model_id) {
        (Some(p), Some(m)) => (Some(p.clone()), Some(m.clone())),
        (Some(p), None) => (Some(p.clone()), None),
        (None, Some(m)) => (None, Some(m.clone())),
        (None, None) => match find_default_gateway_model(ai_manager) {
            Some((p, m)) => (Some(p), Some(m)),
            None => {
                return Err(CoreError::NotFound(
                    "No configured HTTP API or reachable local LLM deployment in AI Manager".into(),
                ));
            }
        },
    };
    let gw_req = GatewayCompleteRequest {
        prompt: user_prompt.to_string(),
        system_prompt: Some(system_prompt.to_string()),
        provider_id,
        model_id,
        task_profile: Some("research_analysis".into()),
        agent_slug: Some("cabinet-research-analyst".into()),
        cabinet_path: if req.room_path.is_empty() {
            None
        } else {
            Some(req.room_path.clone())
        },
        max_tokens: Some(max_tokens),
        temperature: Some(0.1),
        require_tools: false,
        require_vision: false,
        require_structured_output: false,
        allow_fallback: true,
    };
    let resp = ai_manager.gateway_complete(&gw_req)?;
    Ok((resp.content, format!("{}/{}", resp.provider_id, resp.model_id)))
}

fn cli_synthesis_enabled() -> bool {
    if cfg!(test) {
        return false;
    }
    std::env::var("CABINET_DISABLE_CLI_SYNTHESIS")
        .ok()
        .as_deref()
        != Some("1")
}

/// Extract top central wiki page paths from executed graph steps so we can ground
/// the investigation with real verbatim source excerpts automatically.
fn top_central_page_paths(executed_steps: &[AnalysisStep], limit: usize) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for step in executed_steps {
        if step.tool == "graph_centrality" {
            if let Some(items) = step
                .data
                .as_ref()
                .and_then(|d| d.get("ranked"))
                .and_then(|r| r.as_array())
            {
                for item in items {
                    if out.len() >= limit {
                        return out;
                    }
                    if let Some(pp) = item
                        .get("pagePath")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                    {
                        if seen.insert(pp.to_string()) {
                            let name = item
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or(pp)
                                .to_string();
                            out.push((pp.to_string(), name));
                        }
                    }
                }
            }
        }
    }
    out
}

/// Run a multi-step conversational AI Research & Knowledge Analysis turn directly
/// through Cabinet's `AiManager` gateway (with automatic local CLI provider fallback)
/// and `AnalysisOrchestrator` (no MCP required).
pub fn run_research_chat(
    orch: &AnalysisOrchestrator,
    ai_manager: &AiManager,
    req: ResearchChatRequest,
) -> CoreResult<ResearchChatResponse> {
    let clean_question = req.question.trim().to_string();
    if clean_question.is_empty() {
        return Err(CoreError::InvalidPath(
            "Research question cannot be empty".into(),
        ));
    }

    // Determine whether the active room contains a canonical wiki/graph.json
    let candidate_graph_path = req
        .graph_scope
        .as_ref()
        .and_then(|s| s.graph_path.clone())
        .unwrap_or_else(|| default_graph_path_for_room(&req.room_path));
    let room_has_graph = cabinet_core::path_policy::resolve_content_path(
        orch.data_dir(),
        &candidate_graph_path,
    )
    .map(|p| p.is_file())
    .unwrap_or(false);

    // Load or initialize the session AnalysisArtifact
    let mut artifact = if let Some(ref sid) = req.session_id {
        let mut loaded = orch
            .get_session(sid)?
            .ok_or_else(|| CoreError::NotFound(format!("Analysis session '{sid}' not found")))?;
        if loaded.question.is_none() {
            loaded.question = Some(clean_question.clone());
        }
        if loaded.prompts.last().map(|s| s.as_str()) != Some(clean_question.as_str()) {
            loaded.prompts.push(clean_question.clone());
        }
        loaded
    } else {
        let mut inputs = Vec::new();
        for d in &req.datasets {
            let (content_hash, preserved_path) =
                crate::export_ipynb::hash_and_preserve_dataset(orch.data_dir(), d, true)
                    .map(|(h, p)| (Some(h), p))
                    .unwrap_or((None, None));
            inputs.push(AnalysisInput {
                kind: "dataset".into(),
                path: d.clone(),
                format: None,
                fingerprint: None,
                content_hash,
                snapshot_id: None,
                overrides_hash: None,
                preserved_path,
                subgraph_node_ids: Vec::new(),
            });
        }
        if let Some(ref gs) = req.graph_scope {
            let gp = gs
                .graph_path
                .clone()
                .unwrap_or_else(|| candidate_graph_path.clone());
            inputs.push(AnalysisInput {
                kind: if gs.subgraph_node_ids.is_empty() {
                    "wiki_graph".into()
                } else {
                    "subgraph".into()
                },
                path: gp,
                format: Some("cabinet-wiki-graph".into()),
                fingerprint: None,
                content_hash: None,
                snapshot_id: None,
                overrides_hash: None,
                preserved_path: None,
                subgraph_node_ids: gs.subgraph_node_ids.clone(),
            });
        } else if room_has_graph {
            inputs.push(AnalysisInput {
                kind: "wiki_graph".into(),
                path: candidate_graph_path.clone(),
                format: Some("cabinet-wiki-graph".into()),
                fingerprint: None,
                content_hash: None,
                snapshot_id: None,
                overrides_hash: None,
                preserved_path: None,
                subgraph_node_ids: Vec::new(),
            });
        }
        let title = make_clean_title(&clean_question);
        let mut fresh = AnalysisArtifact::new(
            req.room_path.clone(),
            title,
            req.conversation_id.clone(),
            inputs,
        );
        fresh.question = Some(clean_question.clone());
        fresh.prompts.push(clean_question.clone());
        fresh
    };
    // Save initial session so `execute_tool` can append to it cleanly
    orch.save_artifact(&artifact)?;

    let explicit_deterministic = req
        .provider_id
        .as_deref()
        .map(|p| p.eq_ignore_ascii_case("deterministic") || p.eq_ignore_ascii_case("none"))
        .unwrap_or(false);
    let explicit_cli_provider = req
        .provider_id
        .as_deref()
        .filter(|p| is_cli_provider_id(p))
        .map(String::from);

    let gateway_available = !explicit_deterministic
        && explicit_cli_provider.is_none()
        && (req.provider_id.is_some()
            || req.model_id.is_some()
            || find_default_gateway_model(ai_manager).is_some());

    // Stage 1: Plan validated read-only steps
    let mut ai_mode = if explicit_deterministic {
        "deterministic".to_string()
    } else if gateway_available {
        "gateway".to_string()
    } else {
        "deterministic_fallback".to_string()
    };
    let mut ai_model: Option<String> = None;
    let mut ai_notice: Option<String> = None;

    let planned_steps: Vec<PlannedStep> = if gateway_available {
        let tools_summary: Vec<Value> = orch
            .list_tools()
            .into_iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "category": t.category,
                    "description": t.description,
                    "inputSchema": t.input_schema,
                })
            })
            .collect();

        let planner_system = "You are Cabinet's AI Research & Knowledge Analysis planner. \
            You have read-only tools across three sources: (1) Structured data (Polars: tabular_*), \
            (2) LLM Wiki knowledge graph (petgraph: graph_*), and (3) Source documents (FTS5/Markdown: doc_*). \
            Never write Python or Cypher. Return ONLY a JSON object {\"steps\": [{\"id\": \"s1\", \"tool\": \"...\", \"params\": {...}}]} \
            with 1 to 5 validated tool calls. For concept/entity centrality on a whole graph, prefer metric \"pagerank\" with nodeTypes [\"page\", \"entity\", \"claim\"]. \
            You can chain a graph step's output table into Polars using {\"source\": {\"path\": \"step:<id>\"}}.";

        let planner_prompt = json!({
            "question": clean_question,
            "roomPath": req.room_path,
            "datasets": req.datasets,
            "graphPath": if room_has_graph { Some(&candidate_graph_path) } else { None },
            "graphScope": req.graph_scope,
            "priorStepIds": artifact.steps.iter().map(|s| &s.id).collect::<Vec<_>>(),
            "availableTools": tools_summary,
        })
        .to_string();

        match call_gateway(ai_manager, &req, planner_system, &planner_prompt, 1200) {
            Ok((text, model_label)) => {
                ai_model = Some(model_label);
                extract_json_block(&text)
                    .and_then(|j| serde_json::from_str::<PlannerOutput>(&j).ok())
                    .map(|p| p.steps)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| build_deterministic_plan(&req, room_has_graph))
            }
            Err(err) => {
                ai_mode = "deterministic_fallback".to_string();
                ai_notice = Some(format!(
                    "LLM gateway unavailable ({err}); running deterministic analysis."
                ));
                build_deterministic_plan(&req, room_has_graph)
            }
        }
    } else {
        build_deterministic_plan(&req, room_has_graph)
    };

    // Stage 2: Execute every validated read-only step deterministically
    let mut executed_steps = Vec::new();
    for planned in planned_steps.into_iter().take(6) {
        let mut params = planned.params;
        // Inject workbook sheet selections automatically into tabular_* steps
        if planned.tool.starts_with("tabular_") && !req.dataset_sheets.is_empty() {
            if let Some(src_obj) = params.get_mut("source").and_then(|s| s.as_object_mut()) {
                if let Some(p) = src_obj
                    .get("path")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                {
                    if !src_obj.contains_key("sheet") && !src_obj.contains_key("sheets") {
                        if let Some(sheets) = req.dataset_sheets.get(&p) {
                            if sheets.len() == 1 {
                                src_obj.insert("sheet".into(), json!(sheets[0]));
                            } else if sheets.len() > 1 {
                                src_obj.insert("sheets".into(), json!(sheets));
                            }
                        }
                    }
                }
            }
        }
        // Inject subgraph scope automatically into graph_* steps when the user selected a subgraph
        if planned.tool.starts_with("graph_") {
            if let Some(ref gs) = req.graph_scope {
                if let Some(obj) = params.as_object_mut() {
                    if !obj.contains_key("graphPath") {
                        if let Some(ref gp) = gs.graph_path {
                            obj.insert("graphPath".into(), json!(gp));
                        } else {
                            obj.insert("graphPath".into(), json!(candidate_graph_path));
                        }
                    }
                    if !obj.contains_key("subgraphNodeIds") && !gs.subgraph_node_ids.is_empty() {
                        obj.insert("subgraphNodeIds".into(), json!(gs.subgraph_node_ids));
                    }
                    if !obj.contains_key("includeInferred") {
                        obj.insert("includeInferred".into(), json!(gs.include_inferred));
                    }
                    if !obj.contains_key("minConfidence") && gs.min_confidence > 0.0 {
                        obj.insert("minConfidence".into(), json!(gs.min_confidence));
                    }
                }
            } else if room_has_graph {
                if let Some(obj) = params.as_object_mut() {
                    if !obj.contains_key("graphPath") {
                        obj.insert("graphPath".into(), json!(candidate_graph_path));
                    }
                }
            }
        }

        let tool_name = planned.tool.clone();
        let step_id = planned.id.clone();
        match orch.execute_tool(ExecuteToolRequest {
            tool: tool_name.clone(),
            params: params.clone(),
            session_id: Some(artifact.id.clone()),
            step_id: step_id.clone(),
            room_path: Some(req.room_path.clone()),
            graph_backend: req.graph_backend.clone(),
            run_id: None,
            max_execution_ms: None,
        }) {
            Ok(resp) => {
                // If filtered graph_centrality found 0 nodes (e.g. a topic-only graph), retry unfiltered
                let is_empty_filtered_centrality = tool_name == "graph_centrality"
                    && resp
                        .step
                        .table
                        .as_ref()
                        .map(|t| t.rows.is_empty())
                        .unwrap_or(true)
                    && params.get("nodeTypes").is_some();
                if is_empty_filtered_centrality {
                    let mut unfiltered = params.clone();
                    if let Some(obj) = unfiltered.as_object_mut() {
                        obj.remove("nodeTypes");
                    }
                    if let Ok(retry_resp) = orch.execute_tool(ExecuteToolRequest {
                        tool: tool_name,
                        params: unfiltered,
                        session_id: Some(artifact.id.clone()),
                        step_id: Some("g_centrality_all".into()),
                        room_path: Some(req.room_path.clone()),
                        graph_backend: req.graph_backend.clone(),
                        run_id: None,
                        max_execution_ms: None,
                    }) {
                        executed_steps.push(retry_resp.step);
                        continue;
                    }
                }
                executed_steps.push(resp.step);
            }
            Err(step_err) => {
                // Record step failure as a transparent caveat without aborting other valid steps
                ai_notice = Some(match ai_notice {
                    Some(prev) => format!("{prev}; skipped step: {step_err}"),
                    None => format!("One planned step was skipped: {step_err}"),
                });
            }
        }
    }

    // Stage 2b: Ground top central knowledge-graph concepts with verbatim Markdown excerpts
    // when no document search matched any pages.
    let has_doc_hits = executed_steps.iter().any(|s| {
        (s.tool == "doc_search" || s.tool == "doc_read_excerpt")
            && s.table
                .as_ref()
                .map(|t| !t.rows.is_empty())
                .unwrap_or(!s.evidence.is_empty())
    });
    if !has_doc_hits {
        let top_pages = top_central_page_paths(&executed_steps, 3);
        for (idx, (page_path, _name)) in top_pages.into_iter().enumerate() {
            let resolved_virtual = if !req.room_path.trim().is_empty()
                && !page_path.starts_with(&format!("{}/", req.room_path.trim_matches('/')))
            {
                let candidate = format!("{}/{}", req.room_path.trim_matches('/'), page_path.trim_start_matches('/'));
                if cabinet_core::path_policy::resolve_content_path(orch.data_dir(), &candidate)
                    .map(|p| p.is_file())
                    .unwrap_or(false)
                {
                    candidate
                } else {
                    page_path.clone()
                }
            } else {
                page_path.clone()
            };
            if let Ok(resp) = orch.execute_tool(ExecuteToolRequest {
                tool: "doc_read_excerpt".into(),
                params: json!({
                    "pagePath": resolved_virtual,
                    "startLine": 1,
                    "maxLines": 24
                }),
                session_id: Some(artifact.id.clone()),
                step_id: Some(format!("doc_excerpt_{}", idx + 1)),
                room_path: Some(req.room_path.clone()),
                graph_backend: req.graph_backend.clone(),
                run_id: None,
                max_execution_ms: None,
            }) {
                executed_steps.push(resp.step);
            }
        }
    }

    // Reload artifact with all executed steps & evidence
    artifact = orch.get_session(&artifact.id)?.unwrap_or(artifact);
    // Preserve full question/prompts after reload
    if artifact.question.is_none() {
        artifact.question = Some(clean_question.clone());
    }
    if artifact.prompts.last().map(|s| s.as_str()) != Some(clean_question.as_str()) {
        artifact.prompts.push(clean_question.clone());
    }

    // Pin exact graph snapshot ID + overrides hash on graph inputs so retention pruning protects them
    for inp in &mut artifact.inputs {
        if (inp.kind == "wiki_graph" || inp.kind == "subgraph") && inp.snapshot_id.is_none() {
            if let Ok(Some((snap, rel_path))) = orch.latest_graph_snapshot_info(&inp.path) {
                inp.snapshot_id = Some(snap.snapshot_id);
                inp.fingerprint = Some(snap.inventory_fingerprint);
                inp.overrides_hash = Some(snap.overrides_hash);
                inp.preserved_path = Some(rel_path);
            }
        }
    }

    // Auto-generate interactive Cabinet-native ECharts visualizations
    let new_viz = auto_suggest_visualizations(&executed_steps);
    for v in new_viz {
        if !artifact.visualizations.iter().any(|existing| {
            existing.source_step_id == v.source_step_id && existing.chart_type == v.chart_type
        }) {
            artifact.visualizations.push(v);
        }
    }

    // Stage 3: Grounded Semantic Synthesis via AiManager gateway or local CLI provider
    let compact_steps: Vec<Value> = executed_steps
        .iter()
        .map(|s| {
            let (cols, preview_rows, total_rows) = if let Some(ref t) = s.table {
                let has_name = t.columns.iter().any(|c| c == "name");
                let keep_idx: Vec<usize> = t
                    .columns
                    .iter()
                    .enumerate()
                    .filter(|(_, c)| !(has_name && c.as_str() == "node_id"))
                    .map(|(i, _)| i)
                    .collect();
                let filtered_cols: Vec<&String> = keep_idx.iter().map(|&i| &t.columns[i]).collect();
                let rows: Vec<Vec<Value>> = t
                    .rows
                    .iter()
                    .take(10)
                    .map(|row| {
                        keep_idx
                            .iter()
                            .map(|&i| match row.get(i) {
                                Some(AnalysisCell::String(txt)) if txt.chars().count() > 320 => {
                                    let clipped: String = txt.chars().take(320).collect();
                                    json!(format!("{clipped}…"))
                                }
                                Some(cell) => serde_json::to_value(cell).unwrap_or(Value::Null),
                                None => Value::Null,
                            })
                            .collect()
                    })
                    .collect();
                (Some(filtered_cols), rows, Some(t.total_rows))
            } else {
                (None, Vec::new(), None)
            };
            let obs_statements: Vec<&str> = s
                .observations
                .iter()
                .map(|o| o.statement.as_str())
                .filter(|st| !st.contains("matched 0 pages"))
                .collect();
            json!({
                "id": s.id,
                "tool": s.tool,
                "engine": s.engine,
                "observations": obs_statements,
                "caveats": s.caveats,
                "columns": cols,
                "totalRows": total_rows,
                "sampleRows": preview_rows,
            })
        })
        .collect();

    let synth_system = "You are Cabinet's AI Research & Knowledge Analysis assistant. \
        Write a clear, insightful, publication-quality research answer directly addressing the user's question in plain prose (no raw machine IDs like `ev:node:...` inside the prose). \
        Strictly separate deterministic findings (what the engines measured) from semantic interpretations/hypotheses. \
        Every conclusion MUST cite supportingStepIds and evidenceIds from the supplied data. Never fabricate numbers, nodes, or quotes. \
        Return ONLY valid JSON: {\"title\": \"concise 4-10 word report title\", \"answer\": \"clear executive summary in markdown\", \"conclusions\": [{\"summary\": \"...\", \"supportingStepIds\": [\"...\"], \"evidenceIds\": [\"...\"], \"uncertaintyNotes\": \"...\"}]}.";

    let (synth_prompt, fallback_evidence_ids) = {
        let compact_evidence: Vec<Value> = artifact
            .evidence
            .iter()
            .filter(|e| e.page_path.is_some() || e.dataset_path.is_some() || e.quote.is_some())
            .take(15)
            .map(|e| {
                let clipped_quote = e.quote.as_deref().map(|q| {
                    let clean: String = q.split_whitespace().collect::<Vec<_>>().join(" ");
                    if clean.chars().count() > 220 {
                        let c: String = clean.chars().take(220).collect();
                        format!("{c}…")
                    } else {
                        clean
                    }
                });
                json!({
                    "id": e.id,
                    "pagePath": e.page_path,
                    "datasetPath": e.dataset_path,
                    "provenance": e.provenance,
                    "confidence": e.confidence,
                    "quote": clipped_quote,
                })
            })
            .collect();
        let prompt = json!({
            "question": clean_question,
            "executedSteps": compact_steps,
            "evidenceCatalog": compact_evidence,
        })
        .to_string();
        let ids: Vec<String> = artifact
            .evidence
            .iter()
            .take(8)
            .map(|e| e.id.clone())
            .collect();
        (prompt, ids)
    };

    let apply_synthesis_text = |text: String, artifact: &mut AnalysisArtifact| -> String {
        if let Some(parsed) = extract_json_block(&text)
            .and_then(|j| serde_json::from_str::<SynthesisOutput>(&j).ok())
        {
            if let Some(ref suggested_title) = parsed.title {
                let clean = suggested_title.trim();
                if !clean.is_empty() && clean.chars().count() <= 100 {
                    artifact.title = clean.to_string();
                }
            }
            for item in parsed.conclusions {
                artifact.conclusions.push(AnalysisConclusion {
                    id: format!("conc_{}", &Uuid::new_v4().to_string()[..8]),
                    summary: item.summary,
                    supporting_step_ids: item.supporting_step_ids,
                    evidence_ids: item.evidence_ids,
                    uncertainty_notes: item.uncertainty_notes,
                });
            }
            parsed.answer
        } else {
            artifact.conclusions.push(AnalysisConclusion {
                id: format!("conc_{}", &Uuid::new_v4().to_string()[..8]),
                summary: text.clone(),
                supporting_step_ids: executed_steps.iter().map(|s| s.id.clone()).collect(),
                evidence_ids: fallback_evidence_ids.clone(),
                uncertainty_notes: Some(
                    "Unstructured synthesis response; verify against deterministic findings below."
                        .into(),
                ),
            });
            text
        }
    };

    let mut answer: Option<String> = None;

    if ai_mode == "gateway" {
        match call_gateway(ai_manager, &req, synth_system, &synth_prompt, 1600) {
            Ok((text, model_label)) => {
                ai_model = Some(model_label);
                answer = Some(apply_synthesis_text(text, &mut artifact));
            }
            Err(err) => {
                ai_mode = "deterministic_fallback".into();
                ai_notice = Some(format!(
                    "AI Manager HTTP gateway unavailable ({err}); attempting local CLI provider."
                ));
            }
        }
    }

    // Seamless fallback to Cabinet's configured/installed CLI agent providers
    if answer.is_none() && !explicit_deterministic {
        let cli_candidates: Vec<(String, Option<String>)> =
            if let Some(ref explicit_cli) = explicit_cli_provider {
                vec![(explicit_cli.clone(), req.model_id.clone())]
            } else if cli_synthesis_enabled() {
                find_cli_provider_candidates(orch.data_dir())
                    .into_iter()
                    .take(5)
                    .collect()
            } else {
                Vec::new()
            };

        if !cli_candidates.is_empty() {
            let combined_prompt = format!(
                "{synth_system}\n\nResearch Data (JSON):\n{synth_prompt}"
            );
            let mut failure_reasons: Vec<String> = Vec::new();
            for (idx, (cli_provider, cli_model)) in cli_candidates.into_iter().enumerate() {
                let timeout = if idx == 0 { 90 } else { 60 };
                match run_headless_cli_completion(
                    &cli_provider,
                    cli_model.as_deref(),
                    &combined_prompt,
                    timeout,
                ) {
                    Ok(text) => {
                        ai_mode = "cli_synthesis".into();
                        ai_model = Some(cli_provider);
                        ai_notice = None;
                        answer = Some(apply_synthesis_text(text, &mut artifact));
                        break;
                    }
                    Err(cli_err) => {
                        failure_reasons.push(cli_err.to_string());
                    }
                }
            }
            if answer.is_none() {
                ai_mode = "deterministic_fallback".into();
                let detail = if failure_reasons.is_empty() {
                    "no CLI provider succeeded".into()
                } else {
                    failure_reasons.join(" | ")
                };
                ai_notice = Some(format!(
                    "Completed deterministic analysis; AI semantic synthesis skipped ({detail}). Configure an API key, Ollama model, or sign in to a CLI provider in Settings → AI Manager."
                ));
            }
        } else if ai_mode == "deterministic_fallback" && ai_notice.is_none() {
            ai_notice = Some(
                "Completed deterministic analysis without an LLM. Add an API key, start Ollama, or enable a CLI provider in Settings → AI Manager for AI narrative synthesis."
                    .into(),
            );
        }
    }

    let final_answer = answer.unwrap_or_else(|| {
        build_deterministic_summary(&clean_question, &executed_steps, &artifact.evidence)
    });

    orch.save_artifact(&artifact)?;

    Ok(ResearchChatResponse {
        session_id: artifact.id.clone(),
        answer: final_answer,
        ai_mode,
        ai_model,
        ai_notice,
        executed_steps,
        artifact,
    })
}

fn cell_as_str(cell: &AnalysisCell) -> String {
    match cell {
        AnalysisCell::Null => String::new(),
        AnalysisCell::Bool(b) => b.to_string(),
        AnalysisCell::Int(i) => i.to_string(),
        AnalysisCell::Float(f) => {
            if f.fract().abs() < 1e-9 {
                format!("{f:.0}")
            } else {
                format!("{f:.4}")
            }
        }
        AnalysisCell::String(s) => s.clone(),
    }
}

/// Build a clean, plain-English executive summary directly from deterministic
/// engine results (Polars, petgraph, FTS5/excerpts) with zero raw machine IDs.
pub(crate) fn build_deterministic_summary(
    question: &str,
    steps: &[AnalysisStep],
    evidence: &[EvidenceRef],
) -> String {
    if steps.is_empty() {
        return "No analytical steps could be executed for the selected scope.".into();
    }

    let mut sections: Vec<String> = Vec::new();

    // 1. Graph overview sentence
    if let Some(schema_step) = steps.iter().find(|s| s.tool == "graph_schema") {
        if let Some(data) = &schema_step.data {
            let nodes = data.get("nodes").and_then(|v| v.as_u64()).unwrap_or(0);
            let edges = data.get("edges").and_then(|v| v.as_u64()).unwrap_or(0);
            let explicit = data
                .get("explicitEdges")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let inferred = data
                .get("inferredEdges")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let comms = data
                .get("communities")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            if nodes > 0 {
                sections.push(format!(
                    "**Knowledge Graph Scope:** Analyzed **{nodes} nodes** and **{edges} edges** ({explicit} explicit, {inferred} inferred) organized across **{comms} thematic communities**."
                ));
            }
        }
    }

    // 2. Top central concepts / entities
    if let Some(cent_step) = steps.iter().find(|s| s.tool == "graph_centrality") {
        let metric = cent_step
            .data
            .as_ref()
            .and_then(|d| d.get("metric"))
            .and_then(|v| v.as_str())
            .unwrap_or("pagerank");
        let metric_label = match metric {
            "pagerank" => "PageRank influence",
            "betweenness" => "bridge centrality (betweenness)",
            "degree" => "total connections (degree)",
            "support_ratio" => "incoming-to-supporting-source ratio",
            other => other,
        };
        if let Some(ranked) = cent_step
            .data
            .as_ref()
            .and_then(|d| d.get("ranked"))
            .and_then(|v| v.as_array())
        {
            if !ranked.is_empty() {
                let mut lines = vec![format!("**Top Central Concepts (by {metric_label}):**")];
                for item in ranked.iter().take(6) {
                    let rank = item.get("rank").and_then(|v| v.as_u64()).unwrap_or(0);
                    let name = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Unknown");
                    let ntype = item
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("node");
                    let in_deg = item.get("inDegree").and_then(|v| v.as_u64()).unwrap_or(0);
                    let out_deg = item.get("outDegree").and_then(|v| v.as_u64()).unwrap_or(0);
                    let support = item
                        .get("supportingSources")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    let score = item.get("score").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let label = if let Some(pp) = item
                        .get("pagePath")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        let stem = pp
                            .rsplit('/')
                            .next()
                            .unwrap_or(pp)
                            .trim_end_matches(".md");
                        format!("[[{stem}|{name}]]")
                    } else {
                        format!("**{name}**")
                    };
                    let support_note = if support > 0 {
                        format!(", {support} supporting source{}", if support == 1 { "" } else { "s" })
                    } else {
                        String::new()
                    };
                    lines.push(format!(
                        "{rank}. {label} (*{ntype}*) — score `{score:.4}`, {in_deg} incoming / {out_deg} outgoing links{support_note}."
                    ));
                }
                sections.push(lines.join("\n"));
            }
        }
    }

    // 3. Major thematic communities
    if let Some(comm_step) = steps.iter().find(|s| s.tool == "graph_communities") {
        if let Some(tbl) = &comm_step.table {
            let size_idx = tbl.columns.iter().position(|c| c == "size");
            let hubs_idx = tbl.columns.iter().position(|c| c == "top_hubs");
            if let (Some(si), Some(hi)) = (size_idx, hubs_idx) {
                if !tbl.rows.is_empty() {
                    let mut lines = vec!["**Largest Thematic Clusters:**".to_string()];
                    for (i, row) in tbl.rows.iter().take(5).enumerate() {
                        let size = row.get(si).map(cell_as_str).unwrap_or_default();
                        let hubs = row.get(hi).map(cell_as_str).unwrap_or_default();
                        if !hubs.is_empty() {
                            lines.push(format!("{}. **{size} nodes** — centered on {hubs}", i + 1));
                        }
                    }
                    if lines.len() > 1 {
                        sections.push(lines.join("\n"));
                    }
                }
            }
        }
    }

    // 4. Tabular dataset profiles, correlations, anomalies, patterns, orphans
    let mut extra_bullets = Vec::new();
    for step in steps {
        if matches!(
            step.tool.as_str(),
            "graph_schema" | "graph_centrality" | "graph_communities" | "doc_read_excerpt"
        ) {
            continue;
        }
        if step.tool == "doc_search"
            && step
                .table
                .as_ref()
                .map(|t| t.rows.is_empty())
                .unwrap_or(true)
        {
            continue;
        }
        for obs in &step.observations {
            extra_bullets.push(format!("- {}", obs.statement));
        }
    }
    if !extra_bullets.is_empty() {
        sections.push(format!("**Additional Engine Findings:**\n{}", extra_bullets.join("\n")));
    }

    // 5. Supporting source excerpts
    let quoted_sources: Vec<&EvidenceRef> = evidence
        .iter()
        .filter(|e| {
            e.page_path.is_some()
                && e.quote
                    .as_deref()
                    .map(|q| !q.trim().is_empty())
                    .unwrap_or(false)
        })
        .take(3)
        .collect();
    if !quoted_sources.is_empty() {
        let mut lines = vec!["**Key Supporting Source Excerpts:**".to_string()];
        for ev in quoted_sources {
            if let (Some(pp), Some(q)) = (&ev.page_path, &ev.quote) {
                let stem = pp
                    .rsplit('/')
                    .next()
                    .unwrap_or(pp)
                    .trim_end_matches(".md");
                let cleaned_q: String = q
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(220)
                    .collect();
                lines.push(format!("- [[{stem}]] (`{pp}`): *\"{cleaned_q}\"*"));
            }
        }
        sections.push(lines.join("\n"));
    }

    if sections.is_empty() {
        format!("Completed {} analytical step(s) for: \"{}\".", steps.len(), question)
    } else {
        sections.join("\n\n")
    }
}
