//! Direct `.xlsx` and `.xlsm` worksheet ingestion into Polars through Cabinet's
//! existing `xlsx-sidecar` binary.
//!
//! Security & safety invariants:
//! - Room-path confinement is enforced via `cabinet_core::path_policy::resolve_content_path`.
//! - Workbook macros (`.xlsm` / `vbaProject.bin`) are NEVER executed; cached cell values
//!   are read directly from OOXML worksheet XML via `xlsx-sidecar`.
//! - Formulas (cached vs. uncached), Excel error cells (`#N/A`, `#DIV/0!`, etc.), blank
//!   cells, pivot tables, embedded charts/images, sparklines, and hidden sheets are
//!   explicitly surfaced in `caveats`.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::thread;
use std::time::Duration;

use polars::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;

use cabinet_core::documents::find_xlsx_binary;
use cabinet_core::error::{CoreError, CoreResult};
use cabinet_core::path_policy::resolve_content_path;

use crate::artifact::{AnalysisCell, AnalysisTable};
use crate::tabular::analysis_table_to_df;

/// Hard analytical caps per ingested sheet to protect memory budgets.
const MAX_INGEST_ROWS: usize = 100_000;
const MAX_INGEST_COLS: usize = 256;
const MAX_CELLS_PER_CHUNK: usize = 80_000;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSheetInfo {
    pub index: usize,
    pub id: String,
    pub name: String,
    pub row_count: usize,
    pub column_count: usize,
    pub hidden: bool,
    pub table_count: usize,
    pub pivot_table_count: usize,
    pub sparkline_count: usize,
    pub cell_image_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct XlsxWorkbookInfo {
    pub path: String,
    pub is_macro_enabled: bool,
    pub has_vba_project: bool,
    pub active_tab: usize,
    pub date_1904: bool,
    pub visual_count: usize,
    pub sheets: Vec<XlsxSheetInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub caveats: Vec<String>,
}

pub struct XlsxLoadedData {
    pub df: DataFrame,
    pub table: AnalysisTable,
    pub workbook: XlsxWorkbookInfo,
    pub selected_sheets: Vec<String>,
    pub caveats: Vec<String>,
    pub formula_cached_count: usize,
    pub formula_uncached_count: usize,
    pub error_cell_count: usize,
}

struct SidecarClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl SidecarClient {
    fn spawn() -> CoreResult<Self> {
        let bin = find_xlsx_binary().ok_or_else(|| {
            CoreError::Internal(
                "xlsx-sidecar binary is not installed; cannot ingest .xlsx/.xlsm workbooks".into(),
            )
        })?;
        let mut child = Command::new(&bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| CoreError::Internal(format!("Failed to start xlsx-sidecar: {e}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| CoreError::Internal("xlsx-sidecar stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| CoreError::Internal("xlsx-sidecar stdout unavailable".into()))?;
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
        })
    }

    fn call(&mut self, mut cmd: Value) -> CoreResult<Value> {
        let req_id = format!("req-{}", self.next_id);
        self.next_id += 1;
        if let Some(obj) = cmd.as_object_mut() {
            obj.insert("version".into(), json!(1));
            obj.insert("requestId".into(), json!(req_id));
        }
        let line = serde_json::to_string(&cmd)
            .map_err(|e| CoreError::Internal(format!("Serialize xlsx-sidecar request: {e}")))?;
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|_| self.stdin.write_all(b"\n"))
            .and_then(|_| self.stdin.flush())
            .map_err(|e| CoreError::Internal(format!("Write to xlsx-sidecar failed: {e}")))?;

        let mut resp_line = String::new();
        let n = self
            .stdout
            .read_line(&mut resp_line)
            .map_err(|e| CoreError::Internal(format!("Read from xlsx-sidecar failed: {e}")))?;
        if n == 0 {
            return Err(CoreError::Internal(
                "xlsx-sidecar closed stdout unexpectedly".into(),
            ));
        }
        let parsed: Value = serde_json::from_str(resp_line.trim())
            .map_err(|e| CoreError::Internal(format!("Parse xlsx-sidecar response: {e}")))?;
        if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let msg = parsed
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
                .unwrap_or("unknown xlsx-sidecar error");
            return Err(CoreError::Internal(format!("xlsx-sidecar error: {msg}")));
        }
        Ok(parsed.get("result").cloned().unwrap_or(Value::Null))
    }

    fn close_session(&mut self, session_id: &str) {
        let _ = self.call(json!({
            "command": "close",
            "sessionId": session_id,
        }));
    }
}

