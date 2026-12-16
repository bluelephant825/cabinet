use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use tempfile::NamedTempFile;
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::assets::{write_asset_atomic, write_uploaded_asset_atomic};
use crate::error::{CoreError, CoreResult};
use crate::files::write_page_atomic;
use crate::markdown::split_frontmatter;
use crate::path_policy::{is_hidden_entry, normalize_virtual_path, resolve_content_path};

const ORDER_SIDECAR: &str = ".cabinet-order.yaml";
const ORDER_GAP: f64 = 100.0;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFileRequest {
    pub parent_path: Option<String>,
    #[serde(rename = "type")]
    pub file_type: Option<String>,
    pub name: Option<String>,
    pub ext: Option<String>,
    pub google_url: Option<String>,
    pub template: Option<String>,
    pub chart_type: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFileResponse {
    pub ok: bool,
    pub path: String,
    pub is_page: bool,
}

#[derive(Debug)]
pub enum CreateFileError {
    BadRequest(String),
    Forbidden(String),
    Conflict(String),
    Core(CoreError),
}

impl From<CoreError> for CreateFileError {
    fn from(value: CoreError) -> Self {
        Self::Core(value)
    }
}

pub fn slugify_file_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut prev_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

fn sanitize_base_name(name: &str) -> String {
    let mut cleaned = String::with_capacity(name.len());
    for ch in name.chars() {
        let code = ch as u32;
        if code <= 0x1f
            || code == 0x7f
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            cleaned.push('-');
        } else {
            cleaned.push(ch);
        }
    }
    // Collapse repeated dots (`..+` -> `-`) and whitespace (`\s+` -> ` `).
    let mut no_dot_runs = String::with_capacity(cleaned.len());
    let mut dot_count = 0usize;
    for ch in cleaned.chars() {
        if ch == '.' {
            dot_count += 1;
        } else {
            if dot_count >= 2 {
                no_dot_runs.push('-');
            } else if dot_count == 1 {
                no_dot_runs.push('.');
            }
            dot_count = 0;
            no_dot_runs.push(ch);
        }
    }
    if dot_count >= 2 {
        no_dot_runs.push('-');
    } else if dot_count == 1 {
        no_dot_runs.push('.');
    }

    no_dot_runs.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn strip_suffix_ci<'a>(s: &'a str, suffix: &str) -> &'a str {
    if s.len() >= suffix.len() && s[s.len() - suffix.len()..].eq_ignore_ascii_case(suffix) {
        &s[..s.len() - suffix.len()]
    } else {
        s
    }
}

fn strip_last_extension(s: &str) -> &str {
    match s.rfind('.') {
        Some(idx) if idx > 0 && idx + 1 < s.len() => &s[..idx],
        _ => s,
    }
}

fn unique_file_path(parent_resolved: &Path, base: &str, ext: &str) -> (String, PathBuf) {
    let mut filename = format!("{base}{ext}");
    let mut abs = parent_resolved.join(&filename);
    let mut counter = 1usize;
    while abs.exists() {
        filename = format!("{base}-{counter}{ext}");
        abs = parent_resolved.join(&filename);
        counter += 1;
    }
    (filename, abs)
}

fn assert_writable_virtual_path(data_dir: &Path, virtual_path: &str) -> Result<(), CreateFileError> {
    let norm = normalize_virtual_path(virtual_path);
    if norm.is_empty() {
        return Ok(());
    }
    // LLM Wiki raw capture protection (`wiki/raw/...` or `<room>/wiki/raw/...`).
    let segs: Vec<&str> = norm.split('/').collect();
    for window in segs.windows(2) {
        if window == ["wiki", "raw"] {
            return Err(CreateFileError::Forbidden(
                "\"Raw evidence\" is connected read-only, so editing is disabled here.".into(),
            ));
        }
    }

    // Check root and room-scoped `.agents/.config/knowledge-sources.json` for read-only inline mounts.
    let mut candidate_files = vec![
        data_dir
            .join(".agents")
            .join(".config")
            .join("knowledge-sources.json"),
    ];
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                let name = entry.file_name();
                if !name.to_string_lossy().starts_with('.') {
                    candidate_files.push(
                        entry
                            .path()
                            .join(".agents")
                            .join(".config")
                            .join("knowledge-sources.json"),
                    );
                }
            }
        }
    }

    for cfg_path in candidate_files {
        let Ok(raw) = fs::read_to_string(&cfg_path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<JsonValue>(&raw) else {
            continue;
        };
        let Some(sources) = parsed.get("sources").and_then(|v| v.as_array()) else {
            continue;
        };
        for src in sources {
            let surface = src.get("surface").and_then(|v| v.as_str()).unwrap_or("");
            let policy = src.get("policy").and_then(|v| v.as_str()).unwrap_or("");
            let tree_path = src
                .get("treePath")
                .and_then(|v| v.as_str())
                .map(normalize_virtual_path)
                .unwrap_or_default();
            if surface == "inline" && policy == "read-only" && !tree_path.is_empty() {
                let prefix = format!("{tree_path}/");
                if norm.starts_with(&prefix) {
                    let name = src
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&tree_path);
                    return Err(CreateFileError::Forbidden(format!(
                        "\"{name}\" is connected read-only, so editing is disabled here."
                    )));
                }
            }
        }
    }
    Ok(())
}

fn read_sidecar_orders(parent_dir: &Path) -> BTreeMap<String, f64> {
    let sidecar_path = parent_dir.join(ORDER_SIDECAR);
    let Ok(raw) = fs::read_to_string(&sidecar_path) else {
        return BTreeMap::new();
    };
    let Ok(val) = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&raw) else {
        return BTreeMap::new();
    };
    let Some(map) = val.as_mapping() else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for (k, v) in map {
        if let (Some(key), Some(num)) = (k.as_str(), v.as_f64()) {
            out.insert(key.to_string(), num);
        }
    }
    out
}

