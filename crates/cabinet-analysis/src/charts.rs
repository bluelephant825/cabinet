use serde_json::{Value, json};
use uuid::Uuid;

use crate::artifact::{AnalysisCell, AnalysisStep, AnalysisTable, AnalysisVisualization};

fn cell_as_string(cell: &AnalysisCell) -> String {
    match cell {
        AnalysisCell::Null => "(null)".into(),
        AnalysisCell::Bool(b) => b.to_string(),
        AnalysisCell::Int(i) => i.to_string(),
        AnalysisCell::Float(f) => format!("{f:.4}"),
        AnalysisCell::String(s) => s.clone(),
    }
}

fn cell_as_f64(cell: &AnalysisCell) -> Option<f64> {
    match cell {
        AnalysisCell::Int(i) => Some(*i as f64),
        AnalysisCell::Float(f) if f.is_finite() => Some(*f),
        _ => None,
    }
}

fn col_idx(table: &AnalysisTable, name: &str) -> Option<usize> {
    table.columns.iter().position(|c| c == name)
}

/// Build a Cabinet-native `ResolvedChart` JSON spec (`version: 1`) directly from
/// a normalized `AnalysisTable`, keeping data references and chart configuration clean.
pub fn build_category_chart(
    step_id: &str,
    chart_type: &str,
    title: &str,
    table: &AnalysisTable,
    label_col: &str,
    value_cols: &[(&str, &str)],
    max_items: usize,
) -> Option<AnalysisVisualization> {
    let l_idx = col_idx(table, label_col)?;
    let mut val_indices: Vec<(usize, &str)> = Vec::new();
    for &(col_name, series_label) in value_cols {
        if let Some(i) = col_idx(table, col_name) {
            val_indices.push((i, series_label));
        }
    }
    if val_indices.is_empty() || table.rows.is_empty() {
        return None;
    }

    let take = table.rows.len().min(max_items.clamp(1, 40));
    let mut categories = Vec::with_capacity(take);
    let mut series_vals: Vec<Vec<Option<f64>>> = vec![Vec::with_capacity(take); val_indices.len()];

    for row in table.rows.iter().take(take) {
        let mut lbl = row.get(l_idx).map(cell_as_string).unwrap_or_default();
        if lbl.len() > 36 {
            lbl.truncate(33);
            lbl.push_str("...");
        }
        categories.push(lbl);
        for (s_i, &(c_i, _)) in val_indices.iter().enumerate() {
            series_vals[s_i].push(row.get(c_i).and_then(cell_as_f64));
        }
    }

    let series_json: Vec<Value> = val_indices
        .iter()
        .enumerate()
        .map(|(s_i, &(_, s_name))| {
            json!({
                "name": s_name,
                "values": series_vals[s_i],
            })
        })
        .collect();

    let cabinet_chart = json!({
        "version": 1,
        "type": chart_type,
        "title": title,
        "data": {
            "categories": categories,
            "series": series_json,
        },
        "options": {
            "height": 280
        }
    });

    Some(AnalysisVisualization {
        id: format!("viz_{}", &Uuid::new_v4().to_string()[..8]),
        title: title.to_string(),
        chart_type: chart_type.to_string(),
        source_step_id: Some(step_id.to_string()),
        echarts_option: Some(cabinet_chart),
        bindings: Some(json!({
            "category": label_col,
            "values": value_cols.iter().map(|(c, _)| *c).collect::<Vec<_>>(),
        })),
    })
}

