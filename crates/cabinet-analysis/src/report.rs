use std::collections::{HashMap, HashSet};
use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::files::write_page_atomic;

use crate::artifact::{AnalysisArtifact, AnalysisCell, AnalysisStep, AnalysisTable, EvidenceRef};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportReportRequest {
    /// Target virtual Markdown path inside the active room (optional; defaults to `reports/<slug>.md`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default = "default_true")]
    pub include_tables: bool,
    #[serde(default = "default_true")]
    pub include_evidence: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ExportReportResponse {
    pub path: String,
    pub bytes_written: usize,
    pub markdown: String,
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "research-report".into()
    } else {
        trimmed.chars().take(64).collect()
    }
}

fn format_cell(cell: &AnalysisCell) -> String {
    match cell {
        AnalysisCell::Null => "—".into(),
        AnalysisCell::Bool(b) => b.to_string(),
        AnalysisCell::Int(i) => i.to_string(),
        AnalysisCell::Float(f) => {
            if (f.fract()).abs() < 1e-9 {
                format!("{f:.0}")
            } else {
                format!("{f:.4}")
            }
        }
        AnalysisCell::String(s) => s.replace('|', "\\|").replace('\n', " "),
    }
}

fn human_column_header(col: &str) -> String {
    match col {
        "rank" => "Rank".into(),
        "name" => "Concept / Page".into(),
        "type" => "Type".into(),
        "community" => "Cluster".into(),
        "score" => "Score".into(),
        "in_degree" => "Incoming Links".into(),
        "out_degree" => "Outgoing Links".into(),
        "supporting_sources" => "Supporting Sources".into(),
        "size" => "Nodes".into(),
        "internal_edges" => "Internal Links".into(),
        "external_edges" => "Cross-Cluster Links".into(),
        "top_hubs" => "Top Hubs".into(),
        "element" => "Element".into(),
        "count" => "Count".into(),
        "from_name" => "From".into(),
        "to_name" => "To".into(),
        "edge_type" => "Relationship".into(),
        "direction" => "Direction".into(),
        "provenance" => "Provenance".into(),
        "confidence" => "Confidence".into(),
        "step" => "Step".into(),
        "path" => "Document".into(),
        "title" => "Title".into(),
        "snippet" => "Excerpt".into(),
        other => other
            .split('_')
            .filter(|p| !p.is_empty())
            .map(|p| {
                let mut chars = p.chars();
                match chars.next() {
                    Some(c) => format!("{}{}", c.to_uppercase(), chars.as_str()),
                    None => String::new(),
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    }
}

fn human_step_title(step: &AnalysisStep) -> String {
    match step.tool.as_str() {
        "graph_schema" => "Knowledge Graph Composition".into(),
        "graph_centrality" => {
            let metric = step
                .data
                .as_ref()
                .and_then(|d| d.get("metric"))
                .and_then(|v| v.as_str())
                .unwrap_or("pagerank");
            let label = match metric {
                "pagerank" => "PageRank",
                "betweenness" => "Betweenness",
                "degree" => "Degree",
                "support_ratio" => "Support Ratio",
                other => other,
            };
            format!("Central Concepts Ranking ({label})")
        }
        "graph_communities" => "Thematic Clusters & Communities".into(),
        "graph_patterns" => "Structural Patterns & Contradictions".into(),
        "graph_orphans" => "Orphan & Unlinked Pages".into(),
        "graph_traverse" => "Local Neighborhood Exploration".into(),
        "graph_shortest_path" => "Shortest Relationship Path".into(),
        "graph_compare" => "Graph Structural Comparison".into(),
        "graph_temporal_analysis" => "Knowledge Graph Evolution Over Time".into(),
        "graph_link_candidates" => "Candidate Missing Links".into(),
        "tabular_profile" => "Dataset Profile & Schema".into(),
        "tabular_query" => "Dataset Aggregation & Query".into(),
        "tabular_distribution" => "Column Distribution".into(),
        "tabular_correlation" => "Numeric Correlations".into(),
        "tabular_timeseries" => "Time-Series Trend".into(),
        "tabular_anomalies" => "Statistical Anomalies & Outliers".into(),
        "doc_search" => "Matching Source Documents".into(),
        "doc_read_excerpt" => {
            let path = step
                .params
                .get("pagePath")
                .or_else(|| step.params.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or("Document");
            let stem = path
                .rsplit('/')
                .next()
                .unwrap_or(path)
                .trim_end_matches(".md");
            format!("Source Excerpt: {stem}")
        }
        other => other.to_string(),
    }
}

fn human_category_label(cat: &str) -> &str {
    match cat {
        "graph_structure" => "Knowledge Graph",
        "tabular" => "Dataset",
        "document_match" => "Source Documents",
        "caveat" => "Caveat",
        other => other,
    }
}

fn format_evidence_ref_inline(ev: &EvidenceRef) -> String {
    if let Some(ref pp) = ev.page_path {
        let stem = pp
            .rsplit('/')
            .next()
            .unwrap_or(pp)
            .trim_end_matches(".md");
        format!("[[{stem}]]")
    } else if let Some(ref dp) = ev.dataset_path {
        format!("`{dp}`")
    } else if let Some(ref nid) = ev.node_id {
        let clean = nid.rsplit(':').next().unwrap_or(nid);
        format!("`{clean}`")
    } else {
        ev.kind.clone()
    }
}

fn render_md_table(
    table: &AnalysisTable,
    max_rows: usize,
    page_paths_by_node_id: &HashMap<String, String>,
) -> String {
    if table.columns.is_empty() || table.rows.is_empty() {
        return String::new();
    }

    let has_name_col = table.columns.iter().any(|c| c == "name");
    let has_from_name = table.columns.iter().any(|c| c == "from_name");
    let has_to_name = table.columns.iter().any(|c| c == "to_name");
    let node_id_col = table.columns.iter().position(|c| c == "node_id");
    let name_col = table.columns.iter().position(|c| c == "name");

    // Hide redundant machine-slug ID columns when a human-readable name column exists
    let visible_indices: Vec<usize> = table
        .columns
        .iter()
        .enumerate()
        .filter(|(_, col)| match col.as_str() {
            "node_id" if has_name_col => false,
            "from_id" if has_from_name => false,
            "to_id" if has_to_name => false,
            _ => true,
        })
        .map(|(i, _)| i)
        .collect();

    if visible_indices.is_empty() {
        return String::new();
    }

    let headers: Vec<String> = visible_indices
        .iter()
        .map(|&i| human_column_header(&table.columns[i]))
        .collect();

    let mut md = String::new();
    md.push_str("| ");
    md.push_str(&headers.join(" | "));
    md.push_str(" |\n| ");
    md.push_str(
        &headers
            .iter()
            .map(|_| "---")
            .collect::<Vec<_>>()
            .join(" | "),
    );
    md.push_str(" |\n");
    for row in table.rows.iter().take(max_rows) {
        let row_node_id = node_id_col.and_then(|idx| match row.get(idx) {
            Some(AnalysisCell::String(s)) => Some(s.as_str()),
            _ => None,
        });
        let cells: Vec<String> = visible_indices
            .iter()
            .map(|&ci| {
                let raw = row.get(ci).map(format_cell).unwrap_or_else(|| "—".into());
                if Some(ci) == name_col {
                    if let Some(nid) = row_node_id {
                        if let Some(pp) = page_paths_by_node_id.get(nid) {
                            let stem = pp
                                .rsplit('/')
                                .next()
                                .unwrap_or(pp)
                                .trim_end_matches(".md");
                            return format!("[[{stem}\\|{raw}]]");
                        }
                    }
                }
                raw
            })
            .collect();
        md.push_str("| ");
        md.push_str(&cells.join(" | "));
        md.push_str(" |\n");
    }
    if table.total_rows > max_rows || table.truncated {
        md.push_str(&format!(
            "\n*Showing {} of {} total rows.*\n",
            table.rows.len().min(max_rows),
            table.total_rows
        ));
    }
    md
}

/// Render a portable `AnalysisArtifact` into a publication-ready Cabinet Markdown/MDX
/// report with frontmatter provenance, separated deterministic findings vs. AI interpretations,
/// native Cabinet ` ```echarts ` blocks, and a clean traceable evidence register.
pub fn render_markdown_report(
    artifact: &AnalysisArtifact,
    title_override: Option<&str>,
    include_tables: bool,
    include_evidence: bool,
) -> String {
    let title = title_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&artifact.title);
    let now = Utc::now().to_rfc3339();
    let engines: Vec<String> = {
        let mut set = std::collections::BTreeSet::new();
        for s in &artifact.steps {
            set.insert(s.engine.clone());
        }
        set.into_iter().collect()
    };

    let evidence_by_id: HashMap<&str, &EvidenceRef> = artifact
        .evidence
        .iter()
        .map(|e| (e.id.as_str(), e))
        .collect();

    let mut md = String::new();
    md.push_str("---\n");
    md.push_str(&format!("title: {:?}\n", title));
    if let Some(ref q) = artifact.question {
        md.push_str(&format!("question: {:?}\n", q));
    }
    md.push_str("kind: research-analysis-report\n");
    md.push_str(&format!("analysis_artifact_id: {:?}\n", artifact.id));
    md.push_str(&format!("generated_at: {:?}\n", now));
    md.push_str(&format!("engines: [{}]\n", engines.join(", ")));
    md.push_str(&format!("step_count: {}\n", artifact.steps.len()));
    md.push_str(&format!("evidence_count: {}\n", artifact.evidence.len()));
    md.push_str("---\n\n");

    md.push_str(&format!("# {title}\n\n"));
    if let Some(ref q) = artifact.question {
        if !q.trim().is_empty() {
            md.push_str(&format!("> **Research Question:** {}\n>\n", q.trim()));
        }
    }
    md.push_str(&format!(
        "> **Provenance:** Generated on `{}` from Cabinet AI Research & Knowledge Analysis (`{}`) using {}.\n\n",
        &now[..10],
        &artifact.id[..artifact.id.len().min(8)],
        if engines.is_empty() {
            "deterministic engines".into()
        } else {
            engines
                .iter()
                .map(|e| format!("`{e}`"))
                .collect::<Vec<_>>()
                .join(", ")
        }
    ));

    // Scope
    if !artifact.inputs.is_empty() {
        md.push_str("## Scope & Inputs\n\n");
        for inp in &artifact.inputs {
            let kind_label = match inp.kind.as_str() {
                "wiki_graph" => "Knowledge Graph",
                "subgraph" => "Knowledge Graph Subgraph",
                "dataset" => "Structured Dataset",
                "document" => "Document",
                other => other,
            };
            let sub_info = if inp.subgraph_node_ids.is_empty() {
                String::new()
            } else {
                format!(" ({} selected nodes)", inp.subgraph_node_ids.len())
            };
            md.push_str(&format!("- **{kind_label}:** `{}`{}\n", inp.path, sub_info));
        }
        md.push('\n');
    }

    // 1. Executive Summary & Conclusions
    if !artifact.conclusions.is_empty() {
        md.push_str("## Executive Summary & Interpretations (AI Synthesis)\n\n");
        md.push_str(
            "> *AI-generated interpretations grounded in the deterministic findings and source evidence below.*\n\n",
        );
        for (idx, c) in artifact.conclusions.iter().enumerate() {
            md.push_str(&format!("{}. {}\n", idx + 1, c.summary));
            let resolved_refs: Vec<String> = c
                .evidence_ids
                .iter()
                .filter_map(|eid| evidence_by_id.get(eid.as_str()))
                .map(|ev| format_evidence_ref_inline(ev))
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .take(6)
                .collect();
            if !resolved_refs.is_empty() {
                md.push_str(&format!(
                    "   - **Grounded in:** {}\n",
                    resolved_refs.join(", ")
                ));
            }
            if let Some(ref notes) = c.uncertainty_notes {
                if !notes.trim().is_empty() {
                    md.push_str(&format!("   - **Caveats / uncertainty:** {notes}\n"));
                }
            }
        }
        md.push('\n');
    } else if !artifact.steps.is_empty() {
        md.push_str("## Executive Summary (Deterministic Analysis)\n\n");
        md.push_str(
            "> *Computed directly by Cabinet's deterministic analytical engines without LLM extrapolation.*\n\n",
        );
        let q = artifact.question.as_deref().unwrap_or(title);
        md.push_str(&crate::chat::build_deterministic_summary(
            q,
            &artifact.steps,
            &artifact.evidence,
        ));
        md.push_str("\n\n");
    }

    // 2. Deterministic Findings & Structural Observations (clean, without raw machine IDs)
    let meaningful_obs: Vec<_> = artifact
        .observations
        .iter()
        .filter(|obs| !obs.statement.contains("matched 0 pages"))
        .collect();
    if !meaningful_obs.is_empty() {
        md.push_str("## Key Deterministic Findings\n\n");
        for obs in meaningful_obs {
            md.push_str(&format!(
                "- **{}:** {}\n",
                human_category_label(&obs.category),
                obs.statement
            ));
        }
        md.push('\n');
    }

    // 3. Interactive Charts (native Cabinet ` ```echarts ` blocks)
    if !artifact.visualizations.is_empty() {
        md.push_str("## Visualizations\n\n");
        for viz in &artifact.visualizations {
            md.push_str(&format!("### {}\n\n", viz.title));
            if let Some(ref spec) = viz.echarts_option {
                if let Ok(pretty) = serde_json::to_string_pretty(spec) {
                    md.push_str("```echarts\n");
                    md.push_str(&pretty);
                    md.push_str("\n```\n\n");
                }
            }
        }
    }

    // 4. Detailed Results & Data Tables (skipping empty 0-row steps)
    if include_tables && !artifact.steps.is_empty() {
        let mut rendered_steps = String::new();
        for step in &artifact.steps {
            if step.tool == "doc_read_excerpt" {
                if let Some(ref data) = step.data {
                    if let Some(excerpt) = data.get("excerpt").and_then(|v| v.as_str()) {
                        let path = data
                            .get("pagePath")
                            .or_else(|| data.get("path"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Document");
                        let stem = path
                            .rsplit('/')
                            .next()
                            .unwrap_or(path)
                            .trim_end_matches(".md");
                        let clipped: String = excerpt
                            .trim()
                            .chars()
                            .take(650)
                            .collect();
                        rendered_steps.push_str(&format!("### {}\n\n", human_step_title(step)));
                        rendered_steps.push_str(&format!("Source: [[{stem}]] (`{path}`)\n\n"));
                        for line in clipped.lines() {
                            rendered_steps.push_str(&format!("> {line}\n"));
                        }
                        rendered_steps.push('\n');
                    }
                }
                continue;
            }

            let Some(ref tbl) = step.table else {
                continue;
            };
            if tbl.rows.is_empty() {
                continue;
            }

            let mut page_paths_by_node_id = HashMap::new();
            if let Some(ranked) = step
                .data
                .as_ref()
                .and_then(|d| d.get("ranked"))
                .and_then(|r| r.as_array())
            {
                for item in ranked {
                    if let (Some(id), Some(pp)) = (
                        item.get("id").and_then(|v| v.as_str()),
                        item.get("pagePath").and_then(|v| v.as_str()),
                    ) {
                        if !pp.is_empty() {
                            page_paths_by_node_id.insert(id.to_string(), pp.to_string());
                        }
                    }
                }
            }

            let table_md = render_md_table(tbl, 25, &page_paths_by_node_id);
            if table_md.is_empty() {
                continue;
            }

            let precision_label = match step.precision.as_deref() {
                Some("approximate") => " · Approximate",
                Some("truncated") => " · Truncated",
                _ => " · Exact",
            };
            rendered_steps.push_str(&format!("### {}\n\n", human_step_title(step)));
            rendered_steps.push_str(&format!(
                "*Engine: `{}` · {} ms{}*\n\n",
                step.engine, step.duration_ms, precision_label
            ));
            for caveat in &step.caveats {
                rendered_steps.push_str(&format!("> **Note:** {caveat}\n\n"));
            }
            rendered_steps.push_str(&table_md);
            rendered_steps.push('\n');
        }
        if !rendered_steps.is_empty() {
            md.push_str("## Supporting Data & Analysis Steps\n\n");
            md.push_str(&rendered_steps);
        }
    }

    // 5. Clean Traceable Sources & Evidence Register (deduplicated, no raw machine IDs)
    if include_evidence && !artifact.evidence.is_empty() {
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for ev in &artifact.evidence {
            let dedup_key = (
                ev.page_path.clone().unwrap_or_default(),
                ev.dataset_path.clone().unwrap_or_default(),
                ev.quote.clone().unwrap_or_default(),
                ev.node_id.clone().unwrap_or_default(),
            );
            if !seen.insert(dedup_key) {
                continue;
            }
            // Prefer entries with an actual page, dataset, or quote
            if ev.page_path.is_none()
                && ev.dataset_path.is_none()
                && ev.quote.as_deref().map(|q| q.trim().is_empty()).unwrap_or(true)
            {
                continue;
            }
            items.push(ev);
            if items.len() >= 40 {
                break;
            }
        }

        if !items.is_empty() {
            md.push_str("## Sources & Evidence\n\n");
            for ev in items {
                let target_ref = if let Some(ref pp) = ev.page_path {
                    let stem = pp
                        .rsplit('/')
                        .next()
                        .unwrap_or(pp)
                        .trim_end_matches(".md");
                    format!("[[{stem}]] (`{pp}`)")
                } else if let Some(ref dp) = ev.dataset_path {
                    format!("`{dp}`")
                } else if let Some(ref nid) = ev.node_id {
                    format!("`{nid}`")
                } else {
                    ev.kind.clone()
                };
                let mut badges = Vec::new();
                if let Some(ref p) = ev.provenance {
                    badges.push(p.clone());
                }
                if let Some(c) = ev.confidence {
                    badges.push(format!("confidence {:.0}%", c * 100.0));
                }
                if let Some(ref vs) = ev.validation_status {
                    badges.push(vs.clone());
                }
                let badge_str = if badges.is_empty() {
                    String::new()
                } else {
                    format!(" — *{}*", badges.join(" · "))
                };
                md.push_str(&format!("- {target_ref}{badge_str}\n"));
                if let Some(ref q) = ev.quote {
                    let trimmed = q.trim();
                    if !trimmed.is_empty() {
                        let clipped: String = trimmed
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .chars()
                            .take(280)
                            .collect();
                        md.push_str(&format!("  > {clipped}\n"));
                    }
                }
            }
            md.push('\n');
        }
    }

    md
}

/// Write an `AnalysisArtifact` report atomically into the active Cabinet room.
pub fn export_markdown_report(
    data_dir: &Path,
    artifact: &AnalysisArtifact,
    req: &ExportReportRequest,
) -> CoreResult<ExportReportResponse> {
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&artifact.title);
    let target_path = if let Some(ref p) = req.target_path {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidPath("targetPath cannot be empty".into()));
        }
        if trimmed.ends_with(".md") || trimmed.ends_with(".mdx") {
            trimmed.to_string()
        } else {
            format!("{trimmed}.md")
        }
    } else {
        let slug = slugify(title);
        let date = Utc::now().format("%Y-%m-%d");
        let base = format!("reports/{date}-{slug}.md");
        if artifact.room_path.trim().is_empty() {
            base
        } else {
            format!("{}/{}", artifact.room_path.trim_matches('/'), base)
        }
    };

    let markdown = render_markdown_report(
        artifact,
        Some(title),
        req.include_tables,
        req.include_evidence,
    );
    let write_res = write_page_atomic(data_dir, &target_path, &markdown)?;

    Ok(ExportReportResponse {
        path: write_res.path,
        bytes_written: markdown.len(),
        markdown,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveChartToPageRequest {
    /// Visualization ID inside the session to save (optional when `chartSpec` is supplied).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visualization_id: Option<String>,
    /// Optional explicit chart specification JSON (e.g. after refining in Cabinet's Chart Editor).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chart_spec: Option<serde_json::Value>,
    /// Optional target virtual Markdown path inside the active room (defaults to `<room>/charts/<slug>.md`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    /// `"create"` (new page with frontmatter) or `"append"` (append chart section to an existing page).
    #[serde(default = "default_save_chart_mode")]
    pub mode: String,
    /// Optional section heading or page title (defaults to chart title).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
}

fn default_save_chart_mode() -> String {
    "create".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveChartToPageResponse {
    pub path: String,
    pub mode: String,
    pub bytes_written: usize,
    pub chart_title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateVisualizationRequest {
    /// Updated Cabinet ChartInput / ResolvedChart JSON produced by Cabinet's Chart Editor.
    pub echarts_option: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chart_type: Option<String>,
}

/// Save an AI-generated (or Chart-Editor-refined) visualization into a new or existing
/// Cabinet Markdown/MDX page atomically, preserving chart data, configuration, and
/// traceable analysis provenance.
pub fn save_chart_to_page(
    data_dir: &Path,
    artifact: &AnalysisArtifact,
    req: &SaveChartToPageRequest,
) -> CoreResult<SaveChartToPageResponse> {
    let matched_viz = req
        .visualization_id
        .as_deref()
        .and_then(|vid| artifact.visualizations.iter().find(|v| v.id == vid));

    let chart_spec = req
        .chart_spec
        .clone()
        .or_else(|| matched_viz.and_then(|v| v.echarts_option.clone()))
        .ok_or_else(|| {
            CoreError::InvalidPath(
                "save_chart_to_page requires either a valid visualizationId or chartSpec".into(),
            )
        })?;

    let inferred_title = req
        .heading
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            chart_spec
                .get("title")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .or_else(|| matched_viz.map(|v| v.title.clone()))
        .unwrap_or_else(|| "Analysis Visualization".into());

    let mode = match req.mode.trim().to_ascii_lowercase().as_str() {
        "append" => "append",
        "create" | "new" | "" => "create",
        other => {
            return Err(CoreError::InvalidPath(format!(
                "Unsupported save-chart mode '{other}' (expected 'create' or 'append')"
            )));
        }
    };

    let target_path = if let Some(ref p) = req.target_path {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidPath("targetPath cannot be empty".into()));
        }
        if trimmed.ends_with(".md") || trimmed.ends_with(".mdx") {
            trimmed.to_string()
        } else {
            format!("{trimmed}.md")
        }
    } else {
        let slug = slugify(&inferred_title);
        let date = Utc::now().format("%Y-%m-%d");
        let base = format!("charts/{date}-{slug}.md");
        if artifact.room_path.trim().is_empty() {
            base
        } else {
            format!("{}/{}", artifact.room_path.trim_matches('/'), base)
        }
    };

    // Enforce room-path confinement before reading/writing
    let resolved = cabinet_core::path_policy::resolve_content_path(data_dir, &target_path)?;
    let now = Utc::now().to_rfc3339();
    let pretty_spec = serde_json::to_string_pretty(&chart_spec)
        .map_err(|e| CoreError::Internal(format!("Serialize chart spec: {e}")))?;

    let source_step = matched_viz
        .and_then(|v| v.source_step_id.as_deref())
        .and_then(|sid| artifact.steps.iter().find(|s| s.id == sid));

    let mut provenance_lines = Vec::new();
    provenance_lines.push(format!(
        "- **Analysis Artifact:** `{}` (`{}`)",
        artifact.id,
        &now[..10]
    ));
    if let Some(ref q) = artifact.question {
        if !q.trim().is_empty() {
            provenance_lines.push(format!("- **Research Question:** {}", q.trim()));
        }
    }
    if let Some(step) = source_step {
        provenance_lines.push(format!(
            "- **Engine & Step:** `{}` via `{}` (step `{}`, precision: `{}`)",
            step.tool,
            step.engine,
            step.id,
            step.precision.as_deref().unwrap_or("exact")
        ));
    }
    for inp in &artifact.inputs {
        let hash_note = inp
            .content_hash
            .as_deref()
            .map(|h| format!(" · sha256 `{}`", &h[..h.len().min(12)]))
            .unwrap_or_default();
        let snap_note = inp
            .snapshot_id
            .as_deref()
            .map(|s| format!(" · snapshot `{s}`"))
            .unwrap_or_default();
        provenance_lines.push(format!(
            "- **Source ({}):** `{}`{}{}",
            inp.kind, inp.path, hash_note, snap_note
        ));
    }

    let chart_section = format!(
        "## {inferred_title}\n\n```echarts\n{pretty_spec}\n```\n\n> **Analysis Provenance**\n{}\n",
        provenance_lines
            .iter()
            .map(|l| format!("> {l}"))
            .collect::<Vec<_>>()
            .join("\n")
    );

    let final_markdown = if mode == "append" {
        if !resolved.is_file() {
            return Err(CoreError::NotFound(format!(
                "Cannot append chart: target page '{}' does not exist",
                target_path
            )));
        }
        let existing = std::fs::read_to_string(&resolved)?;
        let sep = if existing.ends_with("\n\n") {
            ""
        } else if existing.ends_with('\n') {
            "\n"
        } else {
            "\n\n"
        };
        format!("{existing}{sep}{chart_section}")
    } else {
        let mut fm = String::new();
        fm.push_str("---\n");
        fm.push_str(&format!("title: {:?}\n", inferred_title));
        fm.push_str("kind: analysis-chart\n");
        fm.push_str(&format!("analysis_artifact_id: {:?}\n", artifact.id));
        if let Some(vid) = req.visualization_id.as_deref() {
            fm.push_str(&format!("visualization_id: {:?}\n", vid));
        }
        if let Some(step) = source_step {
            fm.push_str(&format!("source_step_id: {:?}\n", step.id));
            fm.push_str(&format!("source_tool: {:?}\n", step.tool));
        }
        fm.push_str(&format!("generated_at: {:?}\n", now));
        fm.push_str("---\n\n");
        format!("{fm}# {inferred_title}\n\n```echarts\n{pretty_spec}\n```\n\n## Analysis Provenance\n\n{}\n", provenance_lines.join("\n"))
    };

    let write_res = write_page_atomic(data_dir, &target_path, &final_markdown)?;
    Ok(SaveChartToPageResponse {
        path: write_res.path,
        mode: mode.into(),
        bytes_written: final_markdown.len(),
        chart_title: inferred_title,
    })
}