fn write_sidecar_order(parent_dir: &Path, filename: &str, order: f64) -> CoreResult<()> {
    let mut map = read_sidecar_orders(parent_dir);
    map.insert(filename.to_string(), order);
    let mut yaml_map = serde_yaml_ng::Mapping::new();
    for (k, v) in map {
        let num_val = if v.fract() == 0.0 {
            serde_yaml_ng::Value::Number(serde_yaml_ng::Number::from(v as i64))
        } else {
            serde_yaml_ng::to_value(v).unwrap_or(serde_yaml_ng::Value::Null)
        };
        yaml_map.insert(serde_yaml_ng::Value::String(k), num_val);
    }
    let serialized = serde_yaml_ng::to_string(&serde_yaml_ng::Value::Mapping(yaml_map))
        .map_err(|e| CoreError::Internal(format!("order sidecar yaml error: {e}")))?;

    fs::create_dir_all(parent_dir)?;
    let mut tmp = NamedTempFile::new_in(parent_dir)?;
    tmp.write_all(serialized.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(parent_dir.join(ORDER_SIDECAR))
        .map_err(|e| CoreError::Io(e.error))?;
    Ok(())
}

fn append_order(parent_dir: &Path) -> f64 {
    let sidecar = read_sidecar_orders(parent_dir);
    let mut max_order: Option<f64> = sidecar.values().copied().reduce(f64::max);

    if let Ok(entries) = fs::read_dir(parent_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if is_hidden_entry(&name)
                || name == "CLAUDE.md"
                || name == "index.md"
                || name == "index.mdx"
            {
                continue;
            }
            let path = entry.path();
            let md_candidate = if path.is_dir() {
                let idx_mdx = path.join("index.mdx");
                let idx_md = path.join("index.md");
                if idx_mdx.is_file() {
                    Some(idx_mdx)
                } else if idx_md.is_file() {
                    Some(idx_md)
                } else {
                    None
                }
            } else if name.ends_with(".md") || name.ends_with(".mdx") {
                Some(path)
            } else {
                None
            };
            if let Some(md_path) = md_candidate {
                if let Ok(raw) = fs::read_to_string(&md_path) {
                    let (fm, _) = split_frontmatter(&raw);
                    if let Some(ord) = fm.order {
                        max_order = Some(max_order.map_or(ord, |cur| cur.max(ord)));
                    }
                }
            }
        }
    }

    match max_order {
        Some(m) if m.is_finite() => m + ORDER_GAP,
        _ => ORDER_GAP,
    }
}

