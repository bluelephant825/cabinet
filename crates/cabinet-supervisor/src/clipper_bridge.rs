use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use uuid::Uuid;

use crate::read_persisted_config;

pub const CLIPPER_HOST_NAME: &str = "ai.cabinet.clipper";
pub const CLIPPER_EXTENSION_ORIGIN: &str = "chrome-extension://bbddlgefpahcbpcaikiacdpghikifabf/";
pub const MAX_NATIVE_REQUEST_BYTES: usize = 8192;
const MAX_HEALTH_RESPONSE_BYTES: usize = 64 * 1024;

pub fn encode_native_message(message: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(message).unwrap_or_else(|_| b"{}".to_vec());
    let len = u32::try_from(body.len()).unwrap_or(0);
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(&body);
    out
}

pub fn read_native_message<R: Read>(input: &mut R) -> Result<Value, String> {
    let mut header = [0u8; 4];
    input
        .read_exact(&mut header)
        .map_err(|_| "Truncated native message.".to_string())?;
    let length = u32::from_le_bytes(header) as usize;
    if length == 0 || length > MAX_NATIVE_REQUEST_BYTES {
        return Err("Invalid native message length.".to_string());
    }
    let mut body = vec![0u8; length];
    input
        .read_exact(&mut body)
        .map_err(|_| "Truncated native message.".to_string())?;
    serde_json::from_slice(&body).map_err(|_| "Invalid native JSON.".to_string())
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn atomic_write(file: &Path, content: &[u8], mode: u32) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        file.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cabinet"),
        Uuid::new_v4()
    );
    let tmp_path = file.with_file_name(tmp_name);

    let write_result = (|| -> std::io::Result<()> {
        #[cfg(unix)]
        let mut f = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(mode)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut f = {
            let _ = mode;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?
        };
        f.write_all(content)?;
        f.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, file) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

pub fn register_clipper_native_host(
    user_data_dir: &Path,
    supervisor_path: &Path,
    launcher_path: &Path,
    home_dir: &Path,
) -> std::io::Result<Vec<PathBuf>> {
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        std::env::consts::OS
    };
    register_clipper_native_host_for_platform(
        user_data_dir,
        supervisor_path,
        launcher_path,
        home_dir,
        platform,
    )
}

pub fn register_clipper_native_host_for_platform(
    user_data_dir: &Path,
    supervisor_path: &Path,
    launcher_path: &Path,
    home_dir: &Path,
    platform: &str,
) -> std::io::Result<Vec<PathBuf>> {
    if !supervisor_path.is_absolute()
        || !launcher_path.is_absolute()
        || !user_data_dir.is_absolute()
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Native host executable paths must be absolute.",
        ));
    }
    if platform != "darwin" && platform != "linux" {
        return Ok(Vec::new());
    }

    let host_dir = user_data_dir.join("ClipperBridge");
    let executable = host_dir.join(CLIPPER_HOST_NAME);
    let args = [
        supervisor_path.to_string_lossy().into_owned(),
        "--clipper-native-host".to_string(),
        "--user-data-dir".to_string(),
        user_data_dir.to_string_lossy().into_owned(),
        "--launcher".to_string(),
        launcher_path.to_string_lossy().into_owned(),
    ];
    let command = args
        .iter()
        .map(|arg| shell_single_quote(arg))
        .collect::<Vec<_>>()
        .join(" ");
    let script = format!("#!/bin/sh\nexec {command} \"$@\"\n");
    atomic_write(&executable, script.as_bytes(), 0o700)?;

    let mut directories: Vec<PathBuf> = if platform == "darwin" {
        [
            "Google/Chrome",
            "Google/Chrome Beta",
            "Google/Chrome Canary",
            "Chromium",
        ]
        .iter()
        .map(|name| {
            home_dir
                .join("Library")
                .join("Application Support")
                .join(name)
                .join("NativeMessagingHosts")
        })
        .collect()
    } else {
        [
            "google-chrome",
            "google-chrome-beta",
            "google-chrome-unstable",
            "chromium",
        ]
        .iter()
        .map(|name| {
            home_dir
                .join(".config")
                .join(name)
                .join("NativeMessagingHosts")
        })
        .collect()
    };
    directories.push(
        user_data_dir
            .join("Browser")
            .join("Profile")
            .join("NativeMessagingHosts"),
    );

    let manifest = serde_json::to_string_pretty(&json!({
        "name": CLIPPER_HOST_NAME,
        "description": "Discover the active local Cabinet API",
        "path": executable.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": [CLIPPER_EXTENSION_ORIGIN],
    }))
    .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    let manifest_bytes = format!("{manifest}\n");

    let mut written = Vec::with_capacity(directories.len());
    for dir in directories {
        let file = dir.join(format!("{CLIPPER_HOST_NAME}.json"));
        atomic_write(&file, manifest_bytes.as_bytes(), 0o600)?;
        written.push(file);
    }
    Ok(written)
}

