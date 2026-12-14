pub mod clipper_bridge;

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

pub const BUNDLE_ID: &str = "com.runcabinet.cabinet";
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupervisorPaths {
    pub exec_dir: PathBuf,
    pub resources_dir: PathBuf,
    pub app_root: PathBuf,
    pub spa_dir: Option<PathBuf>,
    pub user_data_dir: PathBuf,
    pub managed_data_dir: PathBuf,
    pub chromium_binary: PathBuf,
    pub cabinetd_binary: Option<PathBuf>,
    pub node_free_mode: bool,
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn default_user_data_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("CABINET_USER_DATA") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(target_os = "macos")]
    {
        home_dir()
            .join("Library")
            .join("Application Support")
            .join("Cabinet")
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(home_dir)
            .join("Cabinet")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        home_dir().join(".config").join("Cabinet")
    }
}

pub fn default_user_visible_data_dir() -> PathBuf {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        home_dir().join("Documents").join("Cabinet")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        home_dir().join("Cabinet")
    }
}

pub fn read_persisted_config(config_path: &Path) -> Map<String, Value> {
    fs::read_to_string(config_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

pub fn write_persisted_config(config_path: &Path, patch: Map<String, Value>) {
    if let Some(parent) = config_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut existing = read_persisted_config(config_path);
    for (k, v) in patch {
        existing.insert(k, v);
    }
    if let Ok(serialized) = serde_json::to_string_pretty(&Value::Object(existing)) {
        let _ = fs::write(config_path, format!("{serialized}\n"));
    }
}

pub fn resolve_data_parent(dir: &Path) -> PathBuf {
    let resolved = if dir.is_absolute() {
        dir.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(dir)
    };

    if let Ok(manifest) = fs::read_to_string(resolved.join(".cabinet")) {
        if manifest.lines().any(|l| {
            l.trim()
                .strip_prefix("kind:")
                .is_some_and(|v| v.trim() == "home")
        }) {
            return resolved;
        }
    }

    if let Some(parent) = resolved.parent() {
        let home_json = parent.join(".home").join("home.json");
        if let Ok(raw) = fs::read_to_string(home_json) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let active = val
                    .get("activeCabinet")
                    .or_else(|| val.get("activeVault"))
                    .and_then(Value::as_str);
                if let (Some(active), Some(base)) =
                    (active, resolved.file_name().and_then(|n| n.to_str()))
                {
                    if active == base {
                        return parent.to_path_buf();
                    }
                }
            }
        }
    }

    resolved
}

pub fn resolve_managed_data_dir(user_data_dir: &Path) -> PathBuf {
    if let Ok(env_dir) = std::env::var("CABINET_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return resolve_data_parent(Path::new(trimmed));
        }
    }

    let config_path = user_data_dir.join("cabinet-config.json");
    let cfg = read_persisted_config(&config_path);
    if let Some(persisted) = cfg
        .get("dataDir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return resolve_data_parent(Path::new(persisted));
    }

    let legacy = user_data_dir.join("cabinet-data");
    if dir_has_content(&legacy) {
        let mut patch = Map::new();
        patch.insert(
            "dataDir".into(),
            Value::String(legacy.to_string_lossy().to_string()),
        );
        write_persisted_config(&config_path, patch);
        return resolve_data_parent(&legacy);
    }

    let fresh = default_user_visible_data_dir();
    let mut patch = Map::new();
    patch.insert(
        "dataDir".into(),
        Value::String(fresh.to_string_lossy().to_string()),
    );
    write_persisted_config(&config_path, patch);
    resolve_data_parent(&fresh)
}

fn dir_has_content(dir: &Path) -> bool {
    fs::read_dir(dir)
        .ok()
        .and_then(|mut it| it.next())
        .is_some()
}