fn escape_latex_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str("\\textbackslash{}"),
            '%' | '&' | '_' | '#' | '$' | '{' | '}' => {
                out.push('\\');
                out.push(ch);
            }
            '~' => out.push_str("\\textasciitilde{}"),
            '^' => out.push_str("\\textasciicircum{}"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_typst_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if matches!(
            ch,
            '\\' | '*' | '_' | '`' | '$' | '@' | '#' | '<' | '>' | '[' | ']' | '='
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn latex_starter(title: &str) -> String {
    let trimmed = title.trim();
    let safe_title = escape_latex_text(if trimmed.is_empty() { "Untitled" } else { trimmed });
    format!(
        "\\documentclass{{article}}\n\\title{{{safe_title}}}\n\\date{{\\today}}\n\n\\begin{{document}}\n\\maketitle\n\n\\section{{Introduction}}\nStart writing your \\LaTeX{{}} document here.\n\n\\end{{document}}\n"
    )
}

fn typst_starter(title: &str) -> String {
    let trimmed = title.trim();
    let safe_title = escape_typst_text(if trimmed.is_empty() { "Untitled" } else { trimmed });
    format!("= {safe_title}\n\nStart writing your Typst document here.\n")
}

fn format_page_document(
    fm_obj: &serde_json::Map<String, JsonValue>,
    body: &str,
) -> CoreResult<String> {
    let json_str = serde_json::to_string(&JsonValue::Object(fm_obj.clone()))
        .map_err(|e| CoreError::Internal(format!("frontmatter json error: {e}")))?;
    let yaml_val: serde_yaml_ng::Value = serde_yaml_ng::from_str(&json_str)
        .map_err(|e| CoreError::Internal(format!("frontmatter yaml parse error: {e}")))?;
    let yaml_str = serde_yaml_ng::to_string(&yaml_val)
        .map_err(|e| CoreError::Internal(format!("frontmatter yaml serialize error: {e}")))?;
    let trimmed = body.trim_start_matches('\n');
    if trimmed.is_empty() {
        Ok(format!("---\n{yaml_str}---\n"))
    } else {
        Ok(format!("---\n{yaml_str}---\n\n{trimmed}"))
    }
}

fn build_chart_spec(chart_type: &str, title: &str) -> Option<JsonValue> {
    let geometry = json!({
        "type": "FeatureCollection",
        "features": [{
            "type": "Feature",
            "properties": { "name": "Region A" },
            "geometry": {
                "type": "Polygon",
                "coordinates": [[[0, 0], [0, 5], [5, 5], [5, 0], [0, 0]]]
            }
        }]
    });
    let xyz = json!({
        "series": [{ "name": "Samples", "points": [[0, 0, 1], [1, 0, 3], [0, 1, 2], [1, 1, 4]] }]
    });
    let routes = json!({
        "paths": [{ "name": "Route", "points": [[0, 0], [1, 2], [3, 1]] }]
    });
    let calendar = json!({
        "values": [
            { "date": "2026-01-01", "value": 3 },
            { "date": "2026-01-02", "value": 8 },
            { "date": "2026-01-03", "value": 5 }
        ]
    });
    let category = json!({
        "categories": ["A", "B", "C"],
        "series": [{ "name": "Values", "values": [10, 20, 15] }]
    });

    let data = match chart_type {
        "bar" => json!({
            "categories": ["Q1", "Q2", "Q3", "Q4"],
            "series": [{ "name": "2026", "values": [120, 155, 148, 190] }]
        }),
        "line" => json!({
            "categories": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
            "series": [{ "name": "Visits", "values": [120, 210, 185, 290, 340, 180, 220] }]
        }),
        "area" => json!({
            "categories": ["Jan", "Feb", "Mar", "Apr", "May", "Jun"],
            "series": [{ "name": "GB used", "values": [42, 55, 61, 80, 95, 120] }]
        }),
        "pie" => json!({
            "categories": ["Chrome", "Safari", "Firefox", "Edge", "Other"],
            "series": [{ "name": "Share", "values": [63, 19, 8, 6, 4] }]
        }),
        "donut" => json!({
            "categories": ["Engineering", "Marketing", "Operations", "Other"],
            "series": [{ "name": "Budget", "values": [52, 24, 16, 8] }]
        }),
        "scatter" => json!({
            "series": [{ "name": "Region A", "points": [[10, 42], [20, 51], [30, 49], [40, 63], [50, 70]] }]
        }),
        "radar" => json!({
            "indicators": [
                { "name": "Speed", "max": 10 },
                { "name": "Quality", "max": 10 },
                { "name": "Reach", "max": 10 },
                { "name": "Cost", "max": 10 }
            ],
            "series": [{ "name": "Current", "values": [7, 8, 5, 6] }]
        }),
        "heatmap" => json!({
            "xCategories": ["Mon", "Tue", "Wed", "Thu", "Fri"],
            "yCategories": ["Morning", "Afternoon", "Evening"],
            "values": [
                [0, 0, 5], [1, 0, 8], [2, 0, 6], [3, 0, 9], [4, 0, 4],
                [0, 1, 9], [1, 1, 12], [2, 1, 10], [3, 1, 14], [4, 1, 8],
                [0, 2, 3], [1, 2, 6], [2, 2, 7], [3, 2, 5], [4, 2, 2]
            ]
        }),
        "treemap" => json!({
            "nodes": [
                { "name": "Documents", "children": [{ "name": "Reports", "value": 42 }, { "name": "Notes", "value": 18 }] },
                { "name": "Media", "children": [{ "name": "Images", "value": 60 }, { "name": "Video", "value": 95 }] }
            ]
        }),
        "map" => json!({
            "regions": [{ "name": "Region A", "value": 42 }],
            "geometry": {
                "type": "FeatureCollection",
                "features": [{
                    "type": "Feature",
                    "properties": { "name": "Region A" },
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]]
                    }
                }]
            }
        }),
        "candlestick" => json!({
            "categories": ["Mon", "Tue", "Wed"],
            "series": [{
                "name": "Price",
                "values": [
                    { "open": 20, "close": 34, "low": 10, "high": 38 },
                    { "open": 34, "close": 30, "low": 24, "high": 40 },
                    { "open": 30, "close": 45, "low": 28, "high": 48 }
                ]
            }]
        }),
        "boxplot" => json!({
            "categories": ["East", "West"],
            "series": [{
                "name": "Latency ms",
                "values": [
                    { "min": 12, "q1": 20, "median": 34, "q3": 48, "max": 60 },
                    { "min": 15, "q1": 26, "median": 38, "q3": 52, "max": 70 }
                ],
                "outliers": [[1, 95]]
            }]
        }),
        "graph" => json!({
            "nodes": [
                { "id": "a", "name": "API", "value": 10 },
                { "id": "b", "name": "Worker", "value": 8 },
                { "id": "c", "name": "Store", "value": 6 }
            ],
            "links": [
                { "source": "a", "target": "b", "value": 3 },
                { "source": "b", "target": "c", "value": 2 },
                { "source": "c", "target": "a", "value": 1 }
            ]
        }),
        "lines" => json!({
            "paths": [
                { "name": "Route A", "points": [[0, 0], [1, 2], [2, 1]] },
                { "name": "Route B", "points": [[0, 1], [1, 0], [2, 2]] }
            ]
        }),
        "tree" => json!({
            "nodes": [{
                "name": "Root",
                "children": [
                    { "name": "Engineering", "children": [{ "name": "Platform", "value": 8 }, { "name": "Apps", "value": 6 }] },
                    { "name": "Operations", "children": [{ "name": "Support", "value": 4 }] }
                ]
            }]
        }),
        "sunburst" => json!({
            "nodes": [{
                "name": "Root",
                "children": [
                    { "name": "Docs", "children": [{ "name": "Reports", "value": 30 }, { "name": "Notes", "value": 20 }] },
                    { "name": "Media", "children": [{ "name": "Images", "value": 45 }, { "name": "Video", "value": 55 }] }
                ]
            }]
        }),
        "parallel" => json!({
            "dimensions": [
                { "name": "CPU cores", "type": "value" },
                { "name": "Tier", "type": "category", "categories": ["standard", "large"] },
                { "name": "Provisioned", "type": "time" }
            ],
            "series": [{
                "name": "Servers",
                "rows": [
                    [8, "standard", 1735689600000_i64],
                    [16, "large", 1738368000000_i64],
                    [32, "large", 1740787200000_i64]
                ]
            }]
        }),
        "sankey" => json!({
            "nodes": [{ "id": "a", "name": "Edge" }, { "id": "b", "name": "App" }, { "id": "c", "name": "DB" }],
            "links": [{ "source": "a", "target": "b", "value": 60 }, { "source": "b", "target": "c", "value": 40 }]
        }),
        "chord" => json!({
            "nodes": [{ "id": "a", "name": "AMER" }, { "id": "b", "name": "EMEA" }, { "id": "c", "name": "APAC" }],
            "links": [
                { "source": "a", "target": "b", "value": 12 },
                { "source": "b", "target": "c", "value": 8 },
                { "source": "c", "target": "a", "value": 6 }
            ]
        }),
        "funnel" => json!({
            "categories": ["Visited", "Signed up", "Activated"],
            "series": [{ "name": "Users", "values": [100, 65, 30] }]
        }),
        "gauge" => json!({
            "min": 0,
            "max": 100,
            "values": [{ "name": "CPU", "value": 62 }]
        }),
        "pictorialBar" => {
            return Some(json!({
                "version": 1,
                "type": "pictorialBar",
                "title": title,
                "options": { "symbol": "rect" },
                "data": {
                    "categories": ["Jan", "Feb", "Mar", "Apr"],
                    "series": [{ "name": "Units", "values": [12, 20, 15, 28] }]
                }
            }));
        }
        "themeRiver" => json!({
            "values": [
                { "date": "2026-01-01", "name": "News", "value": 10 },
                { "date": "2026-01-02", "name": "News", "value": 16 },
                { "date": "2026-01-03", "name": "News", "value": 9 },
                { "date": "2026-01-01", "name": "Releases", "value": 4 },
                { "date": "2026-01-02", "name": "Releases", "value": 8 },
                { "date": "2026-01-03", "name": "Releases", "value": 12 }
            ]
        }),
        "effectScatter" => json!({
            "series": [{ "name": "Alerts", "points": [[10, 42], [30, 55], [50, 70]] }]
        }),
        "calendarHeatmap" | "calendarScatter" => calendar,
        "matrix" => json!({
            "xCategories": ["A", "B"],
            "yCategories": ["X", "Y"],
            "values": [[0, 0, 2], [1, 0, 5], [0, 1, 8], [1, 1, 3]]
        }),
        "range" => json!({
            "categories": ["Build", "Test"],
            "values": [
                { "name": "Build", "category": "Build", "start": 1, "end": 5 },
                { "name": "Test", "category": "Test", "start": 4, "end": 7 }
            ]
        }),
        "errorBar" => json!({
            "categories": ["A", "B"],
            "values": [
                { "name": "A", "category": "A", "value": 10, "low": 8, "high": 13 },
                { "name": "B", "category": "B", "value": 15, "low": 12, "high": 19 }
            ]
        }),
        "violin" => json!({
            "series": [
                { "name": "A", "samples": [1, 2, 2, 3, 3, 4, 6] },
                { "name": "B", "samples": [2, 3, 4, 4, 5, 5, 7] }
            ]
        }),
        "waterfall" => json!({
            "categories": ["Start", "Gain", "Cost", "Recovery"],
            "series": [{ "name": "Change", "values": [20, 8, -5, 10] }]
        }),
        "composite" => json!({
            "layout": "overlay",
            "panels": [
                { "id": "volume", "type": "bar", "data": category },
                {
                    "id": "trend",
                    "type": "line",
                    "data": {
                        "categories": ["A", "B", "C"],
                        "series": [{ "name": "Trend", "values": [12, 18, 17] }]
                    }
                }
            ]
        }),
        "geoScatter" => json!({
            "geometry": geometry,
            "series": [{ "name": "Sites", "points": [[1, 1, 10], [3, 3, 20]] }]
        }),
        "geoLines" => json!({
            "geometry": geometry,
            "paths": [{ "name": "Route", "points": [[0, 0], [1, 2], [3, 1]] }]
        }),
        "bubble" | "bar3D" | "scatter3D" | "line3D" => xyz,
        "surface" => json!({
            "x": [-1, 0, 1],
            "y": [-1, 0, 1],
            "values": [[2, 1, 2], [1, 0, 1], [2, 1, 2]]
        }),
        "map3D" => json!({
            "geometry": geometry,
            "regions": [{ "name": "Region A", "value": 20 }]
        }),
        "globe" => {
            return Some(json!({
                "version": 1,
                "type": "globe",
                "title": title,
                "options": { "camera": { "distance": 150 } },
                "data": {
                    "points": [{ "name": "Site", "longitude": 45, "latitude": 20, "altitude": 8, "value": 10 }]
                }
            }));
        }
        "lines3D" => {
            return Some(json!({
                "version": 1,
                "type": "lines3D",
                "title": title,
                "options": { "camera": { "distance": 150 } },
                "data": {
                    "paths": [{ "name": "Route", "points": [[0, 0, 10], [45, 30, 10], [90, 0, 10]] }]
                }
            }));
        }
        "scatterGL" => json!({
            "series": [{ "name": "Samples", "points": [[0, 0], [1, 2], [2, 1]] }]
        }),
        "linesGL" => routes,
        "flowGL" => json!({
            "vectors": [[0, 0, 1, 0.5], [1, 0, 0.5, 1], [0, 1, 1, -0.5], [1, 1, -0.5, 1]]
        }),
        "graphGL" => json!({
            "nodes": [{ "id": "a", "x": 0, "y": 0 }, { "id": "b", "x": 1, "y": 2 }, { "id": "c", "x": 2, "y": 0 }],
            "links": [{ "source": "a", "target": "b", "value": 1 }, { "source": "b", "target": "c", "value": 2 }]
        }),
        _ => return None,
    };

    Some(json!({
        "version": 1,
        "type": chart_type,
        "title": title,
        "data": data
    }))
}