/// Build a Cabinet-native correlation `heatmap` spec from `tabular_correlation` output.
pub fn build_correlation_heatmap(
    step_id: &str,
    title: &str,
    table: &AnalysisTable,
) -> Option<AnalysisVisualization> {
    let a_idx = col_idx(table, "column_a")?;
    let b_idx = col_idx(table, "column_b")?;
    let r_idx = col_idx(table, "pearson_r")?;
    if table.rows.is_empty() {
        return None;
    }

    let mut labels: Vec<String> = Vec::new();
    for row in &table.rows {
        for idx in [a_idx, b_idx] {
            if let Some(cell) = row.get(idx) {
                let s = cell_as_string(cell);
                if !labels.contains(&s) {
                    labels.push(s);
                }
            }
        }
    }
    if labels.len() < 2 {
        return None;
    }

    let mut values: Vec<Value> = Vec::new();
    for i in 0..labels.len() {
        values.push(json!([i, i, 1.0]));
    }
    for row in &table.rows {
        let a = row.get(a_idx).map(cell_as_string).unwrap_or_default();
        let b = row.get(b_idx).map(cell_as_string).unwrap_or_default();
        if let (Some(ai), Some(bi), Some(r)) = (
            labels.iter().position(|x| x == &a),
            labels.iter().position(|x| x == &b),
            row.get(r_idx).and_then(cell_as_f64),
        ) {
            values.push(json!([ai, bi, r]));
            values.push(json!([bi, ai, r]));
        }
    }

    let cabinet_chart = json!({
        "version": 1,
        "type": "heatmap",
        "title": title,
        "data": {
            "xCategories": labels,
            "yCategories": labels,
            "values": values,
        },
        "options": {
            "height": 300
        }
    });

    Some(AnalysisVisualization {
        id: format!("viz_{}", &Uuid::new_v4().to_string()[..8]),
        title: title.to_string(),
        chart_type: "heatmap".to_string(),
        source_step_id: Some(step_id.to_string()),
        echarts_option: Some(cabinet_chart),
        bindings: Some(json!({ "x": "column_a", "y": "column_b", "value": "pearson_r" })),
    })
}

