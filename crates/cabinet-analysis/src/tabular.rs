use std::collections::HashMap;
use std::fs::{self, File};
use std::path::Path;

use polars::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::path_policy::resolve_content_path;

use crate::artifact::{AnalysisCell, AnalysisTable, EvidenceRef, StructuralObservation};

pub const DEFAULT_MAX_OUTPUT_ROWS: usize = 500;
pub const HARD_MAX_OUTPUT_ROWS: usize = 10_000;

/// Source of a tabular input: either a room-relative file path or a prior
/// analysis step output (`step:<step_id>`).
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularSource {
    /// Room-relative path (`.csv`, `.tsv`, `.parquet`, `.json`, `.ndjson`, `.md`, `.xlsx`, `.xlsm`)
    /// OR `"step:<step_id>"` to chain from a prior tabular or graph step.
    pub path: String,
    /// Optional explicit format override (`"csv" | "tsv" | "parquet" | "json" | "ndjson" | "markdown" | "xlsx" | "xlsm"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    /// Optional 0-based table index when loading a Markdown document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_index: Option<usize>,
    /// Optional single worksheet name or 0-based index when loading `.xlsx`/`.xlsm` (defaults to active/first visible sheet).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    /// Optional list of worksheet names/indices (or `["*"]` for all non-empty visible sheets) to vertically combine with a `_sheet` column.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheets: Option<Vec<String>>,
    /// Optional 0-based header row override for `.xlsx`/`.xlsm` worksheets (defaults to first non-empty row).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header_row: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularProfileRequest {
    pub source: TabularSource,
    #[serde(default = "default_sample_rows")]
    pub sample_rows: usize,
}

