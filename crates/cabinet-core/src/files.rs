use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};
use crate::markdown::{FrontmatterData, split_frontmatter};
use crate::path_policy::{is_hidden_entry, normalize_virtual_path, resolve_content_path};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub path: String,
    pub entries: Vec<DirectoryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageDocument {
    pub path: String,
    pub raw: String,
    pub content: String,
    pub frontmatter: FrontmatterData,
    /// Directory relative asset refs resolve against (`path` for directory `index.md`,
    /// parent directory for standalone `.md` files).
    pub asset_base: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WritePageRequest {
    pub path: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_modified: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WritePageResponse {
    pub ok: bool,
    pub path: String,
    pub bytes_written: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeletePageResponse {
    pub ok: bool,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MovePageRequest {
    pub from_path: String,
    pub to_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MovePageResponse {
    pub ok: bool,
    pub from_path: String,
    pub to_path: String,
}

fn format_mtime(meta: &fs::Metadata) -> Option<String> {
    let mtime = meta.modified().ok()?;
    let dur = mtime.duration_since(UNIX_EPOCH).ok()?;
    let dt = DateTime::<Utc>::from_timestamp(dur.as_secs() as i64, dur.subsec_nanos())?;
    Some(dt.to_rfc3339())
}

pub fn list_directory(
    data_dir: &Path,
    virtual_path: &str,
    show_hidden: bool,
) -> CoreResult<DirectoryListing> {
    let normalized = normalize_virtual_path(virtual_path);
    let target = resolve_content_path(data_dir, &normalized)?;
    if !target.exists() {
        return Err(CoreError::NotFound(normalized));
    }
    if !target.is_dir() {
        return Err(CoreError::InvalidPath(format!(
            "{normalized} is not a directory"
        )));
    }

    let mut entries = Vec::new();
    for entry in fs::read_dir(&target)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && is_hidden_entry(&name) {
            continue;
        }
        let meta = match fs::metadata(entry.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let child_vpath = if normalized.is_empty() {
            name.clone()
        } else {
            format!("{normalized}/{name}")
        };
        entries.push(DirectoryEntry {
            name,
            path: child_vpath,
            is_dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            modified: format_mtime(&meta),
        });
    }

    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));

    Ok(DirectoryListing {
        path: normalized,
        entries,
    })
}

fn resolve_markdown_target(data_dir: &Path, virtual_path: &str) -> CoreResult<(String, std::path::PathBuf)> {
    let normalized = normalize_virtual_path(virtual_path);
    if normalized.is_empty() {
        return Err(CoreError::InvalidPath("page path cannot be empty".into()));
    }

    // Try exact path if it already ends in .md/.mdx, else try `<path>.mdx`, `<path>.md`,
    // `<path>/index.mdx`, then `<path>/index.md` (mirroring `src/lib/storage/page-io.ts`).
    if normalized.ends_with(".md") || normalized.ends_with(".mdx") {
        let fs_path = resolve_content_path(data_dir, &normalized)?;
        return Ok((normalized, fs_path));
    }

    let direct_mdx = resolve_content_path(data_dir, &format!("{normalized}.mdx"))?;
    if direct_mdx.is_file() {
        return Ok((normalized, direct_mdx));
    }
    let direct_md = resolve_content_path(data_dir, &format!("{normalized}.md"))?;
    if direct_md.is_file() {
        return Ok((normalized, direct_md));
    }
    let index_mdx = resolve_content_path(data_dir, &format!("{normalized}/index.mdx"))?;
    if index_mdx.is_file() {
        return Ok((normalized, index_mdx));
    }
    let index_md = resolve_content_path(data_dir, &format!("{normalized}/index.md"))?;
    if index_md.is_file() {
        return Ok((normalized, index_md));
    }
    Ok((normalized, direct_md))
}

pub fn read_page(data_dir: &Path, virtual_path: &str) -> CoreResult<PageDocument> {
    let (normalized, fs_path) = resolve_markdown_target(data_dir, virtual_path)?;
    if !fs_path.is_file() {
        return Err(CoreError::NotFound(normalized));
    }
    let meta = fs::metadata(&fs_path)?;
    let raw = fs::read_to_string(&fs_path)?;
    let (frontmatter, content) = split_frontmatter(&raw);
    let is_dir_index = fs_path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n == "index.md" || n == "index.mdx");
    let asset_base = if is_dir_index {
        normalized.clone()
    } else {
        normalized
            .rsplit_once('/')
            .map(|(parent, _)| parent.to_string())
            .unwrap_or_default()
    };
    Ok(PageDocument {
        path: normalized,
        raw,
        content,
        frontmatter,
        asset_base,
        size: meta.len(),
        modified: format_mtime(&meta),
    })
}

/// Atomically write a markdown page inside `data_dir` using a same-directory temp file,
/// `sync_all`, and atomic rename so partial writes are never observed.
pub fn write_page_atomic(
    data_dir: &Path,
    virtual_path: &str,
    content: &str,
) -> CoreResult<WritePageResponse> {
    write_page_atomic_checked(data_dir, virtual_path, content, None)
}

/// Atomically write a markdown page inside `data_dir`, optionally verifying `expected_modified`
/// (from an earlier `PageDocument.modified` / `WritePageResponse.modified`) to reject stale saves.
pub fn write_page_atomic_checked(
    data_dir: &Path,
    virtual_path: &str,
    content: &str,
    expected_modified: Option<&str>,
) -> CoreResult<WritePageResponse> {
    let normalized = normalize_virtual_path(virtual_path);
    if normalized.is_empty() {
        return Err(CoreError::InvalidPath("page path cannot be empty".into()));
    }
    let target_vpath = if normalized.ends_with(".md") || normalized.ends_with(".mdx") {
        normalized.clone()
    } else {
        format!("{normalized}.md")
    };
    let fs_path = resolve_content_path(data_dir, &target_vpath)?;
    if let Some(expected) = expected_modified.map(str::trim).filter(|s| !s.is_empty()) {
        let current_modified = fs::metadata(&fs_path)
            .ok()
            .as_ref()
            .and_then(format_mtime);
        if current_modified.as_deref() != Some(expected) {
            return Err(CoreError::Conflict(format!(
                "page {normalized} was modified concurrently"
            )));
        }
    }
    let parent = fs_path
        .parent()
        .ok_or_else(|| CoreError::InvalidPath(target_vpath.clone()))?;
    fs::create_dir_all(parent)?;

    // Re-validate parent confinement after create_dir_all to prevent TOCTOU symlink tricks.
    let canonical_root = fs::canonicalize(data_dir)?;
    let canonical_parent = fs::canonicalize(parent)?;
    if !canonical_parent.starts_with(&canonical_root) {
        return Err(CoreError::PathTraversal(virtual_path.to_string()));
    }

    let mut tmp = NamedTempFile::new_in(&canonical_parent)?;
    tmp.write_all(content.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(&fs_path)
        .map_err(|e| CoreError::Io(e.error))?;

    let modified = fs::metadata(&fs_path).ok().as_ref().and_then(format_mtime);
    Ok(WritePageResponse {
        ok: true,
        path: normalized,
        bytes_written: content.len(),
        modified,
    })
}

pub fn delete_page(data_dir: &Path, virtual_path: &str) -> CoreResult<DeletePageResponse> {
    let (normalized, fs_path) = resolve_markdown_target(data_dir, virtual_path)?;
    if !fs_path.is_file() {
        return Err(CoreError::NotFound(normalized));
    }
    fs::remove_file(&fs_path)?;
    Ok(DeletePageResponse {
        ok: true,
        path: normalized,
    })
}

pub fn move_page(
    data_dir: &Path,
    from_virtual_path: &str,
    to_virtual_path: &str,
) -> CoreResult<MovePageResponse> {
    let from_norm = normalize_virtual_path(from_virtual_path);
    if from_norm.is_empty() {
        return Err(CoreError::InvalidPath("source path cannot be empty".into()));
    }
    let to_norm = normalize_virtual_path(to_virtual_path);
    if to_norm.is_empty() {
        return Err(CoreError::InvalidPath("destination path cannot be empty".into()));
    }

    let from_exact = resolve_content_path(data_dir, &from_norm)?;
    let (from_fs, to_target) = if from_exact.is_dir() {
        if to_norm == from_norm || to_norm.starts_with(&format!("{from_norm}/")) {
            return Err(CoreError::InvalidPath(
                "cannot move a folder into itself".into(),
            ));
        }
        (from_exact, to_norm.clone())
    } else if from_exact.is_file() {
        // Exact file on disk (e.g. .epub, .pdf, .docx, .png, or explicit .md/.mdx).
        (from_exact, to_norm.clone())
    } else {
        // Extensionless markdown page path -> resolve .md / .mdx target.
        let (_, md_fs) = resolve_markdown_target(data_dir, &from_norm)?;
        if !md_fs.is_file() {
            return Err(CoreError::NotFound(from_norm));
        }
        let target = if to_norm.ends_with(".md") || to_norm.ends_with(".mdx") {
            to_norm.clone()
        } else if md_fs.extension().and_then(|e| e.to_str()) == Some("mdx") {
            format!("{to_norm}.mdx")
        } else {
            format!("{to_norm}.md")
        };
        (md_fs, target)
    };

    let to_fs = resolve_content_path(data_dir, &to_target)?;
    if to_fs.exists() && to_fs != from_fs {
        return Err(CoreError::InvalidPath(format!(
            "destination already exists: {to_norm}"
        )));
    }
    if let Some(parent) = to_fs.parent() {
        fs::create_dir_all(parent)?;
        let canonical_root = fs::canonicalize(data_dir)?;
        let canonical_parent = fs::canonicalize(parent)?;
        if !canonical_parent.starts_with(&canonical_root) {
            return Err(CoreError::PathTraversal(to_virtual_path.to_string()));
        }
    }
    fs::rename(&from_fs, &to_fs)?;
    Ok(MovePageResponse {
        ok: true,
        from_path: from_norm,
        to_path: to_norm,
    })
}

pub fn create_folder(data_dir: &Path, virtual_path: &str) -> CoreResult<String> {
    let normalized = normalize_virtual_path(virtual_path);
    if normalized.is_empty() {
        return Err(CoreError::InvalidPath("folder path cannot be empty".into()));
    }
    let fs_path = resolve_content_path(data_dir, &normalized)?;
    fs::create_dir_all(&fs_path)?;
    Ok(normalized)
}

pub fn create_page(
    data_dir: &Path,
    virtual_path: &str,
    title: Option<&str>,
) -> CoreResult<WritePageResponse> {
    let (normalized, fs_path) = resolve_markdown_target(data_dir, virtual_path)?;
    if fs_path.is_file() {
        return Err(CoreError::InvalidPath(format!(
            "page already exists: {normalized}"
        )));
    }
    let fallback_title = normalized
        .rsplit('/')
        .next()
        .unwrap_or("Untitled")
        .trim_end_matches(".md")
        .trim_end_matches(".mdx");
    let display_title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_title);
    let now = Utc::now().to_rfc3339();
    let mut fm = serde_json::Map::new();
    fm.insert("type".into(), serde_json::Value::String("Untyped".into()));
    fm.insert(
        "title".into(),
        serde_json::Value::String(display_title.to_string()),
    );
    fm.insert("created".into(), serde_json::Value::String(now.clone()));
    fm.insert("modified".into(), serde_json::Value::String(now));
    fm.insert("tags".into(), serde_json::Value::Array(Vec::new()));
    write_page_with_frontmatter(data_dir, &normalized, "", Some(&fm))
}

fn json_to_yaml(val: &serde_json::Value) -> serde_yaml_ng::Value {
    serde_json::to_string(val)
        .ok()
        .and_then(|s| serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&s).ok())
        .unwrap_or(serde_yaml_ng::Value::Null)
}

fn yaml_to_json(val: &serde_yaml_ng::Value) -> serde_json::Value {
    serde_json::to_value(val).unwrap_or(serde_json::Value::Null)
}

pub fn write_page_with_frontmatter(
    data_dir: &Path,
    virtual_path: &str,
    content: &str,
    frontmatter: Option<&serde_json::Map<String, serde_json::Value>>,
) -> CoreResult<WritePageResponse> {
    let (normalized, existing_fs) = resolve_markdown_target(data_dir, virtual_path)?;
    let target_vpath = if existing_fs.is_file()
        && existing_fs.file_name().and_then(|n| n.to_str()) == Some("index.md")
    {
        format!("{normalized}/index.md")
    } else if existing_fs.is_file()
        && existing_fs.file_name().and_then(|n| n.to_str()) == Some("index.mdx")
    {
        format!("{normalized}/index.mdx")
    } else if normalized.ends_with(".md") || normalized.ends_with(".mdx") {
        normalized.clone()
    } else if existing_fs.is_file()
        && existing_fs.extension().and_then(|e| e.to_str()) == Some("mdx")
    {
        format!("{normalized}.mdx")
    } else {
        format!("{normalized}.md")
    };

    let full_text = if let Some(fm_map) = frontmatter {
        let mut merged = fm_map.clone();
        merged.insert(
            "modified".into(),
            serde_json::Value::String(Utc::now().to_rfc3339()),
        );
        let yaml_val = json_to_yaml(&serde_json::Value::Object(merged));
        let yaml_str = serde_yaml_ng::to_string(&yaml_val)
            .map_err(|e| CoreError::Internal(format!("frontmatter yaml error: {e}")))?;
        let trimmed_body = content.trim_start_matches('\n');
        if trimmed_body.is_empty() {
            format!("---\n{yaml_str}---\n")
        } else {
            format!("---\n{yaml_str}---\n\n{trimmed_body}\n")
        }
    } else {
        content.to_string()
    };

    write_page_atomic(data_dir, &target_vpath, &full_text)
}

/// Read a markdown page preserving ALL arbitrary YAML frontmatter keys plus Cabinet defaults,
/// matching the exact `PageData` JSON shape consumed by `src/lib/api/client.ts`.
pub fn read_page_data_json(data_dir: &Path, virtual_path: &str) -> CoreResult<serde_json::Value> {
    let doc = read_page(data_dir, virtual_path)?;
    let normalized = doc.raw.replace("\r\n", "\n");
    let mut fm_obj = serde_json::Map::new();
    if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---\n").or_else(|| rest.find("\n---")) {
            let yaml_block = &rest[..end_idx];
            if let Ok(yaml_val) = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(yaml_block) {
                if let serde_json::Value::Object(map) = yaml_to_json(&yaml_val) {
                    fm_obj = map;
                }
            }
        }
    }

    let now = doc
        .modified
        .clone()
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    let fallback_title = doc
        .path
        .rsplit('/')
        .next()
        .unwrap_or("Untitled")
        .trim_end_matches(".md")
        .trim_end_matches(".mdx")
        .to_string();
    fm_obj
        .entry("type".to_string())
        .or_insert_with(|| serde_json::Value::String("Untyped".into()));
    fm_obj
        .entry("title".to_string())
        .or_insert_with(|| serde_json::Value::String(fallback_title));
    fm_obj
        .entry("created".to_string())
        .or_insert_with(|| serde_json::Value::String(now.clone()));
    fm_obj
        .entry("modified".to_string())
        .or_insert_with(|| serde_json::Value::String(now));
    fm_obj
        .entry("tags".to_string())
        .or_insert_with(|| serde_json::Value::Array(Vec::new()));

    Ok(serde_json::json!({
        "path": doc.path,
        "assetBase": doc.asset_base,
        "content": doc.content.trim(),
        "frontmatter": serde_json::Value::Object(fm_obj),
    }))
}

