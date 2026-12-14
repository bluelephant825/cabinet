use std::collections::BTreeMap;
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};
use crate::path_policy::resolve_content_path;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSidecarStatus {
    pub ocr_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ocr_binary: Option<String>,
    pub xlsx_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub xlsx_binary: Option<String>,
    pub genoffice_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub genoffice_entry: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OcrRequest {
    /// Virtual path to an image or PDF inside `CABINET_DATA_DIR`.
    pub path: String,
    /// Optional BCP-47 language hint (e.g. `en-US`).
    #[serde(default)]
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OcrResponse {
    pub path: String,
    pub text: String,
    pub took_ms: u64,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSidecarRequest {
    /// Optional virtual path to a `.xlsx` file inside `CABINET_DATA_DIR` (validated for path confinement).
    #[serde(default)]
    pub path: Option<String>,
    /// JSON command object piped to `xlsx-sidecar` stdin.
    pub payload: JsonValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct XlsxSidecarResponse {
    pub ok: bool,
    pub result: JsonValue,
    pub took_ms: u64,
}

fn platform_triple_dir() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32-x64"
    } else if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
        "darwin-arm64"
    } else if cfg!(target_os = "macos") {
        "darwin-x86_64"
    } else {
        "linux-x64"
    }
}

fn docs_resources_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(dir) = env::var("CABINET_DOC_RESOURCES_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            roots.push(PathBuf::from(trimmed));
        }
    }
    // Packaged Cabinet.app layout: Contents/MacOS/cabinetd -> Contents/Resources/documents
    if let Ok(exe) = env::current_exe() {
        if let Some(macos_dir) = exe.parent() {
            if let Some(contents_dir) = macos_dir.parent() {
                let bundle_docs = contents_dir.join("Resources").join("documents");
                if !roots.contains(&bundle_docs) {
                    roots.push(bundle_docs);
                }
            }
            let sibling_docs = macos_dir.join("resources").join("documents");
            if !roots.contains(&sibling_docs) {
                roots.push(sibling_docs);
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let cwd_docs = cwd.join("resources").join("documents");
        if !roots.contains(&cwd_docs) {
            roots.push(cwd_docs);
        }
    }
    roots
}

pub fn find_ocr_binary() -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "vision-ocr.exe"
    } else {
        "vision-ocr"
    };
    if let Ok(dir) = env::var("CABINET_OCR_HELPER_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            let direct = PathBuf::from(trimmed).join(bin_name);
            if direct.is_file() {
                return Some(direct);
            }
        }
    }
    let plat = platform_triple_dir();
    for root in docs_resources_roots() {
        let candidate = root.join("ocr").join(plat).join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn find_xlsx_binary() -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "xlsx-sidecar.exe"
    } else {
        "xlsx-sidecar"
    };
    let plat = platform_triple_dir();
    for root in docs_resources_roots() {
        let candidate = root.join("xlsx").join(plat).join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let fallback = cwd
            .join("build")
            .join("xlsx-sidecar-target")
            .join("release")
            .join(bin_name);
        if fallback.is_file() {
            return Some(fallback);
        }
    }
    None
}

