use std::env;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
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
    if let Ok(cwd) = env::current_dir() {
        roots.push(cwd.join("resources").join("documents"));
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
}
