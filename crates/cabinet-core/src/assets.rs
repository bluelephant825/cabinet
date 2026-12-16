use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};
use crate::path_policy::{normalize_virtual_path, resolve_content_path};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetWriteResponse {
    pub ok: bool,
    pub path: String,
    pub bytes_written: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetDeleteResponse {
    pub ok: bool,
    pub path: String,
}

#[derive(Debug, Clone)]
pub struct AssetMetadata {
    pub total_size: u64,
    pub content_type: &'static str,
    pub cache_control: &'static str,
    pub etag: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

pub fn mime_type_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "m4v" => "video/x-m4v",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "ts" | "m2ts" => "video/mp2t",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "mka" => "audio/x-matroska",
        "pdf" => "application/pdf",
        "epub" => "application/epub+zip",
        "zip" => "application/zip",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "csv" | "typ" | "txt" | "md" | "mdx" | "markdown" | "mermaid" | "mmd" => {
            "text/plain; charset=utf-8"
        }
        "json" | "ipynb" => "application/json; charset=utf-8",
        "xml" | "drawio" | "dio" => "application/xml; charset=utf-8",
        "yaml" | "yml" => "text/yaml; charset=utf-8",
        "tex" | "latex" => "text/x-tex; charset=utf-8",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xlsm" => "application/vnd.ms-excel.sheet.macroEnabled.12",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "glb" => "model/gltf-binary",
        "gltf" => "model/gltf+json",
        "wasm" => "application/wasm",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

/// Binary office/PDF document extensions must be written through the revision-checked
/// document service rather than raw `/api/assets` PUT (mirrors `src/lib/documents/policy.ts`).
pub fn is_protected_binary_document(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".docx")
        || lower.ends_with(".xlsx")
        || lower.ends_with(".xlsm")
        || lower.ends_with(".pptx")
        || lower.ends_with(".pdf")
}

fn is_no_cache_ext(ext: &str) -> bool {
    matches!(
        ext,
        "html"
            | "tex"
            | "latex"
            | "csv"
            | "md"
            | "mdx"
            | "markdown"
            | "txt"
            | "json"
            | "xml"
            | "yaml"
            | "yml"
            | "ipynb"
            | "typ"
            | "mermaid"
            | "mmd"
            | "svg"
            | "drawio"
            | "dio"
    )
}

pub fn stat_asset(data_dir: &Path, virtual_path: &str) -> CoreResult<(std::path::PathBuf, AssetMetadata)> {
    let normalized = normalize_virtual_path(virtual_path);
    if normalized.is_empty() {
        return Err(CoreError::InvalidPath("asset path cannot be empty".into()));
    }
    let fs_path = resolve_content_path(data_dir, &normalized)?;
    if !fs_path.exists() {
        return Err(CoreError::NotFound(normalized));
    }
    let meta = fs::metadata(&fs_path)?;
    if meta.is_dir() {
        return Err(CoreError::InvalidPath(format!(
            "{normalized} is a directory"
        )));
    }
    let total_size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);

    let ext = fs_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let is_doc_asset = matches!(ext.as_str(), "docx" | "xlsx" | "xlsm" | "pptx" | "pdf");
    let cache_control = if is_doc_asset {
        "private, no-cache"
    } else if is_no_cache_ext(&ext) {
        "private, no-cache, must-revalidate"
    } else {
        "private, max-age=3600"
    };
    let etag = Some(format!("W/\"{total_size}-{mtime_ms}\""));

    Ok((
        fs_path.clone(),
        AssetMetadata {
            total_size,
            content_type: mime_type_for_path(&fs_path),
            cache_control,
            etag,
        },
    ))
}

/// Parse an HTTP `Range: bytes=start-end` header against `total_size`.
/// Returns `Ok(Some(range))` for valid ranges, `Ok(None)` if not a bytes range header,
/// or `Err(())` if unsatisfiable (416).
pub fn parse_byte_range(header: &str, total_size: u64) -> Result<Option<ByteRange>, ()> {
    let trimmed = header.trim();
    let Some(spec) = trimmed.strip_prefix("bytes=") else {
        return Ok(None);
    };
    // Multi-range not needed; handle single range.
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return Err(());
    };
    if total_size == 0 {
        return Err(());
    }

    let (start, end) = if start_raw.is_empty() {
        let suffix: u64 = end_raw.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let s = total_size.saturating_sub(suffix);
        (s, total_size - 1)
    } else {
        let s: u64 = start_raw.parse().map_err(|_| ())?;
        let e: u64 = if end_raw.is_empty() {
            total_size - 1
        } else {
            end_raw.parse::<u64>().map_err(|_| ())?.min(total_size - 1)
        };
        (s, e)
    };

    if start > end || start >= total_size {
        return Err(());
    }
    Ok(Some(ByteRange { start, end }))
}

pub fn read_asset_range(fs_path: &Path, range: ByteRange) -> CoreResult<Vec<u8>> {
    let len = (range.end - range.start + 1) as usize;
    let mut file = File::open(fs_path)?;
    file.seek(SeekFrom::Start(range.start))?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)?;
    Ok(buf)
}