pub fn find_genoffice_entry() -> Option<PathBuf> {
    for root in docs_resources_roots() {
        let candidate = root.join("genoffice").join("cli").join("genoffice.cjs");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn detect_document_sidecars() -> DocumentSidecarStatus {
    let ocr = find_ocr_binary();
    let xlsx = find_xlsx_binary();
    let genoffice = find_genoffice_entry();
    DocumentSidecarStatus {
        ocr_available: ocr.is_some(),
        ocr_binary: ocr.map(|p| p.to_string_lossy().into_owned()),
        xlsx_available: xlsx.is_some(),
        xlsx_binary: xlsx.map(|p| p.to_string_lossy().into_owned()),
        genoffice_available: genoffice.is_some(),
        genoffice_entry: genoffice.map(|p| p.to_string_lossy().into_owned()),
    }
}

pub fn run_ocr(data_dir: &Path, req: &OcrRequest) -> CoreResult<OcrResponse> {
    let started = Instant::now();
    let fs_path = resolve_content_path(data_dir, &req.path)?;
    if !fs_path.is_file() {
        return Err(CoreError::NotFound(req.path.clone()));
    }
    let bin = find_ocr_binary()
        .ok_or_else(|| CoreError::Internal("vision-ocr helper is not installed".into()))?;

    let mut cmd = Command::new(bin);
    cmd.arg(&fs_path);
    if let Some(ref lang) = req.language {
        if !lang.trim().is_empty() {
            cmd.args(["--lang", lang.trim()]);
        }
    }
    let out = cmd.output()?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(CoreError::Internal(format!("vision-ocr failed: {stderr}")));
    }
    Ok(OcrResponse {
        path: req.path.clone(),
        text: String::from_utf8_lossy(&out.stdout).trim().to_string(),
        took_ms: started.elapsed().as_millis() as u64,
    })
}

pub fn run_xlsx_sidecar(data_dir: &Path, req: &XlsxSidecarRequest) -> CoreResult<XlsxSidecarResponse> {
    let started = Instant::now();
    let mut payload = req.payload.clone();
    if let Some(ref vpath) = req.path {
        let fs_path = resolve_content_path(data_dir, vpath)?;
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "filePath".into(),
                JsonValue::String(fs_path.to_string_lossy().into_owned()),
            );
        }
    }

    let bin = find_xlsx_binary()
        .ok_or_else(|| CoreError::Internal("xlsx-sidecar binary is not installed".into()))?;
    let mut child = Command::new(bin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;

    if let Some(mut stdin) = child.stdin.take() {
        let line = serde_json::to_string(&payload)
            .map_err(|e| CoreError::Internal(format!("xlsx payload json error: {e}")))?;
        stdin.write_all(line.as_bytes())?;
        stdin.write_all(b"\n")?;
    }

    let out = child.wait_with_output()?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(CoreError::Internal(format!(
            "xlsx-sidecar exited with error: {stderr}"
        )));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let first_line = stdout.lines().find(|l| !l.trim().is_empty()).unwrap_or("{}");
    let parsed: JsonValue = serde_json::from_str(first_line)
        .unwrap_or_else(|_| serde_json::json!({ "raw": stdout.trim() }));

    Ok(XlsxSidecarResponse {
        ok: true,
        result: parsed,
        took_ms: started.elapsed().as_millis() as u64,
    })
}

const XLSX_MAX_RANGE_CELLS: usize = 100_000;
const XLSX_MAX_LOADED_CELLS: usize = 1_000_000;
const XLSX_INDEX_WAIT_ATTEMPTS: usize = 120;

struct XlsxSidecarProcess {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl XlsxSidecarProcess {
    fn spawn() -> CoreResult<Self> {
        let bin = find_xlsx_binary()
            .ok_or_else(|| CoreError::Internal("xlsx-sidecar binary is not installed".into()))?;
        let mut child = Command::new(&bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| CoreError::Internal(format!("Failed to spawn xlsx-sidecar: {e}")))?;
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

    fn call(&mut self, mut cmd: JsonValue) -> CoreResult<JsonValue> {
        let req_id = format!("doc-req-{}", self.next_id);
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
        let parsed: JsonValue = serde_json::from_str(resp_line.trim())
            .map_err(|e| CoreError::Internal(format!("Parse xlsx-sidecar response: {e}")))?;
        if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let msg = parsed
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
                .unwrap_or("unknown xlsx-sidecar error");
            return Err(CoreError::Internal(format!("xlsx-sidecar error: {msg}")));
        }
        Ok(parsed.get("result").cloned().unwrap_or(JsonValue::Null))
    }