impl Drop for SidecarClient {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn parse_workbook_meta(
    virtual_path: &str,
    open_result: &Value,
    has_vba_project: bool,
) -> (String, XlsxWorkbookInfo) {
    let session_id = open_result
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let active_tab = open_result
        .get("activeTab")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;
    let date_1904 = open_result
        .get("date1904")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let visual_count = open_result
        .get("visuals")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let is_macro_enabled =
        virtual_path.to_ascii_lowercase().ends_with(".xlsm") || has_vba_project;

    let mut sheets = Vec::new();
    if let Some(arr) = open_result.get("sheets").and_then(|v| v.as_array()) {
        for (idx, s) in arr.iter().enumerate() {
            sheets.push(XlsxSheetInfo {
                index: idx,
                id: s
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                name: s
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Sheet")
                    .to_string(),
                row_count: s.get("rowCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                column_count: s.get("columnCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                hidden: s.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false),
                table_count: s
                    .get("tables")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0),
                pivot_table_count: s
                    .get("pivotTables")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0),
                sparkline_count: s
                    .get("sparklines")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0),
                cell_image_count: s
                    .get("cellImages")
                    .and_then(|v| v.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0),
            });
        }
    }

    let mut caveats = Vec::new();
    if is_macro_enabled {
        caveats.push(
            "Macro-enabled workbook (.xlsm / VBA project): macros are never executed during analysis; only stored worksheet values are read."
                .into(),
        );
    }
    if visual_count > 0 {
        caveats.push(format!(
            "Workbook contains {visual_count} embedded visual object(s) (charts/shapes/pictures) ignored during tabular ingestion."
        ));
    }

    let info = XlsxWorkbookInfo {
        path: virtual_path.to_string(),
        is_macro_enabled,
        has_vba_project,
        active_tab,
        date_1904,
        visual_count,
        sheets,
        caveats,
    };
    (session_id, info)
}

fn detect_vba_in_archive(client: &mut SidecarClient, resolved: &Path) -> bool {
    if let Ok(manifest) = client.call(json!({
        "command": "archive_manifest",
        "path": resolved.to_string_lossy(),
    })) {
        if let Some(entries) = manifest.get("entries").and_then(|v| v.as_array()) {
            return entries.iter().any(|e| {
                let name = e
                    .as_str()
                    .or_else(|| e.get("name").and_then(|v| v.as_str()))
                    .unwrap_or("")
                    .to_ascii_lowercase();
                name.contains("vbaproject.bin")
                    || name.contains("vbadata.xml")
                    || name.contains("macrosheets/")
            });
        }
    }
    false
}

/// Fast metadata-only workbook inspection via `xlsx-sidecar` (never executes macros).
pub fn inspect_xlsx_workbook(data_dir: &Path, virtual_path: &str) -> CoreResult<XlsxWorkbookInfo> {
    let resolved = resolve_content_path(data_dir, virtual_path)?;
    if !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Workbook not found: {virtual_path}"
        )));
    }
    let mut client = SidecarClient::spawn()?;
    let has_vba = detect_vba_in_archive(&mut client, &resolved);
    let open_res = client.call(json!({
        "command": "open",
        "path": resolved.to_string_lossy(),
        "locale": "en",
    }))?;
    let (session_id, info) = parse_workbook_meta(virtual_path, &open_res, has_vba);
    if !session_id.is_empty() {
        client.close_session(&session_id);
    }
    Ok(info)
}