pub fn is_valid_cabinet_health(health: &Value) -> bool {
    health.get("status").and_then(Value::as_str) == Some("ok")
        && health.get("dataDir").and_then(Value::as_str).is_some()
        && health.get("installKind").and_then(Value::as_str).is_some()
        && health.get("stale").and_then(Value::as_bool) != Some(true)
}

fn decode_chunked_body(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < raw.len() {
        let line_end = raw[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .map(|p| pos + p)?;
        let size_str = std::str::from_utf8(&raw[pos..line_end]).ok()?;
        let hex = size_str.split(';').next()?.trim();
        let chunk_size = usize::from_str_radix(hex, 16).ok()?;
        pos = line_end + 2;
        if chunk_size == 0 {
            return Some(out);
        }
        if pos + chunk_size + 2 > raw.len() {
            return None;
        }
        out.extend_from_slice(&raw[pos..pos + chunk_size]);
        pos += chunk_size + 2;
    }
    Some(out)
}

pub fn fetch_loopback_health_json(port: u16, timeout: Duration) -> Option<Value> {
    let mut stream = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), timeout).ok()?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).ok()?;

    let mut raw = Vec::new();
    let mut limited = stream.take(MAX_HEALTH_RESPONSE_BYTES as u64);
    let _ = limited.read_to_end(&mut raw);
    if raw.is_empty() {
        return None;
    }

    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let header_str = std::str::from_utf8(&raw[..split]).ok()?;
    let status_line = header_str.lines().next()?;
    let status_code: u16 = status_line.split_whitespace().nth(1)?.parse().ok()?;
    if !(200..300).contains(&status_code) {
        return None;
    }

    let is_chunked = header_str.lines().skip(1).any(|line| {
        if let Some((name, val)) = line.split_once(':') {
            name.trim().eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
        } else {
            false
        }
    });

    let body_slice = &raw[split + 4..];
    let decoded;
    let body = if is_chunked {
        decoded = decode_chunked_body(body_slice)?;
        decoded.as_slice()
    } else {
        body_slice
    };
    serde_json::from_slice(body).ok()
}

fn spawn_detached_launcher(launcher_path: &Path, user_data_dir: &Path) {
    let mut cmd = Command::new(launcher_path);
    cmd.env("CABINET_USER_DATA", user_data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let _ = cmd.spawn();
}

pub fn discover_cabinet_with<F, L>(
    user_data_dir: &Path,
    deadline_duration: Duration,
    poll_interval: Duration,
    mut fetch_health: F,
    mut launch: Option<L>,
) -> Value
where
    F: FnMut(u16, Duration) -> Option<Value>,
    L: FnMut(),
{
    let deadline = Instant::now() + deadline_duration;
    let mut launched = false;
    loop {
        let config_path = user_data_dir.join("cabinet-config.json");
        let cfg = read_persisted_config(&config_path);
        if let Some(port_u64) = cfg.get("appPort").and_then(Value::as_u64) {
            if (1..65536).contains(&port_u64) {
                let port = port_u64 as u16;
                let remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_millis(1));
                let req_timeout = remaining.min(Duration::from_millis(1000));
                if let Some(health) = fetch_health(port, req_timeout) {
                    if is_valid_cabinet_health(&health) {
                        return json!({
                            "success": true,
                            "version": 1,
                            "apiUrl": format!("http://127.0.0.1:{port}"),
                        });
                    }
                }
            }
        }

        if !launched {
            launched = true;
            if let Some(ref mut do_launch) = launch {
                do_launch();
            } else {
                break;
            }
        }

        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let sleep_for = poll_interval.min(deadline.saturating_duration_since(now));
        std::thread::sleep(sleep_for);
    }

    json!({
        "success": false,
        "error": "Cabinet did not become available. Start Cabinet and try again.",
    })
}