/// Automatically generate validated Cabinet-native ECharts visualizations for
/// the executed analytical steps (tabular, graph centrality, communities, schema, timeseries).
pub fn auto_suggest_visualizations(steps: &[AnalysisStep]) -> Vec<AnalysisVisualization> {
    let mut out = Vec::new();
    for step in steps {
        let Some(ref table) = step.table else {
            continue;
        };
        if table.rows.is_empty() {
            continue;
        }
        let viz = match step.tool.as_str() {
            "graph_centrality" => {
                let metric = step
                    .params
                    .get("metric")
                    .and_then(|v| v.as_str())
                    .unwrap_or("pagerank");
                build_category_chart(
                    &step.id,
                    "bar",
                    &format!("Top Knowledge Graph Nodes ({metric})"),
                    table,
                    "name",
                    &[("score", metric)],
                    15,
                )
            }
            "graph_communities" => build_category_chart(
                &step.id,
                "bar",
                "Knowledge Graph Community Sizes",
                table,
                "top_hubs",
                &[("size", "Nodes")],
                12,
            )
            .or_else(|| {
                build_category_chart(
                    &step.id,
                    "bar",
                    "Knowledge Graph Community Sizes",
                    table,
                    "community",
                    &[("size", "Nodes")],
                    12,
                )
            }),
            "graph_schema" => {
                // Filter node-type rows for a clean distribution chart
                let node_rows: Vec<Vec<AnalysisCell>> = table
                    .rows
                    .iter()
                    .filter(|r| matches!(r.first(), Some(AnalysisCell::String(s)) if s == "node"))
                    .cloned()
                    .collect();
                if node_rows.len() >= 2 {
                    let sub_table = AnalysisTable {
                        columns: table.columns.clone(),
                        column_types: table.column_types.clone(),
                        total_rows: node_rows.len(),
                        rows: node_rows,
                        truncated: false,
                    };
                    build_category_chart(
                        &step.id,
                        "bar",
                        "Knowledge Graph Composition by Node Type",
                        &sub_table,
                        "type",
                        &[("count", "Nodes")],
                        12,
                    )
                } else {
                    None
                }
            }
            "graph_temporal_analysis" => build_category_chart(
                &step.id,
                "line",
                "Knowledge Graph Evolution Over Time",
                table,
                "period",
                &[
                    ("cumulative_nodes", "Cumulative Nodes"),
                    ("cumulative_edges", "Cumulative Edges"),
                ],
                30,
            ),
            "graph_link_candidates" => build_category_chart(
                &step.id,
                "bar",
                "Top Structural Link Candidates",
                table,
                "node_b_name",
                &[("score", "Score")],
                15,
            ),
            "graph_semantic_bridges" => build_category_chart(
                &step.id,
                "bar",
                "Candidate Semantic Bridges (Cosine Similarity — Review Required)",
                table,
                "target_name",
                &[("cosine_similarity", "Cosine Similarity")],
                12,
            ),
            "graph_semantic_clusters" => build_category_chart(
                &step.id,
                "bar",
                "Semantic Clusters (Related Documents, Entities & Claims)",
                table,
                "cluster_id",
                &[("size", "Items")],
                12,
            ),
            "graph_personalized_pagerank" => build_category_chart(
                &step.id,
                "bar",
                "Personalized PageRank Relevance Scores",
                table,
                "name",
                &[("ppr_score", "PPR Score")],
                15,
            ),
            "graph_contradiction_cascade" => build_category_chart(
                &step.id,
                "bar",
                "Contradiction & Claim-Cascade Downstream Impact",
                table,
                "name",
                &[("impact_score", "Impact Score")],
                15,
            ),
            "graph_k_core" => {
                // Prefer the k-core shell distribution histogram from step.data["shells"] when present
                if let Some(shells) = step
                    .data
                    .as_ref()
                    .and_then(|d| d.get("shells"))
                    .and_then(|v| v.as_array())
                {
                    if shells.len() >= 2 {
                        let shell_rows: Vec<Vec<AnalysisCell>> = shells
                            .iter()
                            .map(|s| {
                                let k = s.get("core").and_then(|v| v.as_i64()).unwrap_or(0);
                                let cnt = s.get("nodeCount").and_then(|v| v.as_i64()).unwrap_or(0);
                                vec![
                                    AnalysisCell::String(format!("k={k}")),
                                    AnalysisCell::Int(cnt),
                                ]
                            })
                            .collect();
                        let shell_table = AnalysisTable {
                            columns: vec!["shell".into(), "nodes".into()],
                            column_types: vec!["string".into(), "i64".into()],
                            total_rows: shell_rows.len(),
                            rows: shell_rows,
                            truncated: false,
                        };
                        build_category_chart(
                            &step.id,
                            "bar",
                            "k-Core Shell Distribution (Backbone vs Periphery)",
                            &shell_table,
                            "shell",
                            &[("nodes", "Nodes")],
                            20,
                        )
                    } else {
                        build_category_chart(
                            &step.id,
                            "bar",
                            "Top k-Core Backbone Nodes",
                            table,
                            "name",
                            &[("core_number", "Core Number")],
                            15,
                        )
                    }
                } else {
                    build_category_chart(
                        &step.id,
                        "bar",
                        "Top k-Core Backbone Nodes",
                        table,
                        "name",
                        &[("core_number", "Core Number")],
                        15,
                    )
                }
            }
            "tabular_anomalies" => {
                let lbl = table
                    .columns
                    .get(1)
                    .map(String::as_str)
                    .unwrap_or("label");
                build_category_chart(
                    &step.id,
                    "bar",
                    "Detected Tabular Anomalies (Deviation Score)",
                    table,
                    lbl,
                    &[("deviation_score", "Deviation")],
                    20,
                )
            }
            "tabular_timeseries" => build_category_chart(
                &step.id,
                "line",
                "Time Series Trend",
                table,
                "period",
                &[("value", "Value")],
                30,
            ),
            "tabular_distribution" => {
                let label_col = if col_idx(table, "bucket").is_some() {
                    "bucket"
                } else {
                    "value"
                };
                let col_name = step
                    .params
                    .get("column")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Column");
                build_category_chart(
                    &step.id,
                    "bar",
                    &format!("Distribution of {col_name}"),
                    table,
                    label_col,
                    &[("count", "Count")],
                    20,
                )
            }
            "tabular_correlation" => {
                build_correlation_heatmap(&step.id, "Numeric Correlation Matrix", table)
            }
            "tabular_query" => {
                // Pick the first string-like column as category and up to 2 numeric columns as series.
                let str_col = table.columns.iter().enumerate().find_map(|(i, name)| {
                    let is_str = table
                        .column_types
                        .get(i)
                        .map(|t| t == "String" || t == "str")
                        .unwrap_or(false)
                        || matches!(table.rows[0].get(i), Some(AnalysisCell::String(_)));
                    if is_str { Some(name.as_str()) } else { None }
                });
                let num_cols: Vec<&str> = table
                    .columns
                    .iter()
                    .enumerate()
                    .filter_map(|(i, name)| {
                        let is_num = matches!(
                            table.rows[0].get(i),
                            Some(AnalysisCell::Int(_) | AnalysisCell::Float(_))
                        );
                        if is_num { Some(name.as_str()) } else { None }
                    })
                    .take(2)
                    .collect();
                if let (Some(cat), false) = (str_col, num_cols.is_empty()) {
                    let pairs: Vec<(&str, &str)> = num_cols.iter().map(|&c| (c, c)).collect();
                    build_category_chart(
                        &step.id,
                        "bar",
                        "Query Result Comparison",
                        table,
                        cat,
                        &pairs,
                        20,
                    )
                } else {
                    None
                }
            }
            _ => None,
        };
        if let Some(v) = viz {
            out.push(v);
        }
        if out.len() >= 4 {
            break;
        }
    }
    out
}