fn is_excel_error_literal(s: &str) -> bool {
    matches!(
        s.trim(),
        "#N/A"
            | "#DIV/0!"
            | "#VALUE!"
            | "#REF!"
            | "#NAME?"
            | "#NUM!"
            | "#NULL!"
            | "#CALC!"
            | "#SPILL!"
            | "#GETTING_DATA"
    )
}

fn resolve_target_sheets<'a>(
    workbook: &'a XlsxWorkbookInfo,
    sheet: Option<&str>,
    sheets: Option<&[String]>,
) -> CoreResult<Vec<&'a XlsxSheetInfo>> {
    if workbook.sheets.is_empty() {
        return Err(CoreError::InvalidPath(format!(
            "Workbook '{}' contains no worksheets",
            workbook.path
        )));
    }

    let lookup = |selector: &str| -> CoreResult<&'a XlsxSheetInfo> {
        let trimmed = selector.trim();
        if let Some(found) = workbook
            .sheets
            .iter()
            .find(|s| s.name.eq_ignore_ascii_case(trimmed))
        {
            return Ok(found);
        }
        if let Ok(idx) = trimmed.parse::<usize>() {
            if let Some(found) = workbook.sheets.get(idx) {
                return Ok(found);
            }
        }
        let available: Vec<&str> = workbook.sheets.iter().map(|s| s.name.as_str()).collect();
        Err(CoreError::NotFound(format!(
            "Worksheet '{trimmed}' not found in '{}'. Available sheets: {}",
            workbook.path,
            available.join(", ")
        )))
    };

    if let Some(multi) = sheets {
        if !multi.is_empty() {
            if multi.len() == 1 && multi[0].trim() == "*" {
                let visible: Vec<&XlsxSheetInfo> = workbook
                    .sheets
                    .iter()
                    .filter(|s| !s.hidden && s.row_count > 0 && s.column_count > 0)
                    .collect();
                if !visible.is_empty() {
                    return Ok(visible);
                }
                return Ok(workbook.sheets.iter().collect());
            }
            let mut chosen = Vec::new();
            let mut seen = HashSet::new();
            for sel in multi {
                let s = lookup(sel)?;
                if seen.insert(s.index) {
                    chosen.push(s);
                }
            }
            return Ok(chosen);
        }
    }

    if let Some(single) = sheet.map(str::trim).filter(|s| !s.is_empty()) {
        if single == "*" {
            let visible: Vec<&XlsxSheetInfo> = workbook
                .sheets
                .iter()
                .filter(|s| !s.hidden && s.row_count > 0 && s.column_count > 0)
                .collect();
            if !visible.is_empty() {
                return Ok(visible);
            }
            return Ok(workbook.sheets.iter().collect());
        }
        return Ok(vec![lookup(single)?]);
    }

    // Default: activeTab if non-empty, otherwise first non-empty visible sheet, else sheet 0
    if let Some(active) = workbook.sheets.get(workbook.active_tab) {
        if active.row_count > 0 && active.column_count > 0 {
            return Ok(vec![active]);
        }
    }
    if let Some(first_nonempty) = workbook
        .sheets
        .iter()
        .find(|s| !s.hidden && s.row_count > 0 && s.column_count > 0)
    {
        return Ok(vec![first_nonempty]);
    }
    Ok(vec![&workbook.sheets[0]])
}

struct ParsedSheet {
    name: String,
    headers: Vec<String>,
    rows: Vec<Vec<AnalysisCell>>,
    formula_cached: usize,
    formula_uncached: usize,
    error_cells: usize,
    caveats: Vec<String>,
}