pub fn resolve_supervisor_paths() -> SupervisorPaths {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("CabinetSupervisor"));
    let exec_dir = exe
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let bundle_contents = exec_dir.parent().unwrap_or(&exec_dir);
    let resources_dir = std::env::var("CABINET_RESOURCES_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| bundle_contents.join("Resources"));
    let app_root = resources_dir.join("app");
    let user_data_dir = default_user_data_dir();
    let managed_data_dir = resolve_managed_data_dir(&user_data_dir);
    let chromium_binary = std::env::var("CABINET_CHROMIUM_PATH")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| exec_dir.join("Chromium"));

    let bin_name = if cfg!(windows) {
        "cabinetd.exe"
    } else {
        "cabinetd"
    };
    let cabinetd_binary = [
        exec_dir.join(bin_name),
        app_root.join("bin").join(bin_name),
    ]
    .into_iter()
    .find(|p| p.is_file());

    let spa_dir = [
        std::env::var("CABINET_STATIC_DIR")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from),
        Some(resources_dir.join("spa")),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.join("index.html").is_file());

    let force_node_free = std::env::var("CABINET_NODE_FREE").as_deref() == Ok("1");
    let has_node_server = app_root.join("server.js").is_file();
    let node_free_mode =
        cabinetd_binary.is_some() && spa_dir.is_some() && (force_node_free || !has_node_server);

    SupervisorPaths {
        exec_dir,
        resources_dir,
        app_root,
        spa_dir,
        user_data_dir,
        managed_data_dir,
        chromium_binary,
        cabinetd_binary,
        node_free_mode,
    }
}

pub fn append_rotating_log(log_file: &Path, line: &str) {
    if let Some(parent) = log_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(log_file) {
        if meta.len() > MAX_LOG_BYTES {
            let prev = log_file.with_extension("1.log");
            let _ = fs::remove_file(&prev);
            let _ = fs::rename(log_file, prev);
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_file) {
        let ts = chrono::Utc::now().to_rfc3339();
        let _ = writeln!(f, "{ts} {line}");
    }
}

pub fn ensure_daemon_token(managed_data_dir: &Path) -> String {
    let runtime_dir = managed_data_dir.join(".cabinet-state");
    let token_path = runtime_dir.join("daemon-token");
    if let Ok(existing) = fs::read_to_string(&token_path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let _ = fs::create_dir_all(&runtime_dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        if let Ok(mut f) = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&token_path)
        {
            let _ = writeln!(f, "{token}");
            return token;
        }
    }
    #[cfg(not(unix))]
    {
        if let Ok(mut f) = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&token_path)
        {
            let _ = writeln!(f, "{token}");
            return token;
        }
    }
    fs::read_to_string(&token_path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(token)
}

pub fn get_free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

pub fn is_port_available(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

pub fn get_stable_app_port(user_data_dir: &Path) -> std::io::Result<u16> {
    let config_path = user_data_dir.join("cabinet-config.json");
    let cfg = read_persisted_config(&config_path);
    if let Some(p) = cfg.get("appPort").and_then(Value::as_u64) {
        if (1..65536).contains(&p) && is_port_available(p as u16) {
            return Ok(p as u16);
        }
    }
    let port = get_free_port()?;
    let mut patch = Map::new();
    patch.insert("appPort".into(), Value::from(port));
    write_persisted_config(&config_path, patch);
    Ok(port)
}

/// Byte-wise copy avoiding macOS `copyfile(3)` xattr/provenance propagation.
pub fn copy_file_bytes(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = fs::read(src)?;
    fs::write(dst, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(src) {
            let _ = fs::set_permissions(dst, fs::Permissions::from_mode(meta.permissions().mode()));
        }
    }
    Ok(())
}

pub fn copy_dir_bytes(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let s = entry.path();
        let d = dst.join(entry.file_name());
        let meta = fs::symlink_metadata(&s)?;
        if meta.file_type().is_symlink() {
            #[cfg(unix)]
            {
                let target = fs::read_link(&s)?;
                let _ = fs::remove_file(&d);
                std::os::unix::fs::symlink(target, &d)?;
            }
        } else if meta.is_dir() {
            copy_dir_bytes(&s, &d)?;
        } else if meta.is_file() {
            copy_file_bytes(&s, &d)?;
        }
    }
    Ok(())
}

pub fn seed_default_content(app_root: &Path, managed_data_dir: &Path) {
    let seed_dir = app_root.join(".seed");
    if !seed_dir.is_dir() {
        return;
    }
    let _ = copy_missing_recursive(&seed_dir, managed_data_dir);
}

fn copy_missing_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_missing_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else if !dst.exists() {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(src, dst)?;
    }
    Ok(())
}