fn new_doc_node_id(prefix: &str) -> String {
    let raw = Uuid::new_v4().simple().to_string();
    format!("{prefix}-{}", &raw[..8])
}

fn build_pdf_composition(template: &str, title: &str) -> JsonValue {
    let doc_id = new_doc_node_id("doc");
    let kind = template.trim();
    if kind == "invoice" || kind.starts_with("invoice-") {
        json!({
            "schemaVersion": 1,
            "documentId": doc_id,
            "catalogVersion": "1.0.0",
            "title": title,
            "page": {
                "size": "A4",
                "orientation": "portrait",
                "margins": { "top": 56, "right": 48, "bottom": 56, "left": 48 }
            },
            "theme": "professional",
            "footer": [
                { "type": "page-number", "id": new_doc_node_id("page-number"), "props": { "align": "center" } }
            ],
            "body": [
                { "type": "heading", "id": new_doc_node_id("heading"), "props": { "level": 1, "text": title } },
                {
                    "type": "key-value",
                    "id": new_doc_node_id("key-value"),
                    "data": {
                        "entries": [
                            { "key": "Invoice #", "value": "0001" },
                            { "key": "Date", "value": "" },
                            { "key": "Bill to", "value": "" },
                            { "key": "From", "value": "" }
                        ]
                    }
                },
                { "type": "divider", "id": new_doc_node_id("divider") },
                {
                    "type": "table",
                    "id": new_doc_node_id("table"),
                    "props": { "variant": "line", "header": true },
                    "data": {
                        "columns": ["Item", "Qty", "Price", "Total"],
                        "rows": [["Service", "1", "0.00", "0.00"]]
                    }
                },
                {
                    "type": "key-value",
                    "id": new_doc_node_id("key-value"),
                    "data": {
                        "entries": [
                            { "key": "Subtotal", "value": "0.00" },
                            { "key": "Tax", "value": "0.00" },
                            { "key": "Total", "value": "0.00" }
                        ]
                    }
                },
                { "type": "text", "id": new_doc_node_id("text"), "props": { "text": "Payment terms: due on receipt." } }
            ]
        })
    } else if kind == "report" || kind.starts_with("report-") {
        json!({
            "schemaVersion": 1,
            "documentId": doc_id,
            "catalogVersion": "1.0.0",
            "title": title,
            "page": {
                "size": "A4",
                "orientation": "portrait",
                "margins": { "top": 56, "right": 48, "bottom": 56, "left": 48 }
            },
            "theme": "professional",
            "header": [
                { "type": "text", "id": new_doc_node_id("text"), "props": { "text": title, "align": "left", "fontSize": 9 } }
            ],
            "footer": [
                { "type": "page-number", "id": new_doc_node_id("page-number"), "props": { "align": "center" } }
            ],
            "body": [
                { "type": "heading", "id": new_doc_node_id("heading"), "props": { "level": 1, "text": title } },
                { "type": "text", "id": new_doc_node_id("text"), "props": { "text": "Summary goes here." } },
                {
                    "type": "chart",
                    "id": new_doc_node_id("chart"),
                    "props": { "height": 220 },
                    "data": {
                        "version": 1,
                        "type": "bar",
                        "title": "Key metric",
                        "data": {
                            "categories": ["A", "B", "C"],
                            "series": [{ "name": "Key metric", "values": [4, 7, 5] }]
                        }
                    }
                },
                {
                    "type": "table",
                    "id": new_doc_node_id("table"),
                    "props": { "variant": "line", "header": true },
                    "data": {
                        "columns": ["Metric", "Value"],
                        "rows": [["Total", "16"]]
                    }
                },
                { "type": "callout", "id": new_doc_node_id("callout"), "props": { "variant": "info", "title": "Note", "text": "Add findings here." } }
            ]
        })
    } else {
        json!({
            "schemaVersion": 1,
            "documentId": doc_id,
            "catalogVersion": "1.0.0",
            "title": title,
            "page": {
                "size": "A4",
                "orientation": "portrait",
                "margins": { "top": 56, "right": 48, "bottom": 56, "left": 48 }
            },
            "theme": "professional",
            "footer": [
                { "type": "page-number", "id": new_doc_node_id("page-number"), "props": { "align": "center" } }
            ],
            "body": [
                { "type": "heading", "id": new_doc_node_id("heading"), "props": { "level": 1, "text": title } },
                { "type": "text", "id": new_doc_node_id("text"), "props": { "text": "Start writing here." } }
            ]
        })
    }
}