fn write_asset_bytes_confined(
    data_dir: &Path,
    virtual_path: &str,
    bytes: &[u8],
    allow_binary_documents: bool,
) -> CoreResult<AssetWriteResponse> {
    let normalized = normalize_virtual_path(virtual_path);
    if normalized.is_empty() {
        return Err(CoreError::InvalidPath("asset path cannot be empty".into()));
    }
    if !allow_binary_documents && is_protected_binary_document(&normalized) {
        return Err(CoreError::PathTraversal(
            "binary document writes must use the document service".into(),
        ));
    }

    let fs_path = resolve_content_path(data_dir, &normalized)?;
    let parent = fs_path
        .parent()
        .ok_or_else(|| CoreError::InvalidPath(normalized.clone()))?;
    fs::create_dir_all(parent)?;

    let canonical_root = fs::canonicalize(data_dir)?;
    let canonical_parent = fs::canonicalize(parent)?;
    if !canonical_parent.starts_with(&canonical_root) {
        return Err(CoreError::PathTraversal(virtual_path.to_string()));
    }

    let mut tmp = NamedTempFile::new_in(&canonical_parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&fs_path).map_err(|e| CoreError::Io(e.error))?;

    Ok(AssetWriteResponse {
        ok: true,
        path: normalized,
        bytes_written: bytes.len(),
    })
}

pub fn write_asset_atomic(
    data_dir: &Path,
    virtual_path: &str,
    bytes: &[u8],
) -> CoreResult<AssetWriteResponse> {
    write_asset_bytes_confined(data_dir, virtual_path, bytes, false)
}

/// Atomic file-import writer for browser-facing `/api/upload` endpoints.
/// Keeps strict room-path confinement while permitting user-imported binary
/// document formats (`.xlsx`, `.xlsm`, `.docx`, `.pptx`, `.pdf`, `.epub`).
pub fn write_uploaded_asset_atomic(
    data_dir: &Path,
    virtual_path: &str,
    bytes: &[u8],
) -> CoreResult<AssetWriteResponse> {
    write_asset_bytes_confined(data_dir, virtual_path, bytes, true)
}

pub fn delete_asset(data_dir: &Path, virtual_path: &str) -> CoreResult<AssetDeleteResponse> {
    let normalized = normalize_virtual_path(virtual_path);
    if normalized.is_empty() {
        return Err(CoreError::InvalidPath("asset path cannot be empty".into()));
    }
    let fs_path = resolve_content_path(data_dir, &normalized)?;
    if !fs_path.is_file() {
        return Err(CoreError::NotFound(normalized));
    }
    fs::remove_file(&fs_path)?;
    Ok(AssetDeleteResponse {
        ok: true,
        path: normalized,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_http_byte_ranges() {
        assert_eq!(
            parse_byte_range("bytes=0-4", 10),
            Ok(Some(ByteRange { start: 0, end: 4 }))
        );
        assert_eq!(
            parse_byte_range("bytes=5-", 10),
            Ok(Some(ByteRange { start: 5, end: 9 }))
        );
        assert_eq!(
            parse_byte_range("bytes=-3", 10),
            Ok(Some(ByteRange { start: 7, end: 9 }))
        );
        assert_eq!(parse_byte_range("bytes=20-30", 10), Err(()));
    }

    #[test]
    fn enforces_binary_document_policy_and_atomic_asset_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let blocked = write_asset_atomic(tmp.path(), "work/report.docx", b"PK");
        assert!(blocked.is_err());

        // User file imports allow binary office/PDF documents while preserving confinement
        let uploaded_xlsx =
            write_uploaded_asset_atomic(tmp.path(), "work/analysis.xlsx", b"PK\x03\x04").unwrap();
        assert_eq!(uploaded_xlsx.path, "work/analysis.xlsx");
        assert_eq!(uploaded_xlsx.bytes_written, 4);
        assert!(write_uploaded_asset_atomic(tmp.path(), "../escape.xlsx", b"PK").is_err());

        let ok = write_asset_atomic(tmp.path(), "work/data.csv", b"a,b\n1,2\n").unwrap();
        assert_eq!(ok.bytes_written, 8);

        let (fs_path, meta) = stat_asset(tmp.path(), "work/data.csv").unwrap();
        assert_eq!(meta.total_size, 8);
        assert_eq!(meta.content_type, "text/plain; charset=utf-8");
        let slice = read_asset_range(&fs_path, ByteRange { start: 0, end: 2 }).unwrap();
        assert_eq!(slice, b"a,b");

        delete_asset(tmp.path(), "work/data.csv").unwrap();
        assert!(stat_asset(tmp.path(), "work/data.csv").is_err());
    }

    #[test]
    fn serves_mermaid_diagrams_as_inline_text_not_octet_stream() {
        let tmp = TempDir::new().unwrap();
        for rel in ["diagrams/venn.mermaid", "diagrams/flow.mmd"] {
            write_asset_atomic(tmp.path(), rel, b"graph TD\n  A --> B\n").unwrap();
            let (_, meta) = stat_asset(tmp.path(), rel).unwrap();
            assert_eq!(meta.content_type, "text/plain; charset=utf-8");
            assert_eq!(meta.cache_control, "private, no-cache, must-revalidate");
        }
    }
}