    fn close_session(&mut self, session_id: &str) {
        if !session_id.is_empty() {
            let _ = self.call(json!({
                "command": "close",
                "sessionId": session_id,
            }));
        }
    }
}

impl Drop for XlsxSidecarProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Load a GenOffice/Univer `XlsxDocumentModel` from a local `.xlsx`/`.xlsm` file
/// via the bundled `xlsx-sidecar` binary. Mirrors `server/documents/xlsx-worker.ts#loadXlsx`.
pub fn load_xlsx_document_model(fs_path: &Path) -> CoreResult<JsonValue> {
    if !fs_path.is_file() {
        return Err(CoreError::NotFound(fs_path.display().to_string()));
    }

    let mut sidecar = XlsxSidecarProcess::spawn()?;
    let metadata = sidecar.call(json!({
        "command": "open",
        "path": fs_path.to_string_lossy(),
        "locale": "en",
    }))?;

    let session_id = metadata
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let load_result = (|| -> CoreResult<JsonValue> {
        let fallback_name = fs_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Workbook.xlsx");
        let wb_name = metadata
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(fallback_name)
            .to_string();
        let active_tab = metadata
            .get("activeTab")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let styles = metadata
            .get("styles")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut remaining = XLSX_MAX_LOADED_CELLS;
        let mut truncated = false;
        let mut out_sheets = Vec::new();

        let raw_sheets = metadata
            .get("sheets")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        for sheet in raw_sheets {
            let sheet_id = sheet
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let sheet_name = sheet
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("Sheet")
                .to_string();
            let row_count = sheet.get("rowCount").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let col_count = sheet
                .get("columnCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as usize;
            let column_widths = sheet
                .get("columnWidths")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let hidden = sheet
                .get("hidden")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let show_grid_lines = sheet
                .get("showGridLines")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            let columns = col_count.max(1);
            let loaded_rows = row_count.min(remaining / columns);
            if loaded_rows < row_count {
                truncated = true;
            }
            remaining = remaining.saturating_sub(loaded_rows * columns);

            let mut cells: Vec<JsonValue> = Vec::new();
            let mut rows_map: BTreeMap<u64, JsonValue> = BTreeMap::new();
            let mut merges_map: BTreeMap<(u64, u64, u64, u64), JsonValue> = BTreeMap::new();

            if loaded_rows > 0 && !sheet_id.is_empty() {
                let rows_per_chunk = (XLSX_MAX_RANGE_CELLS / columns).max(1);
                let mut start_row = 0usize;
                while start_row < loaded_rows {
                    let end_row = (loaded_rows - 1).min(start_row + rows_per_chunk - 1);
                    let mut chunk_res: Option<JsonValue> = None;
                    for attempt in 0..XLSX_INDEX_WAIT_ATTEMPTS {
                        let res = sidecar.call(json!({
                            "command": "read_range",
                            "sessionId": session_id,
                            "sheetId": sheet_id,
                            "range": {
                                "startRow": start_row,
                                "endRow": end_row,
                                "startColumn": 0,
                                "endColumn": columns - 1,
                            }
                        }))?;
                        let complete = res
                            .get("indexingComplete")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let indexed_through = res
                            .get("indexedThroughRow")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(-1);
                        if complete || indexed_through >= end_row as i64 {
                            chunk_res = Some(res);
                            break;
                        }
                        if attempt + 1 < XLSX_INDEX_WAIT_ATTEMPTS {
                            std::thread::sleep(Duration::from_millis(15));
                        }
                    }
                    let res = chunk_res.ok_or_else(|| {
                        CoreError::Internal("XLSX worksheet indexing did not finish in time".into())
                    })?;

                    if let Some(raw_cells) = res.get("cells").and_then(|v| v.as_array()) {
                        for cell in raw_cells {
                            let row = cell.get("row").and_then(|v| v.as_u64()).unwrap_or(0);
                            let column = cell.get("column").and_then(|v| v.as_u64()).unwrap_or(0);
                            let value = cell.get("value").cloned().unwrap_or(JsonValue::Null);
                            let mut obj = serde_json::Map::new();
                            obj.insert("row".into(), json!(row));
                            obj.insert("column".into(), json!(column));
                            obj.insert("value".into(), value);
                            if let Some(formula) = cell
                                .get("formula")
                                .and_then(|v| v.as_str())
                                .filter(|f| !f.is_empty())
                            {
                                obj.insert("formula".into(), json!(formula));
                            }
                            if let Some(style_idx) = cell.get("styleIndex").and_then(|v| v.as_u64())
                            {
                                obj.insert("styleIndex".into(), json!(style_idx));
                            }
                            cells.push(JsonValue::Object(obj));
                        }
                    }
                    if let Some(raw_rows) = res.get("rows").and_then(|v| v.as_array()) {
                        for row_meta in raw_rows {
                            if let Some(r_idx) = row_meta.get("row").and_then(|v| v.as_u64()) {
                                rows_map.insert(r_idx, row_meta.clone());
                            }
                        }
                    }
                    if let Some(raw_merges) = res.get("merges").and_then(|v| v.as_array()) {
                        for merge in raw_merges {
                            let sr = merge.get("startRow").and_then(|v| v.as_u64()).unwrap_or(0);
                            let sc = merge
                                .get("startColumn")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            let er = merge.get("endRow").and_then(|v| v.as_u64()).unwrap_or(0);
                            let ec = merge
                                .get("endColumn")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            merges_map.insert((sr, sc, er, ec), merge.clone());
                        }
                    }
                    start_row += rows_per_chunk;
                }
            }

            out_sheets.push(json!({
                "id": sheet_id,
                "name": sheet_name,
                "rowCount": row_count,
                "columnCount": col_count,
                "cells": cells,
                "rows": rows_map.into_values().collect::<Vec<_>>(),
                "merges": merges_map.into_values().collect::<Vec<_>>(),
                "columnWidths": column_widths,
                "hidden": hidden,
                "showGridLines": show_grid_lines,
            }));
        }

        Ok(json!({
            "format": "xlsx",
            "name": wb_name,
            "activeTab": active_tab,
            "styles": styles,
            "sheets": out_sheets,
            "truncated": truncated,
        }))
    })();

    sidecar.close_session(&session_id);
    load_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn rejects_traversal_in_ocr_and_xlsx_requests() {
        let tmp = TempDir::new().unwrap();
        let err = run_ocr(
            tmp.path(),
            &OcrRequest {
                path: "../../etc/passwd".into(),
                language: None,
            },
        )
        .unwrap_err();
        assert_eq!(err.code(), "path_traversal");

        let xerr = run_xlsx_sidecar(
            tmp.path(),
            &XlsxSidecarRequest {
                path: Some("../escape.xlsx".into()),
                payload: serde_json::json!({ "op": "ping" }),
            },
        )
        .unwrap_err();
        assert_eq!(xerr.code(), "path_traversal");

        // Status detection never panics even when binaries are absent or present.
        let status = detect_document_sidecars();
        assert_eq!(status.ocr_available, status.ocr_binary.is_some());
        assert_eq!(status.xlsx_available, status.xlsx_binary.is_some());
    }

    #[test]
    fn loads_genoffice_xlsx_document_model_when_sidecar_present() {
        if find_xlsx_binary().is_none() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let xlsx_path = tmp.path().join("sample.xlsx");
        let py = r#"
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
    z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    z.writestr('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Empty" sheetId="1" r:id="rId1"/><sheet name="Data" sheetId="2" r:id="rId2"/></sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>')
    z.writestr('xl/worksheets/sheet1.xml', '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>')
    z.writestr('xl/worksheets/sheet2.xml', '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Gap</t></is></c><c r="B1" t="inlineStr"><is><t>Count</t></is></c></row><row r="2"><c r="A2"><v>2</v></c><c r="B2"><f>A2*21</f><v>42</v></c></row></sheetData></worksheet>')
"#;
        let status = Command::new("python3")
            .arg("-c")
            .arg(py)
            .arg(&xlsx_path)
            .status()
            .unwrap();
        assert!(status.success());

        let model = load_xlsx_document_model(&xlsx_path).unwrap();
        assert_eq!(model["format"], "xlsx");
        assert_eq!(model["truncated"], false);
        let sheets = model["sheets"].as_array().unwrap();
        assert_eq!(sheets.len(), 2);
        assert_eq!(sheets[0]["name"], "Empty");
        assert_eq!(sheets[0]["cells"].as_array().unwrap().len(), 0);
        assert_eq!(sheets[1]["name"], "Data");
        let cells = sheets[1]["cells"].as_array().unwrap();
        assert_eq!(cells.len(), 4);
        assert!(cells.iter().any(|c| c["value"] == "Gap"));
        assert!(cells.iter().any(|c| c["value"] == 42 || c["value"] == 42.0));
    }
}