pub fn strip_quarantine(target: &Path) {
    #[cfg(target_os = "macos")]
    {
        if target.exists() {
            let _ = Command::new("xattr")
                .args(["-d", "com.apple.quarantine"])
                .arg(target)
                .status();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = target;
    }
}

pub fn parse_cabinet_deep_link(line: &str) -> Option<String> {
    if line.len() > 8 * 1024 * 1024 {
        return None;
    }
    let parsed: Value = serde_json::from_str(line).ok()?;
    let uri = parsed.get("uri")?.as_str()?;
    let rest = uri.strip_prefix("cabinet://")?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.eq_ignore_ascii_case("new") {
        Some(uri.to_string())
    } else {
        None
    }
}

/// Minimal loopback HTTP/1.1 request helper (avoids pulling in reqwest/hyper for the tiny supervisor).
pub fn http_loopback_ok(
    port: u16,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    timeout: Duration,
) -> bool {
    let Ok(mut stream) =
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), timeout)
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    if let Some(tok) = bearer {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    if method == "POST" {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");

    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 2") || head.starts_with("HTTP/1.0 2")
}

pub fn wait_for_health(port: u16, path: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if http_loopback_ok(port, "GET", path, None, Duration::from_millis(1200)) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn resolves_data_parent_and_persists_stable_port() {
        let tmp = TempDir::new().unwrap();
        let home_dir = tmp.path().join("home-root");
        let active_dir = home_dir.join("main-cabinet");
        fs::create_dir_all(home_dir.join(".home")).unwrap();
        fs::create_dir_all(&active_dir).unwrap();
        fs::write(
            home_dir.join(".home/home.json"),
            r#"{"activeCabinet":"main-cabinet"}"#,
        )
        .unwrap();

        assert_eq!(resolve_data_parent(&active_dir), home_dir);

        let user_data = tmp.path().join("user-data");
        let p1 = get_stable_app_port(&user_data).unwrap();
        let p2 = get_stable_app_port(&user_data).unwrap();
        assert_eq!(p1, p2);
    }

    #[test]
    fn byte_copy_and_deep_link_validation() {
        let tmp = TempDir::new().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::write(src.join("nested/file.txt"), b"hello bytes").unwrap();

        copy_dir_bytes(&src, &dst).unwrap();
        assert_eq!(fs::read(dst.join("nested/file.txt")).unwrap(), b"hello bytes");

        assert_eq!(
            parse_cabinet_deep_link(r#"{"uri":"cabinet://new?title=Test"}"#).as_deref(),
            Some("cabinet://new?title=Test")
        );
        assert_eq!(
            parse_cabinet_deep_link(r#"{"uri":"javascript:alert(1)"}"#),
            None
        );
        assert_eq!(
            parse_cabinet_deep_link(r#"{"uri":"cabinet://other"}"#),
            None
        );
    }

    #[test]
    fn creates_and_reuses_daemon_token() {
        let tmp = TempDir::new().unwrap();
        let t1 = ensure_daemon_token(tmp.path());
        let t2 = ensure_daemon_token(tmp.path());
        assert_eq!(t1.len(), 64);
        assert_eq!(t1, t2);
    }
}
