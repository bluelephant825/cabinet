use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use subtle::ConstantTimeEq;

use crate::error::{CoreError, CoreResult};

#[derive(Debug, Clone)]
pub struct CoreConfig {
    /// Active cabinet content directory (`CABINET_DATA_DIR`, defaults to `./data`).
    pub data_dir: PathBuf,
    /// Shared parent directory holding `.cabinet-state/` (`CABINET_DATA_PARENT_DIR` or `data_dir`).
    pub data_parent_dir: PathBuf,
    /// Path to persistent SQLite FTS5 search index DB.
    pub search_db_path: PathBuf,
    /// Optional daemon bearer token (from `CABINET_DAEMON_TOKEN` or `.cabinet-state/daemon-token`).
    pub bearer_token: Option<String>,
    /// Bind host (defaults to `127.0.0.1`).
    pub host: String,
    /// Bind port (`CABINET_CORE_PORT`, defaults to `3002`).
    pub port: u16,
    /// Whether to start the native OS file watcher.
    pub watch: bool,
    /// Optional built static SPA directory (`CABINET_STATIC_DIR`) served as fallback.
    pub static_dir: Option<PathBuf>,
}

impl CoreConfig {
    pub fn from_env() -> CoreResult<Self> {
        let raw_data_dir = env::var("CABINET_DATA_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("data"));

        let raw_data_dir = if raw_data_dir.is_absolute() {
            raw_data_dir
        } else {
            env::current_dir()?.join(raw_data_dir)
        };

        let explicit_parent = env::var("CABINET_DATA_PARENT_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        let (data_dir, data_parent_dir) =
            resolve_active_data_dirs(&raw_data_dir, explicit_parent.as_deref());

        let state_dir = data_parent_dir.join(".cabinet-state");
        let search_db_path = env::var("CABINET_CORE_SEARCH_DB")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| state_dir.join("search-index.db"));

        let bearer_token = resolve_bearer_token(&state_dir);

        let host = env::var("CABINET_CORE_HOST")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "127.0.0.1".to_string());

        let port = env::var("CABINET_CORE_PORT")
            .ok()
            .and_then(|s| s.trim().parse::<u16>().ok())
            .unwrap_or(3002);

        let watch = env::var("CABINET_CORE_DISABLE_WATCHER")
            .map(|v| v.trim() != "1")
            .unwrap_or(true);

        let static_dir = env::var("CABINET_STATIC_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);

        Ok(Self {
            data_dir,
            data_parent_dir,
            search_db_path,
            bearer_token,
            host,
            port,
            watch,
            static_dir,
        })
    }

    pub fn verify_bearer_token(&self, header_value: Option<&str>) -> CoreResult<()> {
        let Some(expected) = self.bearer_token.as_deref() else {
            return Ok(());
        };
        let Some(raw) = header_value else {
            return Err(CoreError::Unauthorized);
        };
        let candidate = extract_bearer(raw).ok_or(CoreError::Unauthorized)?;
        if constant_time_eq(candidate.as_bytes(), expected.as_bytes()) {
            Ok(())
        } else {
            Err(CoreError::Unauthorized)
        }
    }
}

/// Mirrors `src/lib/runtime/runtime-config.ts` (`getManagedDataParentDir` + `getManagedDataDir`):
/// - When the launcher passes the shared data parent folder (containing `.home/home.json` with
///   `activeCabinet`, e.g. `"My Study"`), descend into `<data_parent>/<activeCabinet>` as the
///   active content root (`data_dir`) while keeping `data_parent_dir` at the shared parent.
/// - When a caller passes the active cabinet folder directly, detect the parent via
///   `<parent>/.home/home.json`.
/// - When there is no `.home/home.json` (e.g., isolated test fixtures or single-cabinet dirs),
///   keep both equal to `raw_data_dir`.
pub fn resolve_active_data_dirs(
    raw_data_dir: &Path,
    explicit_parent: Option<&Path>,
) -> (PathBuf, PathBuf) {
    let data_parent_dir = match explicit_parent {
        Some(p) => p.to_path_buf(),
        None => resolve_data_parent(raw_data_dir),
    };

    if raw_data_dir == data_parent_dir {
        // Legacy single-cabinet root: `.cabinet` exists without `kind: home` and there is no
        // `.home/home.json` activeCabinet pointing at a child directory.
        let home_json = data_parent_dir.join(".home").join("home.json");
        if let Ok(raw) = fs::read_to_string(&home_json) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                let active = val
                    .get("activeCabinet")
                    .or_else(|| val.get("activeVault"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| {
                        !s.is_empty()
                            && *s != "."
                            && *s != ".."
                            && !s.contains('/')
                            && !s.contains('\\')
                    });
                if let Some(name) = active {
                    let candidate = data_parent_dir.join(name);
                    if candidate.is_dir() {
                        return (candidate, data_parent_dir);
                    }
                }
            }
        }
    }