fn read_single_sheet(
    client: &mut SidecarClient,
    session_id: &str,
    sheet: &XlsxSheetInfo,
    header_row_override: Option<usize>,
) -> CoreResult<ParsedSheet> {
    let mut caveats = Vec::new();
    if sheet.hidden {
        caveats.push(format!("Worksheet '{}' is marked hidden in Excel.", sheet.name));
    }
    if sheet.pivot_table_count > 0 {
        caveats.push(format!(
            "Worksheet '{}' contains {} PivotTable(s); cached cell output values are read as flat rows.",
            sheet.name, sheet.pivot_table_count
        ));
    }
    if sheet.sparkline_count > 0 {
        caveats.push(format!(
            "Worksheet '{}' contains {} sparkline group(s) ignored during tabular ingestion.",
            sheet.name, sheet.sparkline_count
        ));
    }
    if sheet.cell_image_count > 0 {
        caveats.push(format!(
            "Worksheet '{}' contains {} in-cell image(s) ignored during tabular ingestion.",
            sheet.name, sheet.cell_image_count
        ));
    }

    if sheet.row_count == 0 || sheet.column_count == 0 {
        caveats.push(format!("Worksheet '{}' is empty.", sheet.name));
        return Ok(ParsedSheet {
            name: sheet.name.clone(),
            headers: Vec::new(),
            rows: Vec::new(),
            formula_cached: 0,
            formula_uncached: 0,
            error_cells: 0,
            caveats,
        });
    }

    let capped_rows = sheet.row_count.min(MAX_INGEST_ROWS);
    let capped_cols = sheet.column_count.min(MAX_INGEST_COLS);
    if sheet.row_count > MAX_INGEST_ROWS {
        caveats.push(format!(
            "Worksheet '{}' truncated to {MAX_INGEST_ROWS} of {} rows.",
            sheet.name, sheet.row_count
        ));
    }
    if sheet.column_count > MAX_INGEST_COLS {
        caveats.push(format!(
            "Worksheet '{}' truncated to {MAX_INGEST_COLS} of {} columns.",
            sheet.name, sheet.column_count
        ));
    }

    let chunk_rows = (MAX_CELLS_PER_CHUNK / capped_cols.max(1)).clamp(1, 2000);
    let mut row_cells: HashMap<usize, HashMap<usize, AnalysisCell>> = HashMap::new();
    let mut max_seen_col = 0usize;
    let mut formula_cached = 0usize;
    let mut formula_uncached = 0usize;
    let mut error_cells = 0usize;

    let mut start_row = 0usize;
    while start_row < capped_rows {
        let end_row = (start_row + chunk_rows - 1).min(capped_rows - 1);
        let mut attempts = 0usize;
        let result = loop {
            let res = client.call(json!({
                "command": "read_range",
                "sessionId": session_id,
                "sheetId": sheet.id,
                "range": {
                    "startRow": start_row,
                    "endRow": end_row,
                    "startColumn": 0,
                    "endColumn": capped_cols - 1,
                }
            }))?;
            let complete = res
                .get("indexingComplete")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let has_cells = res
                .get("cells")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            if complete || has_cells || attempts >= 20 {
                break res;
            }
            attempts += 1;
            thread::sleep(Duration::from_millis(50));
        };

        if let Some(cells) = result.get("cells").and_then(|v| v.as_array()) {
            for cell in cells {
                let r = cell.get("row").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let c = cell.get("column").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if c >= capped_cols {
                    continue;
                }
                let has_formula = cell
                    .get("formula")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                let val = cell.get("value");

                let parsed_cell = match val {
                    None | Some(Value::Null) => {
                        if has_formula {
                            formula_uncached += 1;
                        }
                        AnalysisCell::Null
                    }
                    Some(Value::Bool(b)) => {
                        if has_formula {
                            formula_cached += 1;
                        }
                        AnalysisCell::Bool(*b)
                    }
                    Some(Value::Number(num)) => {
                        if has_formula {
                            formula_cached += 1;
                        }
                        if let Some(i) = num.as_i64() {
                            AnalysisCell::Int(i)
                        } else if let Some(f) = num.as_f64() {
                            if f.is_finite()
                                && f.fract().abs() < 1e-12
                                && f >= (i64::MIN as f64)
                                && f <= (i64::MAX as f64)
                            {
                                AnalysisCell::Int(f as i64)
                            } else if f.is_finite() {
                                AnalysisCell::Float(f)
                            } else {
                                AnalysisCell::Null
                            }
                        } else {
                            AnalysisCell::Null
                        }
                    }
                    Some(Value::String(s)) => {
                        if has_formula {
                            formula_cached += 1;
                        }
                        if s.trim().is_empty() {
                            AnalysisCell::Null
                        } else if is_excel_error_literal(s) {
                            error_cells += 1;
                            AnalysisCell::Null
                        } else {
                            AnalysisCell::String(s.clone())
                        }
                    }
                    Some(other) => AnalysisCell::String(other.to_string()),
                };

                if !matches!(parsed_cell, AnalysisCell::Null) {
                    max_seen_col = max_seen_col.max(c);
                    row_cells.entry(r).or_default().insert(c, parsed_cell);
                }
            }
        }
        start_row = end_row + 1;
    }

    if formula_cached > 0 {
        caveats.push(format!(
            "Worksheet '{}' contains {formula_cached} formula cell(s) read using their stored cached values.",
            sheet.name
        ));
    }
    if formula_uncached > 0 {
        caveats.push(format!(
            "Worksheet '{}' contains {formula_uncached} formula cell(s) with no cached value; treated as null (macros/external recalculation are not executed).",
            sheet.name
        ));
    }
    if error_cells > 0 {
        caveats.push(format!(
            "Worksheet '{}' had {error_cells} Excel error cell(s) (e.g. #N/A, #DIV/0!) coerced to null.",
            sheet.name
        ));
    }

    let mut non_empty_rows: Vec<usize> = row_cells.keys().copied().collect();
    non_empty_rows.sort_unstable();
    if non_empty_rows.is_empty() {
        caveats.push(format!(
            "Worksheet '{}' had no populated data cells.",
            sheet.name
        ));
        return Ok(ParsedSheet {
            name: sheet.name.clone(),
            headers: Vec::new(),
            rows: Vec::new(),
            formula_cached,
            formula_uncached,
            error_cells,
            caveats,
        });
    }

    let header_row = header_row_override.unwrap_or(non_empty_rows[0]);
    let width = max_seen_col + 1;

    // Build deduplicated column header names from header_row
    let mut headers = Vec::with_capacity(width);
    let mut used_names: HashMap<String, usize> = HashMap::new();
    let header_map = row_cells.get(&header_row);
    for c in 0..width {
        let raw_name = header_map
            .and_then(|m| m.get(&c))
            .map(|cell| match cell {
                AnalysisCell::String(s) => s.trim().to_string(),
                AnalysisCell::Int(i) => i.to_string(),
                AnalysisCell::Float(f) => f.to_string(),
                AnalysisCell::Bool(b) => b.to_string(),
                AnalysisCell::Null => String::new(),
            })
            .unwrap_or_default();
        let base = if raw_name.is_empty() {
            format!("col_{}", c + 1)
        } else {
            raw_name
        };
        let count = used_names.entry(base.clone()).or_insert(0);
        *count += 1;
        if *count == 1 {
            headers.push(base);
        } else {
            headers.push(format!("{base}_{}", *count));
        }
    }

    let mut rows = Vec::new();
    for &r in &non_empty_rows {
        if r <= header_row {
            continue;
        }
        let cmap = &row_cells[&r];
        let mut row = Vec::with_capacity(width);
        let mut any_non_null = false;
        for c in 0..width {
            let cell = cmap.get(&c).cloned().unwrap_or(AnalysisCell::Null);
            if !matches!(cell, AnalysisCell::Null) {
                any_non_null = true;
            }
            row.push(cell);
        }
        if any_non_null {
            rows.push(row);
        }
    }

    Ok(ParsedSheet {
        name: sheet.name.clone(),
        headers,
        rows,
        formula_cached,
        formula_uncached,
        error_cells,
        caveats,
    })
}

