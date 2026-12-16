use std::path::{Component, Path, PathBuf};

use crate::error::{CoreError, CoreResult};

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    "__pycache__",
    ".venv",
    "dist",
    "build",
    "out",
    "coverage",
    "target",
];

pub fn normalize_virtual_path(raw: &str) -> String {
    let trimmed = raw.trim().replace('\\', "/");
    let trimmed = trimmed.trim_start_matches('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        parts.push(seg);
    }
    parts.join("/")
}

pub fn is_hidden_entry(name: &str) -> bool {
    name.starts_with('.') || IGNORED_DIRS.contains(&name)
}

pub fn is_markdown_file(name: &str) -> bool {
    name.ends_with(".md") || name.ends_with(".mdx")
}

/// Resolve a virtual path strictly inside `data_dir`, rejecting `..` traversal,
/// null bytes, absolute escapes, and existing symlink escapes outside `data_dir`.
pub fn resolve_content_path(data_dir: &Path, virtual_path: &str) -> CoreResult<PathBuf> {
    if virtual_path.contains('\0') {
        return Err(CoreError::InvalidPath("null byte in path".into()));
    }
    let normalized = normalize_virtual_path(virtual_path);

    let mut clean_rel = PathBuf::new();
    for comp in Path::new(&normalized).components() {
        match comp {
            Component::Normal(part) => clean_rel.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::PathTraversal(virtual_path.to_string()));
            }
        }
    }

    let canonical_root = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let candidate = canonical_root.join(&clean_rel);

    // Walk up to the nearest existing ancestor and canonicalize it to catch symlink escapes.
    let mut probe = candidate.as_path();
    while !probe.exists() {
        match probe.parent() {
            Some(parent) => probe = parent,
            None => break,
        }
    }
    if probe.exists() {
        let canonical_probe = std::fs::canonicalize(probe)?;
        if !canonical_probe.starts_with(&canonical_root) {
            return Err(CoreError::PathTraversal(virtual_path.to_string()));
        }
    }

    if !candidate.starts_with(&canonical_root) {
        return Err(CoreError::PathTraversal(virtual_path.to_string()));
    }

    Ok(candidate)
}

/// Strip `data_dir` from `fs_path`, tolerating macOS symlinked roots such as `/var` → `/private/var`.
fn strip_data_dir_prefix<'a>(data_dir: &Path, fs_path: &'a Path) -> Option<PathBuf> {
    if let Ok(rel) = fs_path.strip_prefix(data_dir) {
        return Some(rel.to_path_buf());
    }
    let canon_root = std::fs::canonicalize(data_dir).ok()?;
    if let Ok(rel) = fs_path.strip_prefix(&canon_root) {
        return Some(rel.to_path_buf());
    }
    if let Ok(canon_path) = std::fs::canonicalize(fs_path) {
        if let Ok(rel) = canon_path.strip_prefix(&canon_root) {
            return Some(rel.to_path_buf());
        }
    }
    // For deleted files whose parent still exists, canonicalize the parent + join filename.
    let parent = fs_path.parent()?;
    let file_name = fs_path.file_name()?;
    let canon_parent = std::fs::canonicalize(parent).ok()?;
    let canon_candidate = canon_parent.join(file_name);
    canon_candidate
        .strip_prefix(&canon_root)
        .ok()
        .map(Path::to_path_buf)
}

/// Convert a filesystem path inside `data_dir` to a normalized virtual page path
/// (stripping trailing `/index.md` or `.md`, matching `server/search/index-builder.ts`).
pub fn to_virtual_page_path(data_dir: &Path, fs_path: &Path) -> Option<String> {
    let rel = strip_data_dir_prefix(data_dir, fs_path)?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    let trimmed = rel_str.trim_start_matches('/');
    let stripped = if let Some(s) = trimmed.strip_suffix("/index.md") {
        s
    } else if let Some(s) = trimmed.strip_suffix("/index.mdx") {
        s
    } else if trimmed == "index.md" || trimmed == "index.mdx" {
        ""
    } else if let Some(s) = trimmed.strip_suffix(".md") {
        s
    } else if let Some(s) = trimmed.strip_suffix(".mdx") {
        s
    } else {
        trimmed
    };
    Some(stripped.to_string())
}