    (raw_data_dir.to_path_buf(), data_parent_dir)
}

fn resolve_data_parent(data_dir: &Path) -> PathBuf {
    // Mirror launcher/path-utils: if parent/.home/home.json lists data_dir as activeCabinet,
    // parent is the shared data parent; otherwise use data_dir itself.
    if let Some(parent) = data_dir.parent() {
        let home_json = parent.join(".home").join("home.json");
        if let Ok(raw) = fs::read_to_string(home_json) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                let active = val
                    .get("activeCabinet")
                    .or_else(|| val.get("activeVault"))
                    .and_then(|v| v.as_str());
                if let (Some(active), Some(name)) =
                    (active, data_dir.file_name().and_then(|n| n.to_str()))
                {
                    if active == name {
                        return parent.to_path_buf();
                    }
                }
            }
        }
    }
    data_dir.to_path_buf()
}

fn resolve_bearer_token(state_dir: &Path) -> Option<String> {
    if let Ok(env_token) = env::var("CABINET_DAEMON_TOKEN") {
        let trimmed = env_token.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let token_path = state_dir.join("daemon-token");
    if let Ok(raw) = fs::read_to_string(token_path) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub fn extract_bearer(header: &str) -> Option<&str> {
    let mut parts = header.trim().splitn(2, char::is_whitespace);
    let scheme = parts.next()?;
    let token = parts.next()?.trim();
    if scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() {
        Some(token)
    } else {
        None
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_extraction_and_constant_time_check() {
        assert_eq!(extract_bearer("Bearer abc123"), Some("abc123"));
        assert_eq!(extract_bearer("bearer   xyz  "), Some("xyz"));
        assert_eq!(extract_bearer("Basic foo"), None);
        assert_eq!(extract_bearer("Bearer "), None);

        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secrex"));
        assert!(!constant_time_eq(b"secret", b"short"));
    }

    #[test]
    fn resolves_active_cabinet_from_shared_data_parent() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path();
        fs::create_dir_all(root.join(".home")).unwrap();
        fs::create_dir_all(root.join("My Study")).unwrap();
        fs::write(
            root.join(".home").join("home.json"),
            r#"{"activeCabinet":"My Study"}"#,
        )
        .unwrap();

        // Launcher passes shared parent as both CABINET_DATA_DIR and CABINET_DATA_PARENT_DIR
        let (data_dir, parent_dir) = resolve_active_data_dirs(root, Some(root));
        assert_eq!(data_dir, root.join("My Study"));
        assert_eq!(parent_dir, root);

        // Direct child path resolves parent automatically
        let child = root.join("My Study");
        let (data_dir2, parent_dir2) = resolve_active_data_dirs(&child, None);
        assert_eq!(data_dir2, child);
        assert_eq!(parent_dir2, root);

        // Plain directory with no home.json stays unchanged
        let plain = tempfile::tempdir().expect("plain");
        let (d3, p3) = resolve_active_data_dirs(plain.path(), None);
        assert_eq!(d3, plain.path());
        assert_eq!(p3, plain.path());
    }
}