fn zip_entries(entries: &[(&str, &str)]) -> CoreResult<Vec<u8>> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (path, content) in entries {
            zip.start_file(*path, opts)
                .map_err(|e| CoreError::Internal(format!("ooxml zip error: {e}")))?;
            zip.write_all(content.as_bytes())?;
        }
        zip.finish()
            .map_err(|e| CoreError::Internal(format!("ooxml zip finish error: {e}")))?;
    }
    Ok(cursor.into_inner())
}

fn blank_docx_bytes() -> CoreResult<Vec<u8>> {
    const XML_DECL: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";
    let content_types = format!(
        "{XML_DECL}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>"
    );
    let root_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>"
    );
    let document = format!(
        "{XML_DECL}<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p/><w:sectPr/></w:body></w:document>"
    );
    zip_entries(&[
        ("[Content_Types].xml", &content_types),
        ("_rels/.rels", &root_rels),
        ("word/document.xml", &document),
    ])
}

fn blank_xlsx_bytes() -> CoreResult<Vec<u8>> {
    const XML_DECL: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";
    let content_types = format!(
        "{XML_DECL}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/><Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/><Override PartName=\"/xl/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\"/></Types>"
    );
    let root_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>"
    );
    let workbook = format!(
        "{XML_DECL}<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>"
    );
    let workbook_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/></Relationships>"
    );
    let styles = format!(
        "{XML_DECL}<styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><fonts count=\"1\"><font><sz val=\"11\"/><name val=\"Calibri\"/></font></fonts><fills count=\"2\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill></fills><borders count=\"1\"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs><cellXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/></cellXfs></styleSheet>"
    );
    let sheet1 = format!(
        "{XML_DECL}<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData/></worksheet>"
    );
    zip_entries(&[
        ("[Content_Types].xml", &content_types),
        ("_rels/.rels", &root_rels),
        ("xl/workbook.xml", &workbook),
        ("xl/_rels/workbook.xml.rels", &workbook_rels),
        ("xl/styles.xml", &styles),
        ("xl/worksheets/sheet1.xml", &sheet1),
    ])
}