pub fn handle_native_request_with<F, L>(
    message: &Value,
    user_data_dir: &Path,
    deadline_duration: Duration,
    poll_interval: Duration,
    fetch_health: F,
    launch: Option<L>,
) -> Value
where
    F: FnMut(u16, Duration) -> Option<Value>,
    L: FnMut(),
{
    let action = message.get("action").and_then(Value::as_str);
    let version = message.get("version").and_then(Value::as_u64);
    if action != Some("discover") || version != Some(1) {
        return json!({
            "success": false,
            "error": "Unsupported native bridge request.",
        });
    }
    discover_cabinet_with(
        user_data_dir,
        deadline_duration,
        poll_interval,
        fetch_health,
        launch,
    )
}

fn flag_value(args: &[String], flag: &str) -> Option<String> {
    let idx = args.iter().position(|a| a == flag)?;
    args.get(idx + 1).cloned()
}

pub fn run_clipper_native_host_cli(args: &[String]) -> i32 {
    let user_data_dir = flag_value(args, "--user-data-dir").map(PathBuf::from);
    let launcher_path = flag_value(args, "--launcher").map(PathBuf::from);
    let origin_allowed = args.iter().any(|a| a == CLIPPER_EXTENSION_ORIGIN);

    let response = match user_data_dir {
        Some(ref dir) if origin_allowed && dir.is_absolute() => {
            let mut stdin = std::io::stdin().lock();
            match read_native_message(&mut stdin) {
                Ok(message) => {
                    let launch_fn = launcher_path
                        .filter(|p| p.is_absolute())
                        .map(|lp| {
                            let ud = dir.clone();
                            move || spawn_detached_launcher(&lp, &ud)
                        });
                    handle_native_request_with(
                        &message,
                        dir,
                        Duration::from_secs(30),
                        Duration::from_millis(250),
                        fetch_loopback_health_json,
                        launch_fn,
                    )
                }
                Err(_) => json!({
                    "success": false,
                    "error": "Invalid native bridge request.",
                }),
            }
        }
        _ => json!({
            "success": false,
            "error": "Invalid native bridge request.",
        }),
    };

    let framed = encode_native_message(&response);
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(&framed);
    let _ = stdout.flush();
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::net::TcpListener;
    use std::thread;
    use tempfile::TempDir;

    #[test]
    fn registers_allowlisted_manifests_for_chrome_and_cabinet_chromium() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        let user_data_dir = home.join("Cabinet");

        let manifests = register_clipper_native_host_for_platform(
            &user_data_dir,
            Path::new("/Applications/Cabinet.app/Contents/MacOS/CabinetSupervisor"),
            Path::new("/Applications/Cabinet.app/Contents/MacOS/Cabinet"),
            home,
            "darwin",
        )
        .unwrap();

        assert!(manifests.contains(
            &home.join("Library/Application Support/Google/Chrome/NativeMessagingHosts/ai.cabinet.clipper.json")
        ));
        assert!(manifests.contains(
            &user_data_dir.join("Browser/Profile/NativeMessagingHosts/ai.cabinet.clipper.json")
        ));

        for file in &manifests {
            let parsed: Value = serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap();
            assert_eq!(parsed["name"], CLIPPER_HOST_NAME);
            assert_eq!(parsed["type"], "stdio");
            assert_eq!(parsed["allowed_origins"], json!([CLIPPER_EXTENSION_ORIGIN]));
            let script_path = PathBuf::from(parsed["path"].as_str().unwrap());
            let script = fs::read_to_string(&script_path).unwrap();
            assert!(script.contains("--clipper-native-host"));
            assert!(script.contains("/Applications/Cabinet.app/Contents/MacOS/CabinetSupervisor"));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&script_path).unwrap().permissions().mode();
                assert_ne!(mode & 0o100, 0);
            }
        }
    }

    #[test]
    fn native_framing_roundtrip_and_bounds() {
        let msg = json!({ "action": "discover", "version": 1, "label": "café" });
        let framed = encode_native_message(&msg);
        let parsed = read_native_message(&mut Cursor::new(framed)).unwrap();
        assert_eq!(parsed, msg);

        // Oversized frame rejected
        let oversized_len = (MAX_NATIVE_REQUEST_BYTES as u32 + 1).to_le_bytes();
        assert!(read_native_message(&mut Cursor::new(oversized_len)).is_err());

        // Truncated frame rejected
        assert!(read_native_message(&mut Cursor::new(vec![10, 0, 0, 0, b'{'])).is_err());
    }

    #[test]
    fn discovers_changed_port_and_supports_cold_start() {
        let tmp = TempDir::new().unwrap();
        let cfg_path = tmp.path().join("cabinet-config.json");

        fs::write(&cfg_path, r#"{"appPort":54321}"#).unwrap();
        let mut seen_ports = Vec::new();
        let res1 = discover_cabinet_with(
            tmp.path(),
            Duration::from_secs(2),
            Duration::from_millis(1),
            |port, _| {
                seen_ports.push(port);
                Some(json!({ "status": "ok", "dataDir": "/fixture", "installKind": "chromium-macos" }))
            },
            None::<fn()>,
        );
        assert_eq!(res1["success"], true);
        assert_eq!(res1["apiUrl"], "http://127.0.0.1:54321");

        // Cold start: config absent initially, launch callback creates it
        let tmp2 = TempDir::new().unwrap();
        let cfg2 = tmp2.path().join("cabinet-config.json");
        let mut launches = 0usize;
        let res2 = discover_cabinet_with(
            tmp2.path(),
            Duration::from_secs(2),
            Duration::from_millis(1),
            |_port, _| Some(json!({ "status": "ok", "dataDir": "/fixture", "installKind": "chromium-macos" })),
            Some(|| {
                launches += 1;
                fs::write(&cfg2, r#"{"appPort":54323}"#).unwrap();
            }),
        );
        assert_eq!(launches, 1);
        assert_eq!(res2["success"], true);
        assert_eq!(res2["apiUrl"], "http://127.0.0.1:54323");
    }

    #[test]
    fn rejects_stale_health_and_unknown_actions() {
        let tmp = TempDir::new().unwrap();
        fs::write(tmp.path().join("cabinet-config.json"), r#"{"appPort":54321}"#).unwrap();

        let stale = discover_cabinet_with(
            tmp.path(),
            Duration::from_millis(10),
            Duration::from_millis(1),
            |_, _| {
                Some(json!({
                    "status": "ok",
                    "dataDir": "/fixture",
                    "installKind": "chromium-macos",
                    "stale": true,
                }))
            },
            None::<fn()>,
        );
        assert_eq!(stale["success"], false);
        assert!(stale.get("apiUrl").is_none());

        let unknown = handle_native_request_with(
            &json!({ "action": "readFile", "path": "/etc/passwd" }),
            tmp.path(),
            Duration::from_millis(10),
            Duration::from_millis(1),
            |_, _| panic!("must not fetch health for unknown action"),
            Some(|| panic!("must not launch for unknown action")),
        );
        assert_eq!(
            unknown,
            json!({ "success": false, "error": "Unsupported native bridge request." })
        );
    }

    #[test]
    fn live_loopback_http_health_fetch_parses_json() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 512];
            let _ = sock.read(&mut req_buf);
            let body = r#"{"status":"ok","dataDir":"/tmp/cabinet","installKind":"chromium-macos"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes());
        });

        let health = fetch_loopback_health_json(port, Duration::from_secs(2)).unwrap();
        assert!(is_valid_cabinet_health(&health));
        handle.join().unwrap();
    }
}
