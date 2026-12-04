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
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WritePageResponse {
    pub ok: bool,
    pub path: String,
    pub bytes_written: usize,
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

    // Try exact path if it already ends in .md/.mdx, else try `<path>.md` then `<path>/index.md`.
    if normalized.ends_with(".md") || normalized.ends_with(".mdx") {
        let fs_path = resolve_content_path(data_dir, &normalized)?;
        return Ok((normalized, fs_path));
    }

    let direct_md = resolve_content_path(data_dir, &format!("{normalized}.md"))?;
    if direct_md.is_file() {
        return Ok((normalized, direct_md));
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

    Ok(WritePageResponse {
        ok: true,
        path: normalized,
        bytes_written: content.len(),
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
    let (from_norm, from_fs) = resolve_markdown_target(data_dir, from_virtual_path)?;
    if !from_fs.is_file() {
        return Err(CoreError::NotFound(from_norm));
    }

    let to_norm = normalize_virtual_path(to_virtual_path);
    if to_norm.is_empty() {
        return Err(CoreError::InvalidPath("destination path cannot be empty".into()));
    }
    let to_target = if to_norm.ends_with(".md") || to_norm.ends_with(".mdx") {
        to_norm.clone()
    } else {
        format!("{to_norm}.md")
    };
    let to_fs = resolve_content_path(data_dir, &to_target)?;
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
}