pub fn rename_page(
    data_dir: &Path,
    from_virtual_path: &str,
    new_name: &str,
) -> CoreResult<String> {
    let clean_name = new_name.trim().trim_matches('/');
    if clean_name.is_empty()
        || clean_name.contains('/')
        || clean_name.contains('\\')
        || clean_name.contains("..")
    {
        return Err(CoreError::InvalidPath(format!(
            "invalid new page name: {new_name}"
        )));
    }
    let from_norm = normalize_virtual_path(from_virtual_path);
    let parent = from_norm
        .rsplit_once('/')
        .map(|(p, _)| p)
        .unwrap_or("");
    let to_norm = if parent.is_empty() {
        clean_name.to_string()
    } else {
        format!("{parent}/{clean_name}")
    };

    let from_dir = resolve_content_path(data_dir, &from_norm)?;
    if from_dir.is_dir() {
        let to_dir = resolve_content_path(data_dir, &to_norm)?;
        fs::rename(&from_dir, &to_dir)?;
        return Ok(to_norm);
    }

    let moved = move_page(data_dir, &from_norm, &to_norm)?;
    Ok(moved.to_path)
}

pub fn delete_page_or_dir(data_dir: &Path, virtual_path: &str) -> CoreResult<DeletePageResponse> {
    let norm = normalize_virtual_path(virtual_path);
    if norm.is_empty() {
        return Err(CoreError::InvalidPath("cannot delete root".into()));
    }
    if let Ok(res) = delete_page(data_dir, &norm) {
        return Ok(res);
    }
    let fs_path = resolve_content_path(data_dir, &norm)?;
    if fs_path.is_dir() {
        fs::remove_dir_all(&fs_path)?;
        return Ok(DeletePageResponse {
            ok: true,
            path: norm,
        });
    }
    if fs_path.is_file() {
        fs::remove_file(&fs_path)?;
        return Ok(DeletePageResponse {
            ok: true,
            path: norm,
        });
    }
    Err(CoreError::NotFound(norm))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn atomic_write_read_and_list_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let written = write_page_atomic(
            tmp.path(),
            "work/notes/spec",
            "---\ntitle: Spec\n---\n# Intro\nHello Rust\n",
        )
        .unwrap();
        assert!(written.ok);
        assert_eq!(written.path, "work/notes/spec");

        let doc = read_page(tmp.path(), "work/notes/spec").unwrap();
        assert_eq!(doc.frontmatter.title.as_deref(), Some("Spec"));
        assert!(doc.content.contains("Hello Rust"));

        let listing = list_directory(tmp.path(), "work/notes", false).unwrap();
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].name, "spec.md");
    }

    #[test]
    fn write_rejects_traversal() {
        let tmp = TempDir::new().unwrap();
        let err = write_page_atomic(tmp.path(), "../escape", "bad").unwrap_err();
        assert_eq!(err.code(), "path_traversal");
    }

    #[test]
    fn moves_and_deletes_binary_files_and_folders() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("My Book.epub");
        fs::write(&src, b"PK\x03\x04fake-epub").unwrap();

        let moved = move_page(tmp.path(), "My Book.epub", "Books/My Book.epub").unwrap();
        assert_eq!(moved.to_path, "Books/My Book.epub");
        assert!(!src.exists());
        assert!(tmp.path().join("Books/My Book.epub").is_file());

        let del = delete_page_or_dir(tmp.path(), "Books/My Book.epub").unwrap();
        assert!(del.ok);
        assert!(!tmp.path().join("Books/My Book.epub").exists());
    }

    #[test]
    fn write_page_atomic_checked_rejects_stale_modified_and_accepts_current() {
        let tmp = TempDir::new().unwrap();
        let first = write_page_atomic(tmp.path(), "notes/conflict", "v1\n").unwrap();
        let m1 = first.modified.expect("expected initial modified timestamp");

        let stale = write_page_atomic_checked(
            tmp.path(),
            "notes/conflict",
            "v2-stale\n",
            Some("1999-01-01T00:00:00Z"),
        )
        .unwrap_err();
        assert_eq!(stale.code(), "conflict");
        assert_eq!(read_page(tmp.path(), "notes/conflict").unwrap().raw, "v1\n");

        let second =
            write_page_atomic_checked(tmp.path(), "notes/conflict", "v2\n", Some(&m1)).unwrap();
        assert!(second.ok);
        assert!(second.modified.is_some());
        assert_eq!(read_page(tmp.path(), "notes/conflict").unwrap().raw, "v2\n");
    }
}