/// Load one or multiple worksheets from a room-confined `.xlsx` or `.xlsm` workbook
/// directly into a typed Polars `DataFrame` via `xlsx-sidecar` (without executing macros).
pub fn load_xlsx_sheets(
    data_dir: &Path,
    virtual_path: &str,
    sheet: Option<&str>,
    sheets: Option<&[String]>,
    header_row: Option<usize>,
) -> CoreResult<XlsxLoadedData> {
    let resolved = resolve_content_path(data_dir, virtual_path)?;
    if !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Workbook not found: {virtual_path}"
        )));
    }

    let mut client = SidecarClient::spawn()?;
    let has_vba = detect_vba_in_archive(&mut client, &resolved);
    let open_res = client.call(json!({
        "command": "open",
        "path": resolved.to_string_lossy(),
        "locale": "en",
    }))?;
    let (session_id, workbook) = parse_workbook_meta(virtual_path, &open_res, has_vba);

    let targets = resolve_target_sheets(&workbook, sheet, sheets)?;
    let mut parsed_sheets = Vec::with_capacity(targets.len());
    for target in targets {
        parsed_sheets.push(read_single_sheet(&mut client, &session_id, target, header_row)?);
    }
    if !session_id.is_empty() {
        client.close_session(&session_id);
    }

    let multi_sheet = parsed_sheets.len() > 1;
    let selected_sheets: Vec<String> = parsed_sheets.iter().map(|s| s.name.clone()).collect();
    let mut caveats = workbook.caveats.clone();
    let mut formula_cached_count = 0usize;
    let mut formula_uncached_count = 0usize;
    let mut error_cell_count = 0usize;

    for ps in &parsed_sheets {
        formula_cached_count += ps.formula_cached;
        formula_uncached_count += ps.formula_uncached;
        error_cell_count += ps.error_cells;
        caveats.extend(ps.caveats.clone());
    }

    // Build unified column header order (prepending `_sheet` when multiple sheets are combined)
    let mut unified_columns: Vec<String> = Vec::new();
    let mut col_index: HashMap<String, usize> = HashMap::new();
    if multi_sheet {
        col_index.insert("_sheet".into(), 0);
        unified_columns.push("_sheet".into());
    }
    for ps in &parsed_sheets {
        for h in &ps.headers {
            if !col_index.contains_key(h) {
                let idx = unified_columns.len();
                col_index.insert(h.clone(), idx);
                unified_columns.push(h.clone());
            }
        }
    }

    let mut unified_rows: Vec<Vec<AnalysisCell>> = Vec::new();
    for ps in &parsed_sheets {
        let map_cols: Vec<usize> = ps.headers.iter().map(|h| col_index[h]).collect();
        for src_row in &ps.rows {
            let mut out_row = vec![AnalysisCell::Null; unified_columns.len()];
            if multi_sheet {
                out_row[0] = AnalysisCell::String(ps.name.clone());
            }
            for (src_i, &dst_i) in map_cols.iter().enumerate() {
                if let Some(cell) = src_row.get(src_i) {
                    out_row[dst_i] = cell.clone();
                }
            }
            unified_rows.push(out_row);
        }
    }

    let table = AnalysisTable {
        columns: unified_columns,
        column_types: Vec::new(),
        total_rows: unified_rows.len(),
        rows: unified_rows,
        truncated: false,
    };

    let df = analysis_table_to_df(&table)?;

    Ok(XlsxLoadedData {
        df,
        table,
        workbook,
        selected_sheets,
        caveats,
        formula_cached_count,
        formula_uncached_count,
        error_cell_count,
    })
}