/// Validate a filesystem path as an indexable markdown page and return its virtual path.
pub fn virtual_path_for_index(data_dir: &Path, fs_path: &Path) -> Option<String> {
    let rel = strip_data_dir_prefix(data_dir, fs_path)?;
    let file_name = fs_path.file_name()?.to_str()?;
    if (!file_name.ends_with(".md") && !file_name.ends_with(".mdx")) || file_name == "CLAUDE.md" {
        return None;
    }
    let components: Vec<&str> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    if components.is_empty() {
        return None;
    }
    // Reject hidden directories / ignored dirs anywhere in the path.
    for (idx, seg) in components.iter().enumerate() {
        let is_last = idx + 1 == components.len();
        if !is_last && is_hidden_entry(seg) {
            return None;
        }
        if is_last && seg.starts_with('.') {
            return None;
        }
    }
    to_virtual_page_path(data_dir, fs_path)
}

/// Top-level room slug a filesystem path lives in (first path segment under `data_dir`).
pub fn room_of(data_dir: &Path, fs_path: &Path) -> Option<String> {
    let rel = strip_data_dir_prefix(data_dir, fs_path)?;
    let first = rel.components().next()?;
    match first {
        Component::Normal(seg) => {
            let s = seg.to_str()?;
            if s.is_empty() || s.starts_with('.') {
                None
            } else {
                Some(s.to_string())
            }
        }
        _ => None,
    }
}

/// Fail-closed room boundary check (PRD §10.1):
/// - `include_other_rooms == true`: explicit cross-room search allowed.
/// - `cabinet` absent or `"."`: fail closed (`false`).
/// - Otherwise `path == cabinet || path.starts_with(format!("{cabinet}/"))`.
pub fn in_room(path: Option<&str>, cabinet: Option<&str>, include_other_rooms: bool) -> bool {
    if include_other_rooms {
        return true;
    }
    let room_prefix = match cabinet {
        Some(c) if !c.is_empty() && c != "." => c,
        _ => return false,
    };
    let Some(p) = path else {
        return false;
    };
    p == room_prefix
        || (p.starts_with(room_prefix) && p.as_bytes().get(room_prefix.len()) == Some(&b'/'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn blocks_path_traversal_and_null_bytes() {
        let tmp = TempDir::new().unwrap();
        assert!(resolve_content_path(tmp.path(), "../etc/passwd").is_err());
        assert!(resolve_content_path(tmp.path(), "room/../../secret").is_err());
        assert!(resolve_content_path(tmp.path(), "room/foo\0bar.md").is_err());

        let ok = resolve_content_path(tmp.path(), "/room/notes/hello.md").unwrap();
        assert!(ok.ends_with("room/notes/hello.md"));
    }

    #[test]
    fn fail_closed_room_scoping() {
        assert!(!in_room(Some("work/doc"), None, false));
        assert!(!in_room(Some("work/doc"), Some("."), false));
        assert!(in_room(Some("work/doc"), Some("work"), false));
        assert!(in_room(Some("work"), Some("work"), false));
        assert!(!in_room(Some("workshop/doc"), Some("work"), false));
        assert!(!in_room(Some("personal/doc"), Some("work"), false));
        assert!(in_room(Some("personal/doc"), None, true));
    }

    #[test]
    fn virtual_page_path_conversion() {
        let root = Path::new("/data");
        assert_eq!(
            virtual_path_for_index(root, Path::new("/data/work/notes/spec.md")),
            Some("work/notes/spec".into())
        );
        assert_eq!(
            virtual_path_for_index(root, Path::new("/data/work/index.md")),
            Some("work".into())
        );
        assert_eq!(
            virtual_path_for_index(root, Path::new("/data/work/CLAUDE.md")),
            None
        );
        assert_eq!(
            virtual_path_for_index(root, Path::new("/data/.agents/bot/persona.md")),
            None
        );
    }
}