fn blank_pptx_bytes() -> CoreResult<Vec<u8>> {
    const XML_DECL: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";
    const EMPTY_SPTREE: &str = "<p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr></p:spTree>";
    const CLRMAP: &str = "<p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/>";

    let content_types = format!(
        "{XML_DECL}<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/><Override PartName=\"/ppt/theme/theme1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.theme+xml\"/></Types>"
    );
    let root_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
    );
    let presentation = format!(
        "{XML_DECL}<p:presentation xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId1\"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId2\"/></p:sldIdLst><p:sldSz cx=\"9144000\" cy=\"6858000\"/><p:notesSz cx=\"6858000\" cy=\"9144000\"/></p:presentation>"
    );
    let presentation_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster\" Target=\"slideMasters/slideMaster1.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide\" Target=\"slides/slide1.xml\"/><Relationship Id=\"rId3\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme\" Target=\"theme/theme1.xml\"/></Relationships>"
    );
    let slide_master = format!(
        "{XML_DECL}<p:sldMaster xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:cSld>{EMPTY_SPTREE}</p:cSld>{CLRMAP}<p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst></p:sldMaster>"
    );
    let slide_master_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme\" Target=\"../theme/theme1.xml\"/></Relationships>"
    );
    let slide_layout = format!(
        "{XML_DECL}<p:sldLayout xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" type=\"blank\" preserve=\"1\"><p:cSld name=\"Blank\">{EMPTY_SPTREE}</p:cSld></p:sldLayout>"
    );
    let slide_layout_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>"
    );
    let slide = format!(
        "{XML_DECL}<p:sld xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"><p:cSld>{EMPTY_SPTREE}</p:cSld></p:sld>"
    );
    let slide_rels = format!(
        "{XML_DECL}<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/></Relationships>"
    );
    let fill = "<a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill>";
    let fill_list = format!("<a:fillStyleLst>{fill}{fill}{fill}</a:fillStyleLst>");
    let ln = "<a:ln w=\"6350\" cap=\"flat\" cmpd=\"sng\" algn=\"ctr\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:prstDash val=\"solid\"/></a:ln>";
    let ln_list = format!("<a:lnStyleLst>{ln}{ln}{ln}</a:lnStyleLst>");
    let effect_list = "<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>";
    let bg_fill_list = format!("<a:bgFillStyleLst>{fill}{fill}{fill}</a:bgFillStyleLst>");
    let font_scheme = "<a:fontScheme name=\"Office\"><a:majorFont><a:latin typeface=\"Calibri Light\"/><a:ea typeface=\"\"/><a:cs typeface=\"\"/></a:majorFont><a:minorFont><a:latin typeface=\"Calibri\"/><a:ea typeface=\"\"/><a:cs typeface=\"\"/></a:minorFont></a:fontScheme>";
    let clr_scheme = "<a:clrScheme name=\"Office\"><a:dk1><a:sysClr val=\"windowText\" lastClr=\"000000\"/></a:dk1><a:lt1><a:sysClr val=\"window\" lastClr=\"FFFFFF\"/></a:lt1><a:dk2><a:srgbClr val=\"44546A\"/></a:dk2><a:lt2><a:srgbClr val=\"E7E6E6\"/></a:lt2><a:accent1><a:srgbClr val=\"4472C4\"/></a:accent1><a:accent2><a:srgbClr val=\"ED7D31\"/></a:accent2><a:accent3><a:srgbClr val=\"A5A5A5\"/></a:accent3><a:accent4><a:srgbClr val=\"FFC000\"/></a:accent4><a:accent5><a:srgbClr val=\"5B9BD5\"/></a:accent5><a:accent6><a:srgbClr val=\"70AD47\"/></a:accent6><a:hlink><a:srgbClr val=\"0563C1\"/></a:hlink><a:folHlink><a:srgbClr val=\"954F72\"/></a:folHlink></a:clrScheme>";
    let theme = format!(
        "{XML_DECL}<a:theme xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\" name=\"Office Theme\"><a:themeElements>{clr_scheme}{font_scheme}<a:fmtScheme name=\"Office\">{fill_list}{ln_list}{effect_list}{bg_fill_list}</a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"
    );

    zip_entries(&[
        ("[Content_Types].xml", &content_types),
        ("_rels/.rels", &root_rels),
        ("ppt/presentation.xml", &presentation),
        ("ppt/_rels/presentation.xml.rels", &presentation_rels),
        ("ppt/slideMasters/slideMaster1.xml", &slide_master),
        ("ppt/slideMasters/_rels/slideMaster1.xml.rels", &slide_master_rels),
        ("ppt/slideLayouts/slideLayout1.xml", &slide_layout),
        ("ppt/slideLayouts/_rels/slideLayout1.xml.rels", &slide_layout_rels),
        ("ppt/slides/slide1.xml", &slide),
        ("ppt/slides/_rels/slide1.xml.rels", &slide_rels),
        ("ppt/theme/theme1.xml", &theme),
    ])
}