fn default_sample_rows() -> usize {
    10
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ColumnProfile {
    pub name: String,
    pub dtype: String,
    pub null_count: usize,
    pub null_rate: f64,
    pub distinct_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<AnalysisCell>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<AnalysisCell>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mean: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub median: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub std: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularProfileResult {
    pub source_path: String,
    pub row_count: usize,
    pub column_count: usize,
    pub columns: Vec<ColumnProfile>,
    pub sample: AnalysisTable,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularFilter {
    pub column: String,
    /// `"eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "contains" | "is_null" | "not_null"`
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularDerive {
    /// Output column name.
    pub r#as: String,
    /// `"add" | "sub" | "mul" | "div"`
    pub op: String,
    pub left_column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right_column: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right_literal: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularAggregate {
    /// `"sum" | "count" | "min" | "max" | "mean" | "median" | "std" | "n_unique"`
    pub op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<String>,
    pub r#as: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularSort {
    pub column: String,
    /// `"asc" | "desc"`
    #[serde(default = "default_sort_dir")]
    pub direction: String,
}

fn default_sort_dir() -> String {
    "asc".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularJoin {
    pub right_source: TabularSource,
    pub left_on: Vec<String>,
    pub right_on: Vec<String>,
    /// `"inner" | "left" | "outer"`
    #[serde(default = "default_join_how")]
    pub how: String,
}

fn default_join_how() -> String {
    "inner".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularQueryRequest {
    pub source: TabularSource,
    #[serde(default)]
    pub select: Vec<String>,
    #[serde(default)]
    pub filter: Vec<TabularFilter>,
    #[serde(default)]
    pub derive: Vec<TabularDerive>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join: Option<TabularJoin>,
    #[serde(default)]
    pub group_by: Vec<String>,
    #[serde(default)]
    pub aggregates: Vec<TabularAggregate>,
    #[serde(default)]
    pub sort: Vec<TabularSort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularDistributionRequest {
    pub source: TabularSource,
    pub column: String,
    #[serde(default = "default_bins")]
    pub bins: usize,
    #[serde(default = "default_top_k")]
    pub top_k: usize,
}

fn default_bins() -> usize {
    12
}

fn default_top_k() -> usize {
    25
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularCorrelationRequest {
    pub source: TabularSource,
    #[serde(default)]
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularTimeseriesRequest {
    pub source: TabularSource,
    pub date_column: String,
    pub value_column: String,
    /// `"day" | "week" | "month" | "quarter" | "year"`
    #[serde(default = "default_bucket")]
    pub bucket: String,
    /// `"sum" | "mean" | "count" | "min" | "max"`
    #[serde(default = "default_ts_agg")]
    pub agg: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rolling_window: Option<usize>,
}

fn default_bucket() -> String {
    "month".to_string()
}

fn default_ts_agg() -> String {
    "sum".to_string()
}

pub struct TabularExecutionOutput {
    pub table: AnalysisTable,
    pub data: Option<Value>,
    pub observations: Vec<StructuralObservation>,
    pub evidence: Vec<EvidenceRef>,
    pub caveats: Vec<String>,
}

fn map_polars_err(context: &str, err: PolarsError) -> CoreError {
    CoreError::InvalidPath(format!("{context}: {err}"))
}

fn detect_format(source: &TabularSource) -> String {
    if let Some(ref fmt) = source.format {
        return fmt.trim().to_ascii_lowercase();
    }
    let lower = source.path.to_ascii_lowercase();
    if lower.ends_with(".parquet") || lower.ends_with(".pq") {
        "parquet".into()
    } else if lower.ends_with(".xlsx") {
        "xlsx".into()
    } else if lower.ends_with(".xlsm") {
        "xlsm".into()
    } else if lower.ends_with(".tsv") {
        "tsv".into()
    } else if lower.ends_with(".ndjson") || lower.ends_with(".jsonl") {
        "ndjson".into()
    } else if lower.ends_with(".json") {
        "json".into()
    } else if lower.ends_with(".md") || lower.ends_with(".mdx") {
        "markdown".into()
    } else {
        "csv".into()
    }
}

pub struct LoadedTabularFrame {
    pub lf: LazyFrame,
    pub caveats: Vec<String>,
    pub workbook_meta: Option<Value>,
}

/// Load a room-confined dataset or prior step output into a Polars `LazyFrame`
/// along with any format-specific ingestion caveats (e.g. Excel formulas/macros).
pub fn load_lazy_frame_with_meta(
    data_dir: &Path,
    source: &TabularSource,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<LoadedTabularFrame> {
    if let Some(step_id) = source.path.strip_prefix("step:") {
        let table = prior_tables.get(step_id).ok_or_else(|| {
            CoreError::NotFound(format!("Prior analysis step table not found: {step_id}"))
        })?;
        let df = analysis_table_to_df(table)?;
        return Ok(LoadedTabularFrame {
            lf: df.lazy(),
            caveats: Vec::new(),
            workbook_meta: None,
        });
    }

    let resolved = resolve_content_path(data_dir, &source.path)?;
    if !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Dataset not found: {}",
            source.path
        )));
    }
    let fmt = detect_format(source);
    match fmt.as_str() {
        "xlsx" | "xlsm" => {
            let loaded = crate::xlsx::load_xlsx_sheets(
                data_dir,
                &source.path,
                source.sheet.as_deref(),
                source.sheets.as_deref(),
                source.header_row,
            )?;
            let meta = json!({
                "isMacroEnabled": loaded.workbook.is_macro_enabled,
                "hasVbaProject": loaded.workbook.has_vba_project,
                "selectedSheets": loaded.selected_sheets,
                "availableSheets": loaded.workbook.sheets,
                "formulaCachedCount": loaded.formula_cached_count,
                "formulaUncachedCount": loaded.formula_uncached_count,
                "errorCellCount": loaded.error_cell_count,
            });
            Ok(LoadedTabularFrame {
                lf: loaded.df.lazy(),
                caveats: loaded.caveats,
                workbook_meta: Some(meta),
            })
        }
        "csv" | "tsv" => {
            let pl_path = PlRefPath::try_from_path(&resolved)
                .map_err(|e| map_polars_err("Invalid CSV path", e))?;
            let sep = if fmt == "tsv" { b'\t' } else { b',' };
            let lf = LazyCsvReader::new(pl_path)
                .with_has_header(true)
                .with_separator(sep)
                .with_try_parse_dates(true)
                .with_infer_schema_length(Some(10_000))
                .finish()
                .map_err(|e| map_polars_err("Failed to scan CSV/TSV", e))?;
            Ok(LoadedTabularFrame {
                lf,
                caveats: Vec::new(),
                workbook_meta: None,
            })
        }
        "parquet" => {
            let pl_path = PlRefPath::try_from_path(&resolved)
                .map_err(|e| map_polars_err("Invalid Parquet path", e))?;
            let lf = LazyFrame::scan_parquet(pl_path, ScanArgsParquet::default())
                .map_err(|e| map_polars_err("Failed to scan Parquet", e))?;
            Ok(LoadedTabularFrame {
                lf,
                caveats: Vec::new(),
                workbook_meta: None,
            })
        }
        "ndjson" => {
            let pl_path = PlRefPath::try_from_path(&resolved)
                .map_err(|e| map_polars_err("Invalid NDJSON path", e))?;
            let lf = LazyJsonLineReader::new(pl_path)
                .finish()
                .map_err(|e| map_polars_err("Failed to scan NDJSON", e))?;
            Ok(LoadedTabularFrame {
                lf,
                caveats: Vec::new(),
                workbook_meta: None,
            })
        }
        "json" => {
            let file = File::open(&resolved)?;
            let df = JsonReader::new(file)
                .finish()
                .map_err(|e| map_polars_err("Failed to read JSON table", e))?;
            Ok(LoadedTabularFrame {
                lf: df.lazy(),
                caveats: Vec::new(),
                workbook_meta: None,
            })
        }
        "markdown" => {
            let raw = fs::read_to_string(&resolved)?;
            let table = parse_markdown_table(&raw, source.table_index.unwrap_or(0))?;
            let df = analysis_table_to_df(&table)?;
            Ok(LoadedTabularFrame {
                lf: df.lazy(),
                caveats: Vec::new(),
                workbook_meta: None,
            })
        }
        other => Err(CoreError::InvalidPath(format!(
            "Unsupported tabular format '{other}' for {}",
            source.path
        ))),
    }
}

/// Load a room-confined dataset or prior step output into a Polars `LazyFrame`.
pub fn load_lazy_frame(
    data_dir: &Path,
    source: &TabularSource,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<LazyFrame> {
    Ok(load_lazy_frame_with_meta(data_dir, source, prior_tables)?.lf)
}

/// Parse a GitHub-Flavored Markdown table from a Markdown file.
fn parse_markdown_table(markdown: &str, table_index: usize) -> CoreResult<AnalysisTable> {
    let lines: Vec<&str> = markdown.lines().collect();
    let mut tables: Vec<(Vec<String>, Vec<Vec<String>>)> = Vec::new();
    let mut i = 0;
    while i + 1 < lines.len() {
        let header_line = lines[i].trim();
        let sep_line = lines[i + 1].trim();
        if header_line.starts_with('|')
            && sep_line.starts_with('|')
            && sep_line.contains("---")
        {
            let headers = split_md_row(header_line);
            let mut rows = Vec::new();
            let mut j = i + 2;
            while j < lines.len() {
                let row_line = lines[j].trim();
                if !row_line.starts_with('|') {
                    break;
                }
                let mut cells = split_md_row(row_line);
                cells.resize(headers.len(), String::new());
                rows.push(cells);
                j += 1;
            }
            tables.push((headers, rows));
            i = j;
        } else {
            i += 1;
        }
    }

    let (headers, raw_rows) = tables.into_iter().nth(table_index).ok_or_else(|| {
        CoreError::NotFound(format!("Markdown table #{table_index} not found"))
    })?;

    let rows: Vec<Vec<AnalysisCell>> = raw_rows
        .into_iter()
        .map(|row| {
            row.into_iter()
                .map(|cell| {
                    let trimmed = cell.trim();
                    if trimmed.is_empty() {
                        AnalysisCell::Null
                    } else if let Ok(v) = trimmed.parse::<i64>() {
                        AnalysisCell::Int(v)
                    } else if let Ok(v) = trimmed.parse::<f64>() {
                        if v.is_finite() {
                            AnalysisCell::Float(v)
                        } else {
                            AnalysisCell::String(trimmed.to_string())
                        }
                    } else if trimmed.eq_ignore_ascii_case("true") {
                        AnalysisCell::Bool(true)
                    } else if trimmed.eq_ignore_ascii_case("false") {
                        AnalysisCell::Bool(false)
                    } else {
                        AnalysisCell::String(trimmed.to_string())
                    }
                })
                .collect()
        })
        .collect();

    let total_rows = rows.len();
    Ok(AnalysisTable {
        columns: headers,
        column_types: Vec::new(),
        rows,
        total_rows,
        truncated: false,
    })
}

fn split_md_row(line: &str) -> Vec<String> {
    let trimmed = line.trim().trim_start_matches('|').trim_end_matches('|');
    trimmed.split('|').map(|s| s.trim().to_string()).collect()
}

/// Convert an `AnalysisTable` (e.g., from a GraphEngine step) into a Polars `DataFrame`.
pub fn analysis_table_to_df(table: &AnalysisTable) -> CoreResult<DataFrame> {
    let n_rows = table.rows.len();
    let mut columns: Vec<Column> = Vec::with_capacity(table.columns.len());
    for (col_idx, col_name) in table.columns.iter().enumerate() {
        let mut saw_string = false;
        let mut saw_float = false;
        let mut saw_int = false;
        let mut saw_bool = false;
        for row in &table.rows {
            match row.get(col_idx) {
                Some(AnalysisCell::String(_)) => saw_string = true,
                Some(AnalysisCell::Float(_)) => saw_float = true,
                Some(AnalysisCell::Int(_)) => saw_int = true,
                Some(AnalysisCell::Bool(_)) => saw_bool = true,
                Some(AnalysisCell::Null) | None => {}
            }
        }
        let series = if saw_string || (saw_bool && (saw_int || saw_float)) {
            let vals: Vec<Option<String>> = table
                .rows
                .iter()
                .map(|r| match r.get(col_idx) {
                    Some(AnalysisCell::String(s)) => Some(s.clone()),
                    Some(AnalysisCell::Int(i)) => Some(i.to_string()),
                    Some(AnalysisCell::Float(f)) => Some(f.to_string()),
                    Some(AnalysisCell::Bool(b)) => Some(b.to_string()),
                    Some(AnalysisCell::Null) | None => None,
                })
                .collect();
            Series::new(col_name.as_str().into(), vals)
        } else if saw_float {
            let vals: Vec<Option<f64>> = table
                .rows
                .iter()
                .map(|r| match r.get(col_idx) {
                    Some(AnalysisCell::Float(f)) => Some(*f),
                    Some(AnalysisCell::Int(i)) => Some(*i as f64),
                    _ => None,
                })
                .collect();
            Series::new(col_name.as_str().into(), vals)
        } else if saw_int {
            let vals: Vec<Option<i64>> = table
                .rows
                .iter()
                .map(|r| match r.get(col_idx) {
                    Some(AnalysisCell::Int(i)) => Some(*i),
                    _ => None,
                })
                .collect();
            Series::new(col_name.as_str().into(), vals)
        } else if saw_bool {
            let vals: Vec<Option<bool>> = table
                .rows
                .iter()
                .map(|r| match r.get(col_idx) {
                    Some(AnalysisCell::Bool(b)) => Some(*b),
                    _ => None,
                })
                .collect();
            Series::new(col_name.as_str().into(), vals)
        } else {
            let vals: Vec<Option<String>> = vec![None; n_rows];
            Series::new(col_name.as_str().into(), vals)
        };
        columns.push(series.into_column());
    }
    DataFrame::new(n_rows, columns).map_err(|e| map_polars_err("Failed to build DataFrame", e))
}

fn anyvalue_to_cell(v: AnyValue<'_>) -> AnalysisCell {
    match v {
        AnyValue::Null => AnalysisCell::Null,
        AnyValue::Boolean(b) => AnalysisCell::Bool(b),
        AnyValue::Int8(n) => AnalysisCell::Int(n as i64),
        AnyValue::Int16(n) => AnalysisCell::Int(n as i64),
        AnyValue::Int32(n) => AnalysisCell::Int(n as i64),
        AnyValue::Int64(n) => AnalysisCell::Int(n),
        AnyValue::UInt8(n) => AnalysisCell::Int(n as i64),
        AnyValue::UInt16(n) => AnalysisCell::Int(n as i64),
        AnyValue::UInt32(n) => AnalysisCell::Int(n as i64),
        AnyValue::UInt64(n) => AnalysisCell::Int(n.min(i64::MAX as u64) as i64),
        AnyValue::Float32(f) => {
            if f.is_finite() {
                AnalysisCell::Float(f as f64)
            } else {
                AnalysisCell::Null
            }
        }
        AnyValue::Float64(f) => {
            if f.is_finite() {
                AnalysisCell::Float(f)
            } else {
                AnalysisCell::Null
            }
        }
        AnyValue::String(s) => AnalysisCell::String(s.to_string()),
        AnyValue::StringOwned(s) => AnalysisCell::String(s.to_string()),
        other => AnalysisCell::String(other.to_string()),
    }
}

pub fn df_to_analysis_table(df: &DataFrame, max_rows: usize) -> AnalysisTable {
    let total_rows = df.height();
    let take = total_rows.min(max_rows.min(HARD_MAX_OUTPUT_ROWS));
    let cols = df.columns();
    let columns: Vec<String> = cols.iter().map(|c| c.name().to_string()).collect();
    let column_types: Vec<String> = cols.iter().map(|c| c.dtype().to_string()).collect();
    let mut rows = Vec::with_capacity(take);
    for row_idx in 0..take {
        let mut row = Vec::with_capacity(cols.len());
        for col in cols {
            let val = col.get(row_idx).unwrap_or(AnyValue::Null);
            row.push(anyvalue_to_cell(val));
        }
        rows.push(row);
    }
    AnalysisTable {
        columns,
        column_types,
        rows,
        total_rows,
        truncated: total_rows > take,
    }
}

fn dataset_evidence(source: &TabularSource) -> EvidenceRef {
    EvidenceRef {
        id: format!("ev:dataset:{}", source.path),
        kind: "dataset".to_string(),
        node_id: None,
        edge_key: None,
        page_path: None,
        dataset_path: Some(source.path.clone()),
        source_id: None,
        version_id: None,
        quote: None,
        confidence: Some(1.0),
        provenance: Some("explicit".to_string()),
        validation_status: Some("deterministic".to_string()),
        extractor: Some("polars".to_string()),
        timestamp: None,
    }
}

pub fn execute_profile(
    data_dir: &Path,
    req: &TabularProfileRequest,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<TabularExecutionOutput> {
    let loaded = load_lazy_frame_with_meta(data_dir, &req.source, prior_tables)?;
    let df = loaded
        .lf
        .collect()
        .map_err(|e| map_polars_err("Failed to collect dataset", e))?;
    let row_count = df.height();
    let column_count = df.width();
    let mut col_profiles = Vec::with_capacity(column_count);

    for column in df.columns() {
        let series = column.as_materialized_series();
        let null_count = series.null_count();
        let null_rate = if row_count > 0 {
            ((null_count as f64 / row_count as f64) * 10_000.0).round() / 10_000.0
        } else {
            0.0
        };
        let distinct_count = series.n_unique().unwrap_or(0);
        let is_numeric = series.dtype().is_primitive_numeric();
        let (min, max, mean, median, std) = if is_numeric {
            let f_series = series.cast(&DataType::Float64).ok();
            let mean = f_series.as_ref().and_then(|s| s.mean());
            let median = f_series.as_ref().and_then(|s| s.median());
            let std = f_series.as_ref().and_then(|s| s.std(1));
            let min = f_series
                .as_ref()
                .and_then(|s| s.min::<f64>().ok().flatten())
                .map(AnalysisCell::Float);
            let max = f_series
                .as_ref()
                .and_then(|s| s.max::<f64>().ok().flatten())
                .map(AnalysisCell::Float);
            (min, max, mean, median, std)
        } else {
            (None, None, None, None, None)
        };
        col_profiles.push(ColumnProfile {
            name: series.name().to_string(),
            dtype: series.dtype().to_string(),
            null_count,
            null_rate,
            distinct_count,
            min,
            max,
            mean,
            median,
            std,
        });
    }

    let sample = df_to_analysis_table(&df, req.sample_rows.clamp(1, 100));
    let profile_result = TabularProfileResult {
        source_path: req.source.path.clone(),
        row_count,
        column_count,
        columns: col_profiles.clone(),
        sample: sample.clone(),
    };

    // Build a normalized summary table of columns for downstream display/charting.
    let summary_rows = col_profiles
        .iter()
        .map(|c| {
            vec![
                AnalysisCell::String(c.name.clone()),
                AnalysisCell::String(c.dtype.clone()),
                AnalysisCell::Int(c.null_count as i64),
                AnalysisCell::Float(c.null_rate),
                AnalysisCell::Int(c.distinct_count as i64),
                c.mean.map(AnalysisCell::Float).unwrap_or(AnalysisCell::Null),
                c.median
                    .map(AnalysisCell::Float)
                    .unwrap_or(AnalysisCell::Null),
            ]
        })
        .collect::<Vec<_>>();
    let summary_table = AnalysisTable {
        columns: vec![
            "column".into(),
            "dtype".into(),
            "null_count".into(),
            "null_rate".into(),
            "distinct_count".into(),
            "mean".into(),
            "median".into(),
        ],
        column_types: vec![
            "String".into(),
            "String".into(),
            "Int64".into(),
            "Float64".into(),
            "Int64".into(),
            "Float64".into(),
            "Float64".into(),
        ],
        total_rows: summary_rows.len(),
        rows: summary_rows,
        truncated: false,
    };

    let ev = dataset_evidence(&req.source);
    let obs = StructuralObservation {
        id: format!("obs:{}", Uuid::new_v4()),
        category: "tabular".into(),
        statement: format!(
            "Dataset '{}' contains {} rows across {} columns.",
            req.source.path, row_count, column_count
        ),
        metrics: Some(json!({
            "rowCount": row_count,
            "columnCount": column_count,
        })),
        evidence_ids: vec![ev.id.clone()],
    };

    let mut data_val = serde_json::to_value(profile_result).unwrap_or(Value::Null);
    if let (Some(wb), Some(obj)) = (loaded.workbook_meta, data_val.as_object_mut()) {
        obj.insert("workbook".into(), wb);
    }

    Ok(TabularExecutionOutput {
        table: summary_table,
        data: Some(data_val),
        observations: vec![obs],
        evidence: vec![ev],
        caveats: loaded.caveats,
    })
}

fn json_to_lit(value: &Value) -> CoreResult<Expr> {
    match value {
        Value::Null => Ok(lit(NULL)),
        Value::Bool(b) => Ok(lit(*b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(lit(i))
            } else if let Some(f) = n.as_f64() {
                Ok(lit(f))
            } else {
                Err(CoreError::InvalidPath("Invalid numeric literal in filter".into()))
            }
        }
        Value::String(s) => Ok(lit(s.as_str())),
        _ => Err(CoreError::InvalidPath(
            "Filter value must be a scalar (or array for 'in')".into(),
        )),
    }
}

fn build_filter_expr(f: &TabularFilter) -> CoreResult<Expr> {
    let c = col(&f.column);
    match f.op.as_str() {
        "is_null" => Ok(c.is_null()),
        "not_null" => Ok(c.is_not_null()),
        "eq" => Ok(c.eq(json_to_lit(
            f.value
                .as_ref()
                .ok_or_else(|| CoreError::InvalidPath("filter 'eq' requires value".into()))?,
        )?)),
        "ne" => Ok(c.neq(json_to_lit(
            f.value
                .as_ref()
                .ok_or_else(|| CoreError::InvalidPath("filter 'ne' requires value".into()))?,
        )?)),
        "lt" => Ok(c.lt(json_to_lit(
            f.value
                .as_ref()
                .ok_or_else(|| CoreError::InvalidPath("filter 'lt' requires value".into()))?,
        )?)),
        "lte" => Ok(c.lt_eq(json_to_lit(
            f.value
                .as_ref()
                .ok_or_else(|| CoreError::InvalidPath("filter 'lte' requires value".into()))?,
        )?)),
        "gt" => Ok(c.gt(json_to_lit(
            f.value
                .as_ref()
                .ok_or_else(|| CoreError::InvalidPath("filter 'gt' requires value".into()))?,
        )?)),
        "gte" => Ok(c.gt_eq(json_to_lit(
            f.value
                .as_ref()
                .ok_or_else(|| CoreError::InvalidPath("filter 'gte' requires value".into()))?,
        )?)),
        "contains" => {
            let needle = f
                .value
                .as_ref()
                .and_then(|v| v.as_str())
                .ok_or_else(|| {
                    CoreError::InvalidPath("filter 'contains' requires a string value".into())
                })?;
            Ok(c.cast(DataType::String)
                .str()
                .contains_literal(lit(needle)))
        }
        "in" => {
            let arr = f
                .value
                .as_ref()
                .and_then(|v| v.as_array())
                .ok_or_else(|| {
                    CoreError::InvalidPath("filter 'in' requires an array value".into())
                })?;
            if arr.is_empty() {
                return Ok(lit(false));
            }
            let mut combined = c.clone().eq(json_to_lit(&arr[0])?);
            for item in &arr[1..] {
                combined = combined.or(c.clone().eq(json_to_lit(item)?));
            }
            Ok(combined)
        }
        other => Err(CoreError::InvalidPath(format!(
            "Unsupported filter operator '{other}'"
        ))),
    }
}

pub fn execute_query(
    data_dir: &Path,
    req: &TabularQueryRequest,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<TabularExecutionOutput> {
    let mut lf = load_lazy_frame(data_dir, &req.source, prior_tables)?;
    let mut evidence = vec![dataset_evidence(&req.source)];

    if let Some(ref join) = req.join {
        if join.left_on.is_empty() || join.left_on.len() != join.right_on.len() {
            return Err(CoreError::InvalidPath(
                "join requires non-empty matching leftOn and rightOn keys".into(),
            ));
        }
        let right_lf = load_lazy_frame(data_dir, &join.right_source, prior_tables)?;
        evidence.push(dataset_evidence(&join.right_source));
        let how = match join.how.as_str() {
            "inner" => JoinType::Inner,
            "left" => JoinType::Left,
            "outer" | "full" => JoinType::Full,
            other => {
                return Err(CoreError::InvalidPath(format!(
                    "Unsupported join type '{other}'"
                )));
            }
        };
        let left_exprs: Vec<Expr> = join.left_on.iter().map(|c| col(c)).collect();
        let right_exprs: Vec<Expr> = join.right_on.iter().map(|c| col(c)).collect();
        lf = lf.join(right_lf, left_exprs, right_exprs, JoinArgs::new(how));
    }

    for derive in &req.derive {
        let left = col(&derive.left_column).cast(DataType::Float64);
        let right = match (&derive.right_column, derive.right_literal) {
            (Some(rc), _) => col(rc).cast(DataType::Float64),
            (None, Some(v)) => lit(v),
            (None, None) => {
                return Err(CoreError::InvalidPath(format!(
                    "derive '{}' requires rightColumn or rightLiteral",
                    derive.r#as
                )));
            }
        };
        let expr = match derive.op.as_str() {
            "add" => left + right,
            "sub" => left - right,
            "mul" => left * right,
            "div" => left / right,
            other => {
                return Err(CoreError::InvalidPath(format!(
                    "Unsupported derive op '{other}'"
                )));
            }
        };
        lf = lf.with_column(expr.alias(&derive.r#as));
    }

    for f in &req.filter {
        lf = lf.filter(build_filter_expr(f)?);
    }

    if !req.group_by.is_empty() || !req.aggregates.is_empty() {
        let mut agg_exprs = Vec::with_capacity(req.aggregates.len());
        for agg in &req.aggregates {
            let expr = match agg.op.as_str() {
                "count" => match agg.column.as_deref() {
                    Some(c) => col(c).count(),
                    None => len(),
                },
                "sum" => col(agg.column.as_deref().ok_or_else(|| {
                    CoreError::InvalidPath("aggregate 'sum' requires column".into())
                })?)
                .cast(DataType::Float64)
                .sum(),
                "min" => col(agg.column.as_deref().ok_or_else(|| {
                    CoreError::InvalidPath("aggregate 'min' requires column".into())
                })?)
                .min(),
                "max" => col(agg.column.as_deref().ok_or_else(|| {
                    CoreError::InvalidPath("aggregate 'max' requires column".into())
                })?)
                .max(),
                "mean" => col(agg.column.as_deref().ok_or_else(|| {
                    CoreError::InvalidPath("aggregate 'mean' requires column".into())
                })?)
                .cast(DataType::Float64)
                .mean(),
                "median" => col(agg.column.as_deref().ok_or_else(|| {
                    CoreError::InvalidPath("aggregate 'median' requires column".into())
                })?)
                .cast(DataType::Float64)
                .median(),
                "std" => col(agg.column.as_deref().ok_or_else(|| {
                    CoreError::InvalidPath("aggregate 'std' requires column".into())
                })?)
                .cast(DataType::Float64)
                .std(1),
                "n_unique" => col(agg.column.as_deref().ok_or_else(|| {
                    CoreError::InvalidPath("aggregate 'n_unique' requires column".into())
                })?)
                .n_unique(),
                other => {
                    return Err(CoreError::InvalidPath(format!(
                        "Unsupported aggregate op '{other}'"
                    )));
                }
            };
            agg_exprs.push(expr.alias(&agg.r#as));
        }

        if req.group_by.is_empty() {
            lf = lf.select(agg_exprs);
        } else {
            let keys: Vec<Expr> = req.group_by.iter().map(|k| col(k)).collect();
            lf = lf.group_by_stable(keys).agg(agg_exprs);
        }
    } else if !req.select.is_empty() {
        let cols: Vec<Expr> = req.select.iter().map(|c| col(c)).collect();
        lf = lf.select(cols);
    }

    if !req.sort.is_empty() {
        let sort_cols: Vec<String> = req.sort.iter().map(|s| s.column.clone()).collect();
        let descending: Vec<bool> = req
            .sort
            .iter()
            .map(|s| s.direction.eq_ignore_ascii_case("desc"))
            .collect();
        lf = lf.sort(
            sort_cols,
            SortMultipleOptions::default().with_order_descending_multi(descending),
        );
    }

    let df = lf
        .collect()
        .map_err(|e| map_polars_err("Tabular query execution failed", e))?;

    let row_cap = req
        .limit
        .unwrap_or(DEFAULT_MAX_OUTPUT_ROWS)
        .clamp(1, HARD_MAX_OUTPUT_ROWS);
    let table = df_to_analysis_table(&df, row_cap);

    let mut caveats = Vec::new();
    if table.truncated {
        caveats.push(format!(
            "Output truncated to {} of {} rows.",
            table.rows.len(),
            table.total_rows
        ));
    }

    let obs = StructuralObservation {
        id: format!("obs:{}", Uuid::new_v4()),
        category: "tabular".into(),
        statement: format!(
            "Executed tabular query on '{}' returning {} rows and {} columns.",
            req.source.path,
            table.total_rows,
            table.columns.len()
        ),
        metrics: Some(json!({
            "totalRows": table.total_rows,
            "returnedRows": table.rows.len(),
            "columns": table.columns,
        })),
        evidence_ids: evidence.iter().map(|e| e.id.clone()).collect(),
    };

    Ok(TabularExecutionOutput {
        table,
        data: None,
        observations: vec![obs],
        evidence,
        caveats,
    })
}

pub fn execute_distribution(
    data_dir: &Path,
    req: &TabularDistributionRequest,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<TabularExecutionOutput> {
    let lf = load_lazy_frame(data_dir, &req.source, prior_tables)?;
    let df = lf
        .select([col(&req.column)])
        .collect()
        .map_err(|e| map_polars_err("Failed to read distribution column", e))?;
    let series = df
        .column(&req.column)
        .map_err(|e| map_polars_err("Column not found", e))?
        .as_materialized_series();

    let total = series.len();
    let ev = dataset_evidence(&req.source);

    if series.dtype().is_primitive_numeric() {
        let f_series = series
            .cast(&DataType::Float64)
            .map_err(|e| map_polars_err("Numeric cast failed", e))?;
        let vals: Vec<f64> = f_series
            .f64()
            .map_err(|e| map_polars_err("Numeric extraction failed", e))?
            .into_no_null_iter()
            .filter(|v| v.is_finite())
            .collect();
        if vals.is_empty() {
            return Ok(TabularExecutionOutput {
                table: AnalysisTable::empty(),
                data: Some(json!({ "kind": "numeric", "nonNullCount": 0 })),
                observations: vec![StructuralObservation {
                    id: format!("obs:{}", Uuid::new_v4()),
                    category: "tabular".into(),
                    statement: format!("Column '{}' has no non-null finite numeric values.", req.column),
                    metrics: None,
                    evidence_ids: vec![ev.id.clone()],
                }],
                evidence: vec![ev],
                caveats: Vec::new(),
            });
        }
        let min_v = vals.iter().copied().fold(f64::INFINITY, f64::min);
        let max_v = vals.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let bins = req.bins.clamp(2, 100);
        let span = (max_v - min_v).max(f64::EPSILON);
        let width = span / bins as f64;
        let mut counts = vec![0usize; bins];
        for v in &vals {
            let idx = (((*v - min_v) / width).floor() as usize).min(bins - 1);
            counts[idx] += 1;
        }
        let non_null = vals.len();
        let rows: Vec<Vec<AnalysisCell>> = counts
            .iter()
            .enumerate()
            .map(|(i, &cnt)| {
                let lo = min_v + i as f64 * width;
                let hi = min_v + (i + 1) as f64 * width;
                let share = ((cnt as f64 / non_null as f64) * 10_000.0).round() / 100.0;
                vec![
                    AnalysisCell::String(format!("{lo:.3}..{hi:.3}")),
                    AnalysisCell::Float(lo),
                    AnalysisCell::Float(hi),
                    AnalysisCell::Int(cnt as i64),
                    AnalysisCell::Float(share),
                ]
            })
            .collect();
        let table = AnalysisTable {
            columns: vec![
                "bucket".into(),
                "min".into(),
                "max".into(),
                "count".into(),
                "percent".into(),
            ],
            column_types: vec![
                "String".into(),
                "Float64".into(),
                "Float64".into(),
                "Int64".into(),
                "Float64".into(),
            ],
            total_rows: rows.len(),
            rows,
            truncated: false,
        };
        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "tabular".into(),
            statement: format!(
                "Numeric distribution of '{}': {} non-null values ranging from {:.4} to {:.4} across {} bins.",
                req.column, non_null, min_v, max_v, bins
            ),
            metrics: Some(json!({ "min": min_v, "max": max_v, "nonNullCount": non_null, "totalCount": total })),
            evidence_ids: vec![ev.id.clone()],
        };
        Ok(TabularExecutionOutput {
            table,
            data: Some(json!({ "kind": "numeric", "min": min_v, "max": max_v, "nonNullCount": non_null })),
            observations: vec![obs],
            evidence: vec![ev],
            caveats: Vec::new(),
        })
    } else {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for idx in 0..series.len() {
            let key = match series.get(idx).unwrap_or(AnyValue::Null) {
                AnyValue::Null => "(null)".to_string(),
                AnyValue::String(s) => s.to_string(),
                AnyValue::StringOwned(s) => s.to_string(),
                other => other.to_string(),
            };
            *counts.entry(key).or_insert(0) += 1;
        }
        let mut ranked: Vec<(String, usize)> = counts.into_iter().collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let distinct = ranked.len();
        let top_k = req.top_k.clamp(1, 200);
        let truncated = ranked.len() > top_k;
        let rows: Vec<Vec<AnalysisCell>> = ranked
            .into_iter()
            .take(top_k)
            .map(|(val, cnt)| {
                let share = if total > 0 {
                    ((cnt as f64 / total as f64) * 10_000.0).round() / 100.0
                } else {
                    0.0
                };
                vec![
                    AnalysisCell::String(val),
                    AnalysisCell::Int(cnt as i64),
                    AnalysisCell::Float(share),
                ]
            })
            .collect();
        let table = AnalysisTable {
            columns: vec!["value".into(), "count".into(), "percent".into()],
            column_types: vec!["String".into(), "Int64".into(), "Float64".into()],
            total_rows: distinct,
            rows,
            truncated,
        };
        let obs = StructuralObservation {
            id: format!("obs:{}", Uuid::new_v4()),
            category: "tabular".into(),
            statement: format!(
                "Categorical distribution of '{}': {} distinct values across {} rows.",
                req.column, distinct, total
            ),
            metrics: Some(json!({ "distinctValues": distinct, "totalRows": total })),
            evidence_ids: vec![ev.id.clone()],
        };
        Ok(TabularExecutionOutput {
            table,
            data: Some(json!({ "kind": "categorical", "distinctValues": distinct, "totalRows": total })),
            observations: vec![obs],
            evidence: vec![ev],
            caveats: Vec::new(),
        })
    }
}

pub fn execute_correlation(
    data_dir: &Path,
    req: &TabularCorrelationRequest,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<TabularExecutionOutput> {
    let lf = load_lazy_frame(data_dir, &req.source, prior_tables)?;
    let df = lf
        .collect()
        .map_err(|e| map_polars_err("Failed to collect dataset for correlation", e))?;

    let target_cols: Vec<String> = if req.columns.is_empty() {
        df.columns()
            .iter()
            .filter(|c| c.dtype().is_primitive_numeric())
            .map(|c| c.name().to_string())
            .take(20)
            .collect()
    } else {
        req.columns.clone()
    };

    if target_cols.len() < 2 {
        return Err(CoreError::InvalidPath(
            "Correlation requires at least 2 numeric columns".into(),
        ));
    }

    let mut vectors: Vec<(String, Vec<Option<f64>>)> = Vec::with_capacity(target_cols.len());
    for name in &target_cols {
        let s = df
            .column(name)
            .map_err(|e| map_polars_err("Unknown column in correlation", e))?
            .as_materialized_series()
            .cast(&DataType::Float64)
            .map_err(|e| map_polars_err("Column is not numeric", e))?;
        let vals: Vec<Option<f64>> = s
            .f64()
            .map_err(|e| map_polars_err("Float64 access failed", e))?
            .iter()
            .map(|v| v.filter(|x| x.is_finite()))
            .collect();
        vectors.push((name.clone(), vals));
    }

    let mut rows = Vec::new();
    let mut strongest: Option<(String, String, f64)> = None;
    for i in 0..vectors.len() {
        for j in (i + 1)..vectors.len() {
            let (r, n_pairs) = pearson(&vectors[i].1, &vectors[j].1);
            if let Some(rv) = r {
                if strongest
                    .as_ref()
                    .map(|s| rv.abs() > s.2.abs())
                    .unwrap_or(true)
                {
                    strongest = Some((vectors[i].0.clone(), vectors[j].0.clone(), rv));
                }
            }
            rows.push(vec![
                AnalysisCell::String(vectors[i].0.clone()),
                AnalysisCell::String(vectors[j].0.clone()),
                r.map(|v| AnalysisCell::Float((v * 10_000.0).round() / 10_000.0))
                    .unwrap_or(AnalysisCell::Null),
                AnalysisCell::Int(n_pairs as i64),
            ]);
        }
    }

    let table = AnalysisTable {
        columns: vec![
            "column_a".into(),
            "column_b".into(),
            "pearson_r".into(),
            "pair_count".into(),
        ],
        column_types: vec![
            "String".into(),
            "String".into(),
            "Float64".into(),
            "Int64".into(),
        ],
        total_rows: rows.len(),
        rows,
        truncated: false,
    };

    let ev = dataset_evidence(&req.source);
    let statement = if let Some((a, b, r)) = &strongest {
        format!(
            "Computed Pearson correlations across {} numeric columns; strongest pair is '{}' vs '{}' (r = {:.4}).",
            target_cols.len(),
            a,
            b,
            r
        )
    } else {
        format!(
            "Computed Pearson correlations across {} numeric columns (no non-constant pairs found).",
            target_cols.len()
        )
    };
    let obs = StructuralObservation {
        id: format!("obs:{}", Uuid::new_v4()),
        category: "tabular".into(),
        statement,
        metrics: strongest.map(|(a, b, r)| json!({ "columnA": a, "columnB": b, "pearsonR": r })),
        evidence_ids: vec![ev.id.clone()],
    };

    Ok(TabularExecutionOutput {
        table,
        data: None,
        observations: vec![obs],
        evidence: vec![ev],
        caveats: Vec::new(),
    })
}

fn pearson(a: &[Option<f64>], b: &[Option<f64>]) -> (Option<f64>, usize) {
    let mut xs = Vec::new();
    let mut ys = Vec::new();
    for (x, y) in a.iter().zip(b.iter()) {
        if let (Some(xv), Some(yv)) = (x, y) {
            xs.push(*xv);
            ys.push(*yv);
        }
    }
    let n = xs.len();
    if n < 2 {
        return (None, n);
    }
    let mean_x = xs.iter().sum::<f64>() / n as f64;
    let mean_y = ys.iter().sum::<f64>() / n as f64;
    let mut num = 0.0;
    let mut den_x = 0.0;
    let mut den_y = 0.0;
    for (x, y) in xs.iter().zip(ys.iter()) {
        let dx = *x - mean_x;
        let dy = *y - mean_y;
        num += dx * dy;
        den_x += dx * dx;
        den_y += dy * dy;
    }
    let denom = (den_x * den_y).sqrt();
    if denom <= f64::EPSILON {
        (None, n)
    } else {
        (Some(num / denom), n)
    }
}

pub fn execute_timeseries(
    data_dir: &Path,
    req: &TabularTimeseriesRequest,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<TabularExecutionOutput> {
    let lf = load_lazy_frame(data_dir, &req.source, prior_tables)?;
    let df = lf
        .select([col(&req.date_column), col(&req.value_column)])
        .collect()
        .map_err(|e| map_polars_err("Failed to load timeseries columns", e))?;

    let date_series = df
        .column(&req.date_column)
        .map_err(|e| map_polars_err("Date column missing", e))?
        .as_materialized_series()
        .cast(&DataType::String)
        .map_err(|e| map_polars_err("Failed to stringify date column", e))?;
    let val_series = df
        .column(&req.value_column)
        .map_err(|e| map_polars_err("Value column missing", e))?
        .as_materialized_series()
        .cast(&DataType::Float64)
        .map_err(|e| map_polars_err("Value column must be numeric", e))?;

    let mut buckets: std::collections::BTreeMap<String, Vec<f64>> = std::collections::BTreeMap::new();
    let mut skipped = 0usize;
    for idx in 0..df.height() {
        let raw_date = match date_series.get(idx).unwrap_or(AnyValue::Null) {
            AnyValue::String(s) => s.to_string(),
            AnyValue::StringOwned(s) => s.to_string(),
            _ => {
                skipped += 1;
                continue;
            }
        };
        let Some(bucket_key) = bucket_date_key(&raw_date, &req.bucket) else {
            skipped += 1;
            continue;
        };
        if let AnyValue::Float64(v) = val_series.get(idx).unwrap_or(AnyValue::Null) {
            if v.is_finite() {
                buckets.entry(bucket_key).or_default().push(v);
            }
        }
    }

    let mut series_vals: Vec<(String, f64, usize)> = Vec::with_capacity(buckets.len());
    for (k, vals) in buckets {
        let n = vals.len();
        let metric = match req.agg.as_str() {
            "count" => n as f64,
            "mean" => vals.iter().sum::<f64>() / n.max(1) as f64,
            "min" => vals.iter().copied().fold(f64::INFINITY, f64::min),
            "max" => vals.iter().copied().fold(f64::NEG_INFINITY, f64::max),
            _ => vals.iter().sum::<f64>(),
        };
        series_vals.push((k, metric, n));
    }

    let window = req.rolling_window.unwrap_or(0);
    let mut rows = Vec::with_capacity(series_vals.len());
    for (idx, (period, value, cnt)) in series_vals.iter().enumerate() {
        let delta = if idx > 0 {
            AnalysisCell::Float(value - series_vals[idx - 1].1)
        } else {
            AnalysisCell::Null
        };
        let rolling = if window >= 2 && idx + 1 >= window {
            let sum: f64 = series_vals[idx + 1 - window..=idx]
                .iter()
                .map(|x| x.1)
                .sum();
            AnalysisCell::Float(sum / window as f64)
        } else {
            AnalysisCell::Null
        };
        rows.push(vec![
            AnalysisCell::String(period.clone()),
            AnalysisCell::Float(*value),
            AnalysisCell::Int(*cnt as i64),
            delta,
            rolling,
        ]);
    }

    let table = AnalysisTable {
        columns: vec![
            "period".into(),
            "value".into(),
            "row_count".into(),
            "period_delta".into(),
            "rolling_mean".into(),
        ],
        column_types: vec![
            "String".into(),
            "Float64".into(),
            "Int64".into(),
            "Float64".into(),
            "Float64".into(),
        ],
        total_rows: rows.len(),
        rows,
        truncated: false,
    };

    let ev = dataset_evidence(&req.source);
    let mut caveats = Vec::new();
    if skipped > 0 {
        caveats.push(format!("Skipped {skipped} rows with unparseable dates."));
    }
    let obs = StructuralObservation {
        id: format!("obs:{}", Uuid::new_v4()),
        category: "tabular".into(),
        statement: format!(
            "Aggregated '{}' by {} ({}) over {} time buckets.",
            req.value_column,
            req.bucket,
            req.agg,
            table.total_rows
        ),
        metrics: Some(json!({ "buckets": table.total_rows, "skippedRows": skipped })),
        evidence_ids: vec![ev.id.clone()],
    };

    Ok(TabularExecutionOutput {
        table,
        data: None,
        observations: vec![obs],
        evidence: vec![ev],
        caveats,
    })
}

fn bucket_date_key(raw: &str, bucket: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() < 7 {
        return None;
    }
    let date_part = trimmed.get(0..10).unwrap_or(trimmed);
    let parts: Vec<&str> = date_part.split('-').collect();
    if parts.len() < 2 {
        return None;
    }
    let year: i32 = parts[0].parse().ok()?;
    let month: u32 = parts[1].parse().ok()?;
    if !(1..=12).contains(&month) {
        return None;
    }
    let day: u32 = parts.get(2).and_then(|d| d.parse().ok()).unwrap_or(1);
    match bucket {
        "year" => Some(format!("{year:04}")),
        "quarter" => Some(format!("{year:04}-Q{}", (month - 1) / 3 + 1)),
        "month" => Some(format!("{year:04}-{month:02}")),
        "week" => {
            let d = chrono::NaiveDate::from_ymd_opt(year, month, day.clamp(1, 28))?;
            let iso = chrono::Datelike::iso_week(&d);
            Some(format!("{:04}-W{:02}", iso.year(), iso.week()))
        }
        "day" => Some(format!("{year:04}-{month:02}-{day:02}")),
        _ => Some(format!("{year:04}-{month:02}")),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TabularAnomaliesRequest {
    pub source: TabularSource,
    /// Numeric column to inspect for outliers / change-points.
    pub column: String,
    /// Optional label / date / ID column to include in anomaly rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_column: Option<String>,
    /// `"modified_zscore" | "zscore" | "iqr" | "rolling"`
    #[serde(default = "default_anomaly_method")]
    pub method: String,
    /// Sensitivity threshold (defaults: 3.5 modified_zscore, 3.0 zscore/rolling, 1.5 iqr).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f64>,
    /// Window size for `"rolling"` change-point detection (default 5).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rolling_window: Option<usize>,
    /// Maximum anomaly rows returned (default 50, max 500).
    #[serde(default = "default_anomaly_limit")]
    pub limit: usize,
}

fn default_anomaly_method() -> String {
    "modified_zscore".to_string()
}

fn default_anomaly_limit() -> usize {
    50
}

fn sorted_quantile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * q.clamp(0.0, 1.0)).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub fn execute_anomalies(
    data_dir: &Path,
    req: &TabularAnomaliesRequest,
    prior_tables: &HashMap<String, AnalysisTable>,
) -> CoreResult<TabularExecutionOutput> {
    let lf = load_lazy_frame(data_dir, &req.source, prior_tables)?;
    let mut select_exprs = vec![col(&req.column).cast(DataType::Float64).alias("__val")];
    if let Some(ref lbl) = req.label_column {
        select_exprs.push(col(lbl).cast(DataType::String).alias("__lbl"));
    }
    let df = lf
        .select(select_exprs)
        .collect()
        .map_err(|e| map_polars_err("Tabular anomaly scan failed", e))?;

    let val_col = df
        .column("__val")
        .map_err(|e| map_polars_err("Read anomaly target column", e))?
        .f64()
        .map_err(|e| map_polars_err("Cast anomaly target to f64", e))?;
    let lbl_col = req
        .label_column
        .as_ref()
        .and_then(|_| df.column("__lbl").ok())
        .and_then(|c| c.str().ok());

    let mut pairs: Vec<(usize, String, f64)> = Vec::new();
    for (idx, opt_v) in val_col.iter().enumerate() {
        if let Some(v) = opt_v {
            if v.is_finite() {
                let label = lbl_col
                    .and_then(|s| s.get(idx))
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("row_{idx}"));
                pairs.push((idx, label, v));
            }
        }
    }

    let ev = dataset_evidence(&req.source);
    if pairs.len() < 3 {
        return Ok(TabularExecutionOutput {
            table: AnalysisTable::empty(),
            data: Some(json!({ "method": req.method, "evaluatedRows": pairs.len(), "anomalyCount": 0 })),
            observations: vec![StructuralObservation {
                id: format!("obs:{}", Uuid::new_v4()),
                category: "tabular".into(),
                statement: format!(
                    "Fewer than 3 finite numeric values found in '{}' ({} rows); anomaly detection skipped.",
                    req.column,
                    pairs.len()
                ),
                metrics: Some(json!({ "evaluatedRows": pairs.len(), "anomalyCount": 0 })),
                evidence_ids: vec![ev.id.clone()],
            }],
            evidence: vec![ev],
            caveats: vec!["Insufficient finite numeric rows for anomaly detection.".into()],
        });
    }

    let method = req.method.as_str();
    let mut anomalies: Vec<(usize, String, f64, f64, f64, &str)> = Vec::new();
    let baseline_info: Value;

    match method {
        "iqr" => {
            let k = req.threshold.unwrap_or(1.5).max(0.1);
            let mut sorted: Vec<f64> = pairs.iter().map(|p| p.2).collect();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let q1 = sorted_quantile(&sorted, 0.25);
            let q3 = sorted_quantile(&sorted, 0.75);
            let iqr = (q3 - q1).max(1e-9);
            let low = q1 - k * iqr;
            let high = q3 + k * iqr;
            let med = sorted_quantile(&sorted, 0.5);
            for (idx, lbl, v) in &pairs {
                if *v < low || *v > high {
                    let score = if *v > high {
                        (*v - q3) / iqr
                    } else {
                        (q1 - *v) / iqr
                    };
                    let dir = if *v > high { "high" } else { "low" };
                    anomalies.push((*idx, lbl.clone(), *v, med, score, dir));
                }
            }
            baseline_info = json!({ "q1": q1, "median": med, "q3": q3, "iqr": iqr, "lowerFence": low, "upperFence": high, "threshold": k });
        }
        "zscore" => {
            let thresh = req.threshold.unwrap_or(3.0).max(0.5);
            let n = pairs.len() as f64;
            let mean = pairs.iter().map(|p| p.2).sum::<f64>() / n;
            let var = pairs.iter().map(|p| (p.2 - mean).powi(2)).sum::<f64>() / (n - 1.0).max(1.0);
            let std = var.sqrt();
            if std > 1e-12 {
                for (idx, lbl, v) in &pairs {
                    let z = (*v - mean) / std;
                    if z.abs() >= thresh {
                        let dir = if z > 0.0 { "high" } else { "low" };
                        anomalies.push((*idx, lbl.clone(), *v, mean, z.abs(), dir));
                    }
                }
            }
            baseline_info = json!({ "mean": mean, "std": std, "threshold": thresh });
        }
        "rolling" => {
            let thresh = req.threshold.unwrap_or(3.0).max(0.5);
            let win = req.rolling_window.unwrap_or(5).clamp(3, 200);
            for pos in win..pairs.len() {
                let slice = &pairs[pos - win..pos];
                let mean = slice.iter().map(|p| p.2).sum::<f64>() / win as f64;
                let var = slice.iter().map(|p| (p.2 - mean).powi(2)).sum::<f64>()
                    / (win - 1).max(1) as f64;
                let std = var.sqrt();
                let (idx, ref lbl, v) = pairs[pos];
                let denom = std.max(mean.abs() * 1e-6).max(1e-9);
                let z = (v - mean) / denom;
                if z.abs() >= thresh && (v - mean).abs() > 1e-9 {
                    let dir = if z > 0.0 { "spike" } else { "drop" };
                    anomalies.push((idx, lbl.clone(), v, mean, z.abs(), dir));
                }
            }
            baseline_info = json!({ "rollingWindow": win, "threshold": thresh });
        }
        _ => {
            // Default: robust Modified Z-score using Median & MAD
            let thresh = req.threshold.unwrap_or(3.5).max(0.5);
            let mut sorted: Vec<f64> = pairs.iter().map(|p| p.2).collect();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let med = sorted_quantile(&sorted, 0.5);
            let mut abs_devs: Vec<f64> = pairs.iter().map(|p| (p.2 - med).abs()).collect();
            abs_devs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let mad = sorted_quantile(&abs_devs, 0.5);
            if mad > 1e-12 {
                for (idx, lbl, v) in &pairs {
                    let mz = 0.6745 * (*v - med) / mad;
                    if mz.abs() >= thresh {
                        let dir = if mz > 0.0 { "high" } else { "low" };
                        anomalies.push((*idx, lbl.clone(), *v, med, mz.abs(), dir));
                    }
                }
            }
            baseline_info = json!({ "median": med, "mad": mad, "threshold": thresh });
        }
    }

    anomalies.sort_by(|a, b| {
        b.4.partial_cmp(&a.4)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });

    let total_anomalies = anomalies.len();
    let limit = req.limit.clamp(1, 500);
    let rows: Vec<Vec<AnalysisCell>> = anomalies
        .into_iter()
        .take(limit)
        .map(|(idx, lbl, val, baseline, score, dir)| {
            vec![
                AnalysisCell::Int(idx as i64),
                AnalysisCell::String(lbl),
                AnalysisCell::Float((val * 10_000.0).round() / 10_000.0),
                AnalysisCell::Float((baseline * 10_000.0).round() / 10_000.0),
                AnalysisCell::Float((score * 10_000.0).round() / 10_000.0),
                AnalysisCell::String(dir.into()),
            ]
        })
        .collect();

    let table = AnalysisTable {
        columns: vec![
            "row_index".into(),
            req.label_column
                .clone()
                .unwrap_or_else(|| "label".into()),
            "value".into(),
            "baseline".into(),
            "deviation_score".into(),
            "direction".into(),
        ],
        column_types: vec![
            "Int64".into(),
            "String".into(),
            "Float64".into(),
            "Float64".into(),
            "Float64".into(),
            "String".into(),
        ],
        total_rows: total_anomalies,
        truncated: total_anomalies > limit,
        rows,
    };

    let obs = StructuralObservation {
        id: format!("obs:{}", Uuid::new_v4()),
        category: "tabular".into(),
        statement: format!(
            "Anomaly scan ({method}) on '{}' evaluated {} finite rows and detected {} anomalous point(s).",
            req.column,
            pairs.len(),
            total_anomalies
        ),
        metrics: Some(json!({
            "method": method,
            "column": req.column,
            "evaluatedRows": pairs.len(),
            "anomalyCount": total_anomalies,
        })),
        evidence_ids: vec![ev.id.clone()],
    };

    Ok(TabularExecutionOutput {
        table,
        data: Some(json!({
            "method": method,
            "column": req.column,
            "evaluatedRows": pairs.len(),
            "anomalyCount": total_anomalies,
            "baseline": baseline_info,
        })),
        observations: vec![obs],
        evidence: vec![ev],
        caveats: Vec::new(),
    })
}