pub fn create_workspace_file(
    data_dir: &Path,
    req: &CreateFileRequest,
) -> Result<CreateFileResponse, CreateFileError> {
    let file_type = req.file_type.as_deref().unwrap_or("").trim();
    let parent_path = normalize_virtual_path(req.parent_path.as_deref().unwrap_or(""));
    let raw_name = req.name.as_deref().unwrap_or("").trim();

    if file_type.is_empty() {
        return Err(CreateFileError::BadRequest("type is required".into()));
    }
    if raw_name.is_empty() {
        return Err(CreateFileError::BadRequest("name is required".into()));
    }

    // ── Page types: markdown, mdx, and Google Workspace embeds ────────────
    if matches!(file_type, "markdown" | "mdx" | "gdoc" | "gsheet" | "gslides") {
        let cleaned_title = match file_type {
            "mdx" => strip_suffix_ci(raw_name, ".mdx").trim(),
            "markdown" => strip_suffix_ci(raw_name, ".md").trim(),
            _ => raw_name,
        };
        let slug = slugify_file_name(cleaned_title);
        if slug.is_empty() {
            return Err(CreateFileError::BadRequest("Invalid name".into()));
        }
        let virtual_path = if parent_path.is_empty() {
            slug.clone()
        } else {
            format!("{parent_path}/{slug}")
        };
        assert_writable_virtual_path(data_dir, &virtual_path)?;

        let resolved = resolve_content_path(data_dir, &virtual_path)?;
        let md_path = PathBuf::from(format!("{}.md", resolved.display()));
        let mdx_path = PathBuf::from(format!("{}.mdx", resolved.display()));
        let index_md = resolved.join("index.md");
        let index_mdx = resolved.join("index.mdx");
        if md_path.exists() || mdx_path.exists() || index_md.exists() || index_mdx.exists() {
            return Err(CreateFileError::Conflict(format!(
                "A page named \"{slug}\" already exists here."
            )));
        }

        let parent_resolved = if parent_path.is_empty() {
            resolve_content_path(data_dir, "")?
        } else {
            resolve_content_path(data_dir, &parent_path)?
        };
        let order = append_order(&parent_resolved);
        let now = Utc::now().to_rfc3339();

        let mut fm = serde_json::Map::new();
        fm.insert("type".into(), json!("Untyped"));
        fm.insert("title".into(), json!(cleaned_title));
        fm.insert("created".into(), json!(now));
        fm.insert("modified".into(), json!(now));
        fm.insert("tags".into(), json!([]));
        fm.insert("order".into(), json!(order as i64));

        let (target_vpath, body) = match file_type {
            "markdown" => (
                format!("{virtual_path}.md"),
                format!("# {cleaned_title}\n"),
            ),
            "mdx" => (
                format!("{virtual_path}.mdx"),
                format!(
                    "# {cleaned_title}\n\n<Callout type=\"info\">\nStart writing Markdown and MDX components here.\n</Callout>\n"
                ),
            ),
            _ => {
                let kind = match file_type {
                    "gdoc" => "docs",
                    "gsheet" => "sheets",
                    _ => "slides",
                };
                let url = req.google_url.as_deref().unwrap_or("").trim();
                fm.insert("google".into(), json!({ "kind": kind, "url": url }));
                let content = if !url.is_empty() {
                    format!("# {raw_name}\n")
                } else {
                    format!(
                        "# {raw_name}\n\n> Paste a shareable Google link in this page's settings to embed it.\n"
                    )
                };
                (format!("{virtual_path}.md"), content)
            }
        };

        let full_doc = format_page_document(&fm, &body)?;
        write_page_atomic(data_dir, &target_vpath, &full_doc)?;

        return Ok(CreateFileResponse {
            ok: true,
            path: virtual_path,
            is_page: true,
        });
    }

    // ── Chart (.chart.json) ───────────────────────────────────────────────
    if file_type == "chart" {
        let chart_type = req.chart_type.as_deref().unwrap_or("bar").trim();
        let stripped = strip_suffix_ci(raw_name, ".chart.json");
        let base_sanitized = sanitize_base_name(stripped);
        let base = if base_sanitized.is_empty() {
            "untitled"
        } else {
            &base_sanitized
        };
        let Some(spec) = build_chart_spec(chart_type, base) else {
            return Err(CreateFileError::BadRequest("Unknown chart type".into()));
        };

        let parent_resolved = if parent_path.is_empty() {
            resolve_content_path(data_dir, "")?
        } else {
            resolve_content_path(data_dir, &parent_path)?
        };
        let (filename, _) = unique_file_path(&parent_resolved, base, ".chart.json");
        let virtual_path = if parent_path.is_empty() {
            filename.clone()
        } else {
            format!("{parent_path}/{filename}")
        };
        assert_writable_virtual_path(data_dir, &virtual_path)?;

        let serialized = serde_json::to_string_pretty(&spec)
            .map_err(|e| CoreError::Internal(format!("chart json error: {e}")))?;
        write_asset_atomic(data_dir, &virtual_path, format!("{serialized}\n").as_bytes())?;
        let order = append_order(&parent_resolved);
        let _ = write_sidecar_order(&parent_resolved, &filename, order);

        return Ok(CreateFileResponse {
            ok: true,
            path: virtual_path,
            is_page: false,
        });
    }

    // ── PDF Composition (.pdf.source.json) ────────────────────────────────
    if file_type == "pdfComposition" {
        let stripped_compound = strip_suffix_ci(raw_name, ".pdf.source.json");
        let stripped = if stripped_compound.len() != raw_name.len() {
            stripped_compound
        } else {
            strip_last_extension(raw_name)
        };
        let base_sanitized = sanitize_base_name(stripped);
        let base = if base_sanitized.is_empty() {
            "untitled"
        } else {
            &base_sanitized
        };

        let parent_resolved = if parent_path.is_empty() {
            resolve_content_path(data_dir, "")?
        } else {
            resolve_content_path(data_dir, &parent_path)?
        };
        let (filename, _) = unique_file_path(&parent_resolved, base, ".pdf.source.json");
        let virtual_path = if parent_path.is_empty() {
            filename.clone()
        } else {
            format!("{parent_path}/{filename}")
        };
        assert_writable_virtual_path(data_dir, &virtual_path)?;

        let tpl = req.template.as_deref().unwrap_or("blank");
        let composition = build_pdf_composition(tpl, raw_name);
        let serialized = serde_json::to_string_pretty(&composition)
            .map_err(|e| CoreError::Internal(format!("pdf composition json error: {e}")))?;
        write_asset_atomic(data_dir, &virtual_path, format!("{serialized}\n").as_bytes())?;
        let order = append_order(&parent_resolved);
        let _ = write_sidecar_order(&parent_resolved, &filename, order);

        return Ok(CreateFileResponse {
            ok: true,
            path: virtual_path,
            is_page: false,
        });
    }

    // ── Flat file types: latex, typst, code, mermaid, csv, office ─────────
    let (ext, stripped_name): (String, &str) = match file_type {
        "latex" => {
            let s = strip_suffix_ci(raw_name, ".tex");
            let s = if s.len() != raw_name.len() {
                s
            } else {
                strip_suffix_ci(raw_name, ".latex")
            };
            (".tex".to_string(), s)
        }
        "typst" => (".typ".to_string(), strip_suffix_ci(raw_name, ".typ")),
        "code" => {
            let raw_ext = req.ext.as_deref().unwrap_or(".txt").trim();
            let with_dot = if raw_ext.starts_with('.') {
                raw_ext.to_string()
            } else {
                format!(".{raw_ext}")
            };
            let cleaned: String = with_dot
                .to_ascii_lowercase()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.')
                .collect();
            let final_ext = if cleaned.is_empty() || cleaned == "." {
                ".txt".to_string()
            } else {
                cleaned
            };
            (final_ext, strip_last_extension(raw_name))
        }
        "mermaid" => {
            let s = strip_suffix_ci(raw_name, ".mermaid");
            let s = if s.len() != raw_name.len() {
                s
            } else {
                strip_suffix_ci(raw_name, ".mmd")
            };
            (".mermaid".to_string(), s)
        }
        "csv" => (".csv".to_string(), strip_suffix_ci(raw_name, ".csv")),
        "docx" => (".docx".to_string(), strip_suffix_ci(raw_name, ".docx")),
        "xlsx" => (".xlsx".to_string(), strip_suffix_ci(raw_name, ".xlsx")),
        "pptx" => (".pptx".to_string(), strip_suffix_ci(raw_name, ".pptx")),
        other => {
            return Err(CreateFileError::BadRequest(format!(
                "Unknown type \"{other}\""
            )));
        }
    };

    let base_sanitized = sanitize_base_name(stripped_name);
    let base = if base_sanitized.is_empty() {
        "untitled"
    } else {
        &base_sanitized
    };
    let parent_resolved = if parent_path.is_empty() {
        resolve_content_path(data_dir, "")?
    } else {
        resolve_content_path(data_dir, &parent_path)?
    };
    let (filename, _) = unique_file_path(&parent_resolved, base, &ext);
    let virtual_path = if parent_path.is_empty() {
        filename.clone()
    } else {
        format!("{parent_path}/{filename}")
    };
    assert_writable_virtual_path(data_dir, &virtual_path)?;

    let display_title = if stripped_name.trim().is_empty() {
        base
    } else {
        stripped_name.trim()
    };

    match file_type {
        "docx" => {
            let bytes = blank_docx_bytes()?;
            write_uploaded_asset_atomic(data_dir, &virtual_path, &bytes)?;
        }
        "xlsx" => {
            let bytes = blank_xlsx_bytes()?;
            write_uploaded_asset_atomic(data_dir, &virtual_path, &bytes)?;
        }
        "pptx" => {
            let bytes = blank_pptx_bytes()?;
            write_uploaded_asset_atomic(data_dir, &virtual_path, &bytes)?;
        }
        "latex" => {
            write_asset_atomic(data_dir, &virtual_path, latex_starter(display_title).as_bytes())?;
        }
        "typst" => {
            write_asset_atomic(data_dir, &virtual_path, typst_starter(display_title).as_bytes())?;
        }
        "mermaid" => {
            write_asset_atomic(
                data_dir,
                &virtual_path,
                b"graph TD\n  A[Start] --> B[End]\n",
            )?;
        }
        _ => {
            write_asset_atomic(data_dir, &virtual_path, b"")?;
        }
    }

    let order = append_order(&parent_resolved);
    let _ = write_sidecar_order(&parent_resolved, &filename, order);

    Ok(CreateFileResponse {
        ok: true,
        path: virtual_path,
        is_page: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::read_page_data_json;
    use tempfile::TempDir;
    use zip::ZipArchive;

    #[test]
    fn creates_latex_typst_and_mdx_files_with_starters_and_orders() {
        let tmp = TempDir::new().unwrap();

        let latex = create_workspace_file(
            tmp.path(),
            &CreateFileRequest {
                parent_path: Some("My Study/Notes".into()),
                file_type: Some("latex".into()),
                name: Some("Latex Guide".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!latex.is_page);
        assert_eq!(latex.path, "My Study/Notes/Latex Guide.tex");
        let tex_body = fs::read_to_string(tmp.path().join("My Study/Notes/Latex Guide.tex")).unwrap();
        assert!(tex_body.contains("\\documentclass{article}"));
        assert!(tex_body.contains("\\title{Latex Guide}"));

        let typst = create_workspace_file(
            tmp.path(),
            &CreateFileRequest {
                parent_path: Some("My Study/Notes".into()),
                file_type: Some("typst".into()),
                name: Some("Paper Draft".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!typst.is_page);
        assert_eq!(typst.path, "My Study/Notes/Paper Draft.typ");
        let typ_body = fs::read_to_string(tmp.path().join("My Study/Notes/Paper Draft.typ")).unwrap();
        assert!(typ_body.starts_with("= Paper Draft\n"));

        let mdx = create_workspace_file(
            tmp.path(),
            &CreateFileRequest {
                parent_path: Some("My Study/Notes".into()),
                file_type: Some("mdx".into()),
                name: Some("Interactive Guide".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(mdx.is_page);
        assert_eq!(mdx.path, "My Study/Notes/Interactive-Guide");
        assert!(tmp.path().join("My Study/Notes/Interactive-Guide.mdx").is_file());

        // Extensionless virtual path resolves the .mdx page cleanly.
        let page_json = read_page_data_json(tmp.path(), "My Study/Notes/Interactive-Guide").unwrap();
        assert_eq!(page_json["frontmatter"]["title"], "Interactive Guide");
        assert!(page_json["content"].as_str().unwrap().contains("<Callout"));

        // Duplicate MDX or MD page returns 409 Conflict.
        let dup = create_workspace_file(
            tmp.path(),
            &CreateFileRequest {
                parent_path: Some("My Study/Notes".into()),
                file_type: Some("markdown".into()),
                name: Some("Interactive Guide".into()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(dup, CreateFileError::Conflict(_)));
    }

    #[test]
    fn creates_valid_office_and_chart_and_pdf_composition_files() {
        let tmp = TempDir::new().unwrap();

        for kind in ["docx", "xlsx", "pptx"] {
            let res = create_workspace_file(
                tmp.path(),
                &CreateFileRequest {
                    parent_path: Some("Office".into()),
                    file_type: Some(kind.into()),
                    name: Some("Blank".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            let bytes = fs::read(tmp.path().join(&res.path)).unwrap();
            let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
            assert!(archive.by_name("[Content_Types].xml").is_ok(), "{kind} missing [Content_Types].xml");
        }

        let chart = create_workspace_file(
            tmp.path(),
            &CreateFileRequest {
                parent_path: Some("Charts".into()),
                file_type: Some("chart".into()),
                name: Some("Revenue".into()),
                chart_type: Some("surface".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(chart.path, "Charts/Revenue.chart.json");
        let chart_json: JsonValue =
            serde_json::from_str(&fs::read_to_string(tmp.path().join(&chart.path)).unwrap()).unwrap();
        assert_eq!(chart_json["version"], 1);
        assert_eq!(chart_json["type"], "surface");

        let pdf_comp = create_workspace_file(
            tmp.path(),
            &CreateFileRequest {
                file_type: Some("pdfComposition".into()),
                name: Some("Invoice".into()),
                template: Some("invoice".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(pdf_comp.path, "Invoice.pdf.source.json");
        let comp_json: JsonValue =
            serde_json::from_str(&fs::read_to_string(tmp.path().join(&pdf_comp.path)).unwrap()).unwrap();
        assert_eq!(comp_json["schemaVersion"], 1);
    }
}
