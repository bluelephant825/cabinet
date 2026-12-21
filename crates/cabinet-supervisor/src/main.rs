use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use cabinet_supervisor::clipper_bridge::{
    register_clipper_native_host, run_clipper_native_host_cli,
};
use cabinet_supervisor::{
    BUNDLE_ID, SupervisorPaths, append_rotating_log, copy_dir_bytes, copy_file_bytes,
    ensure_daemon_token, get_free_port, get_stable_app_port, home_dir, http_loopback_ok,
    parse_cabinet_deep_link, resolve_supervisor_paths, seed_default_content, strip_quarantine,
    wait_for_health,
};

struct DeepLinkQueue {
    browser_confirmed: bool,
    app_origin: Option<String>,
    chromium_binary: PathBuf,
    user_data_dir: PathBuf,
    pending: VecDeque<String>,
}

impl DeepLinkQueue {
    fn drain_ready(&mut self) -> Option<(String, Vec<String>)> {
        if !self.browser_confirmed {
            return None;
        }
        let origin = self.app_origin.clone()?;
        let uris: Vec<String> = self.pending.drain(..).collect();
        if uris.is_empty() {
            return None;
        }
        Some((origin, uris))
    }

    fn flush(&mut self, log_file: &Path) {
        let Some((origin, uris)) = self.drain_ready() else {
            return;
        };
        for uri in uris {
            append_rotating_log(log_file, "supervisor: dispatching cabinet deep link");
            let profile = self.user_data_dir.join("Browser").join("Profile");
            let _ = Command::new(&self.chromium_binary)
                .arg(format!("--user-data-dir={}", profile.display()))
                .arg(format!("--cabinet-ui-url={origin}"))
                .arg(&uri)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

fn acquire_single_instance(user_data_dir: &Path) -> bool {
    let state_dir = user_data_dir.join(".cabinet-state");
    let pid_path = state_dir.join("launcher.pid");
    let my_pid = std::process::id();

    if let Ok(raw) = fs::read_to_string(&pid_path) {
        if let Ok(existing) = raw.trim().parse::<u32>() {
            if existing > 0 && existing != my_pid && pid_alive(existing) {
                #[cfg(target_os = "macos")]
                {
                    let _ = Command::new("open").args(["-b", BUNDLE_ID]).spawn();
                }
                return false;
            }
        }
    }

    let _ = fs::create_dir_all(&state_dir);
    let _ = fs::write(&pid_path, my_pid.to_string());
    true
}

fn extract_native_modules(paths: &SupervisorPaths) -> PathBuf {
    #[cfg(not(target_os = "macos"))]
    {
        return paths.app_root.join(".native");
    }
    #[cfg(target_os = "macos")]
    {
        let external_modules_dir = paths.user_data_dir.join("native-modules");
        let external_node_pty = external_modules_dir.join("node-pty");
        let bundled_node_pty = paths.app_root.join(".native").join("node-pty");
        if bundled_node_pty.is_dir() {
            let _ = fs::remove_dir_all(&external_node_pty);
            let _ = copy_dir_bytes(&bundled_node_pty, &external_node_pty);
            let prebuilds = external_node_pty.join("prebuilds").join("darwin-arm64");
            for name in ["spawn-helper", "pty.node"] {
                strip_quarantine(&prebuilds.join(name));
            }
        }
        external_modules_dir
    }
}

fn extract_ocr_helper(paths: &SupervisorPaths) -> Option<PathBuf> {
    let platform_dir = if cfg!(target_os = "windows") {
        "win32-x64"
    } else if cfg!(target_arch = "aarch64") {
        "darwin-arm64"
    } else {
        "darwin-x64"
    };
    let bundled_dir = [
        paths
            .resources_dir
            .join("documents")
            .join("ocr")
            .join(platform_dir),
        paths
            .app_root
            .join("documents")
            .join("ocr")
            .join(platform_dir),
    ]
    .into_iter()
    .find(|d| d.is_dir())?;
    #[cfg(target_os = "macos")]
    {
        let bundled_bin = bundled_dir.join("vision-ocr");
        if !bundled_bin.is_file() {
            return None;
        }
        let external_dir = paths
            .user_data_dir
            .join("documents-ocr")
            .join(platform_dir);
        let external_bin = external_dir.join("vision-ocr");
        let _ = copy_file_bytes(&bundled_bin, &external_bin);
        strip_quarantine(&external_bin);
        Some(external_dir)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Some(bundled_dir)
    }
}

fn kill_children(children: &mut Vec<Child>) {
    for child in children.iter_mut() {
        let _ = child.kill();
        let _ = child.wait();
    }
    children.clear();
}

fn register_clipper_bridge(paths: &SupervisorPaths, log_file: &Path) {
    let supervisor_exe = std::env::current_exe()
        .unwrap_or_else(|_| paths.exec_dir.join("CabinetSupervisor"));
    let candidate_launcher = paths.exec_dir.join("Cabinet");
    let launcher_path = if candidate_launcher.is_file() {
        candidate_launcher
    } else {
        supervisor_exe.clone()
    };
    let home = home_dir();
    match register_clipper_native_host(
        &paths.user_data_dir,
        &supervisor_exe,
        &launcher_path,
        &home,
    ) {
        Ok(files) => append_rotating_log(
            log_file,
            &format!(
                "supervisor: registered clipper native bridge ({} manifests)",
                files.len()
            ),
        ),
        Err(err) => append_rotating_log(
            log_file,
            &format!("supervisor: clipper native bridge registration failed: {err}"),
        ),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--clipper-native-host") {
        std::process::exit(run_clipper_native_host_cli(&args));
    }

    let paths = resolve_supervisor_paths();

    if args.iter().any(|a| a == "--dry-run-config") {
        println!(
            "{}",
            serde_json::to_string_pretty(&paths).expect("serialize paths")
        );
        return;
    }

    let log_file = paths
        .managed_data_dir
        .join(".cabinet-state")
        .join("logs")
        .join("launcher.log");

    if !acquire_single_instance(&paths.user_data_dir) {
        return;
    }

    let _ = fs::create_dir_all(&paths.managed_data_dir);
    seed_default_content(&paths.resources_dir, &paths.managed_data_dir);
    seed_default_content(&paths.app_root, &paths.managed_data_dir);

    let external_modules_dir = extract_native_modules(&paths);
    let ocr_helper_dir = extract_ocr_helper(&paths);

    let app_port = get_stable_app_port(&paths.user_data_dir).unwrap_or(3000);
    let app_origin = format!("http://127.0.0.1:{app_port}");
    let token = ensure_daemon_token(&paths.managed_data_dir);

    let deep_links = Arc::new(Mutex::new(DeepLinkQueue {
        browser_confirmed: false,
        app_origin: Some(app_origin.clone()),
        chromium_binary: paths.chromium_binary.clone(),
        user_data_dir: paths.user_data_dir.clone(),
        pending: VecDeque::new(),
    }));

    if std::env::var("CABINET_PROTOCOL_BRIDGE").as_deref() == Ok("1") {
        let dl = Arc::clone(&deep_links);
        let log_clone = log_file.clone();
        thread::spawn(move || {
            let stdin = std::io::stdin();
            for line in BufReader::new(stdin.lock()).lines().map_while(Result::ok) {
                if let Some(uri) = parse_cabinet_deep_link(&line) {
                    let mut guard = dl.lock().unwrap();
                    guard.pending.push_back(uri);
                    if guard.pending.len() > 16 {
                        guard.pending.pop_front();
                    }
                    guard.flush(&log_clone);
                }
            }
        });
    }

    // Node-free native Rust mode (Cabinet v0.8.0+):
    // `cabinetd` is the sole backend on `app_port`, serving the Vite React 19 SPA from
    // `Resources/spa`, hosting all OpenAPI `/v1/*` + `/api/*` + WebSocket PTY endpoints,
    // and launching `cabinet-chromium` via `POST /browser/launch`. Zero Node processes.
    if paths.node_free_mode {
        let Some(ref cabinetd) = paths.cabinetd_binary else {
            append_rotating_log(&log_file, "supervisor: node-free mode missing cabinetd binary");
            std::process::exit(1);
        };
        let Some(ref spa_dir) = paths.spa_dir else {
            append_rotating_log(&log_file, "supervisor: node-free mode missing spa directory");
            std::process::exit(1);
        };

        let core_log_path = paths
            .managed_data_dir
            .join(".cabinet-state")
            .join("logs")
            .join("cabinetd.log");
        if let Some(parent) = core_log_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let stdout_cfg = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&core_log_path)
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        let stderr_cfg = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&core_log_path)
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());

        let docs_dir = if paths.resources_dir.join("documents").is_dir() {
            paths.resources_dir.join("documents")
        } else {
            paths.app_root.join("documents")
        };

        append_rotating_log(
            &log_file,
            &format!("supervisor: starting Node-free cabinetd + SPA at {app_origin}"),
        );

        let mut cmd = Command::new(cabinetd);
        cmd.env("CABINET_DATA_DIR", &paths.managed_data_dir)
            .env("CABINET_DATA_PARENT_DIR", &paths.managed_data_dir)
            .env("CABINET_USER_DATA", &paths.user_data_dir)
            .env("CABINET_DAEMON_TOKEN", &token)
            .env("CABINET_CORE_HOST", "127.0.0.1")
            .env("CABINET_CORE_PORT", app_port.to_string())
            .env("CABINET_STATIC_DIR", spa_dir)
            .env("CABINET_APP_ORIGIN", &app_origin)
            .env("CABINET_CHROMIUM_PATH", &paths.chromium_binary)
            .env("CABINET_BROWSER_HOST_MODE", "1")
            .env("CABINET_EXIT_ON_BROWSER_QUIT", "1")
            .env("CABINET_DOC_RESOURCES_DIR", &docs_dir)
            .stdin(Stdio::null())
            .stdout(stdout_cfg)
            .stderr(stderr_cfg);
        if let Some(ref ocr_dir) = ocr_helper_dir {
            cmd.env("CABINET_OCR_HELPER_DIR", ocr_dir);
        }

        let mut core_child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                append_rotating_log(
                    &log_file,
                    &format!("supervisor: failed to spawn cabinetd: {err}"),
                );
                std::process::exit(1);
            }
        };

        if !wait_for_health(app_port, "/health", Duration::from_secs(15)) {
            append_rotating_log(&log_file, "supervisor: timed out waiting for cabinetd /health");
            let _ = core_child.kill();
            let _ = core_child.wait();
            std::process::exit(1);
        }

        register_clipper_bridge(&paths, &log_file);

        let deadline = Instant::now() + Duration::from_secs(30);
        let mut confirmed = false;
        while Instant::now() < deadline {
            if http_loopback_ok(
                app_port,
                "POST",
                "/browser/launch",
                Some(&token),
                Duration::from_secs(3),
            ) {
                confirmed = true;
                break;
            }
            thread::sleep(Duration::from_millis(500));
        }

        if confirmed {
            append_rotating_log(
                &log_file,
                &format!("supervisor: Node-free Cabinet up at {app_origin}"),
            );
            let mut guard = deep_links.lock().unwrap();
            guard.browser_confirmed = true;
            guard.flush(&log_file);
        } else {
            append_rotating_log(
                &log_file,
                "supervisor: browser launch via cabinetd did not confirm",
            );
            let _ = core_child.kill();
            let _ = core_child.wait();
            std::process::exit(1);
        }

        let _ = core_child.wait();
        append_rotating_log(
            &log_file,
            "supervisor: cabinetd exited — shutting down Node-free stack",
        );
        let _ = fs::remove_file(
            paths
                .user_data_dir
                .join(".cabinet-state")
                .join("launcher.pid"),
        );
        return;
    }

    let daemon_port = get_free_port().unwrap_or(3001);
    let core_port = get_free_port().unwrap_or(3002);
    let daemon_origin = format!("http://127.0.0.1:{daemon_port}");
    let daemon_ws_origin = format!("ws://127.0.0.1:{daemon_port}");
    let core_origin = format!("http://127.0.0.1:{core_port}");

    let mut children: Vec<Child> = Vec::new();
    let disable_rust_core = std::env::var("CABINET_DISABLE_RUST_CORE").as_deref() == Ok("1");
    let mut rust_core_ready = false;

    // 1. Start bundled Rust core (`cabinetd`) if staged in the bundle and not disabled.
    if !disable_rust_core {
        if let Some(ref cabinetd) = paths.cabinetd_binary {
            let core_log_path = paths
                .managed_data_dir
                .join(".cabinet-state")
                .join("logs")
                .join("cabinetd.log");
            if let Some(parent) = core_log_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let stdout_cfg = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&core_log_path)
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null());
            let stderr_cfg = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&core_log_path)
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null());

            append_rotating_log(
                &log_file,
                &format!("supervisor: starting cabinetd at {core_origin}"),
            );
            if let Ok(child) = Command::new(cabinetd)
                .env("CABINET_DATA_DIR", &paths.managed_data_dir)
                .env("CABINET_DATA_PARENT_DIR", &paths.managed_data_dir)
                .env("CABINET_DAEMON_TOKEN", &token)
                .env("CABINET_CORE_HOST", "127.0.0.1")
                .env("CABINET_CORE_PORT", core_port.to_string())
                .stdin(Stdio::null())
                .stdout(stdout_cfg)
                .stderr(stderr_cfg)
                .spawn()
            {
                children.push(child);
                if wait_for_health(core_port, "/health", Duration::from_secs(10)) {
                    rust_core_ready = true;
                    append_rotating_log(
                        &log_file,
                        &format!("supervisor: cabinetd healthy at {core_origin}"),
                    );
                } else {
                    append_rotating_log(
                        &log_file,
                        "supervisor: cabinetd failed health check; continuing with legacy routes",
                    );
                }
            }
        }
    }

    // 2. Start Next.js standalone app and legacy daemon (while Phase 2B/3 transition is active).
    let node_bin = paths.app_root.join("bin").join(if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    });
    let server_entry = paths.app_root.join("server.js");
    let daemon_entry = paths.app_root.join("server").join("cabinet-daemon.cjs");

    let mut shared_env: Vec<(String, String)> = vec![
        ("NODE_ENV".into(), "production".into()),
        ("PORT".into(), app_port.to_string()),
        ("CABINET_RUNTIME".into(), "chromium".into()),
        ("CABINET_INSTALL_KIND".into(), "chromium-macos".into()),
        (
            "CABINET_DATA_DIR".into(),
            paths.managed_data_dir.to_string_lossy().to_string(),
        ),
        (
            "CABINET_USER_DATA".into(),
            paths.user_data_dir.to_string_lossy().to_string(),
        ),
        ("CABINET_APP_PORT".into(), app_port.to_string()),
        ("CABINET_DAEMON_PORT".into(), daemon_port.to_string()),
        ("CABINET_APP_ORIGIN".into(), app_origin.clone()),
        ("CABINET_DAEMON_URL".into(), daemon_origin.clone()),
        ("CABINET_PUBLIC_DAEMON_ORIGIN".into(), daemon_ws_origin),
        ("CABINET_BROWSER_HOST_MODE".into(), "1".into()),
        (
            "CABINET_CHROMIUM_PATH".into(),
            paths.chromium_binary.to_string_lossy().to_string(),
        ),
        ("CABINET_EXIT_ON_BROWSER_QUIT".into(), "1".into()),
        ("CABINET_DAEMON_TOKEN".into(), token.clone()),
    ];
    if rust_core_ready {
        shared_env.push(("CABINET_RUST_CORE_URL".into(), core_origin.clone()));
    }

    let mut app_cmd = Command::new(&node_bin);
    app_cmd
        .arg(&server_entry)
        .envs(shared_env.iter().cloned())
        .stdin(Stdio::null());
    if let Ok(app_child) = app_cmd.spawn() {
        children.push(app_child);
    }

    thread::sleep(Duration::from_millis(250));

    let mut daemon_cmd = Command::new(&node_bin);
    daemon_cmd
        .arg(&daemon_entry)
        .envs(shared_env.iter().cloned())
        .env("NODE_PATH", &external_modules_dir)
        .env(
            "CABINET_DOC_WORKER_ENTRY",
            paths.app_root.join("server").join("document-worker.mjs"),
        )
        .env("CABINET_DOC_RESOURCES_DIR", paths.app_root.join("documents"))
        .stdin(Stdio::null());
    if let Some(ref ocr_dir) = ocr_helper_dir {
        daemon_cmd.env("CABINET_OCR_HELPER_DIR", ocr_dir);
    }
    let mut daemon_child = match daemon_cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            append_rotating_log(&log_file, &format!("supervisor: failed to spawn daemon: {err}"));
            kill_children(&mut children);
            std::process::exit(1);
        }
    };

    if !wait_for_health(app_port, "/api/health", Duration::from_secs(45)) {
        append_rotating_log(&log_file, "supervisor: timed out waiting for /api/health");
        let _ = daemon_child.kill();
        kill_children(&mut children);
        std::process::exit(1);
    }

    register_clipper_bridge(&paths, &log_file);

    // Launch Chromium fork via daemon host-mode API.
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut confirmed = false;
    while Instant::now() < deadline {
        if http_loopback_ok(
            daemon_port,
            "POST",
            "/browser/launch",
            Some(&token),
            Duration::from_secs(3),
        ) {
            confirmed = true;
            break;
        }
        thread::sleep(Duration::from_millis(750));
    }
    if confirmed {
        append_rotating_log(
            &log_file,
            &format!("supervisor: Cabinet up at {app_origin} (daemon {daemon_origin}, core {core_origin})"),
        );
        let mut guard = deep_links.lock().unwrap();
        guard.browser_confirmed = true;
        guard.flush(&log_file);
    } else {
        append_rotating_log(&log_file, "supervisor: browser launch did not confirm");
        let _ = daemon_child.kill();
        kill_children(&mut children);
        std::process::exit(1);
    }

    // Wait for daemon exit (in packaged host mode, quitting Chromium cleanly exits daemon).
    let _ = daemon_child.wait();
    append_rotating_log(&log_file, "supervisor: daemon exited — shutting down stack");
    kill_children(&mut children);
    let _ = fs::remove_file(
        paths
            .user_data_dir
            .join(".cabinet-state")
            .join("launcher.pid"),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deep_link_queued_during_startup_dispatches_exactly_once_after_confirm() {
        let mut queue = DeepLinkQueue {
            browser_confirmed: false,
            app_origin: Some("http://127.0.0.1:4123".into()),
            chromium_binary: PathBuf::from("/bin/true"),
            user_data_dir: PathBuf::from("/tmp/cabinet-dl-test"),
            pending: VecDeque::new(),
        };
        let uri = "cabinet://new?title=StartupNote&url=https%3A%2F%2Fexample.com".to_string();
        queue.pending.push_back(uri.clone());

        // Before browser confirmation: must NOT dispatch early.
        assert!(queue.drain_ready().is_none());
        assert_eq!(queue.pending.len(), 1);

        // Once browser is confirmed: drains exactly once.
        queue.browser_confirmed = true;
        let (origin, dispatched) = queue.drain_ready().expect("expected queued deep link");
        assert_eq!(origin, "http://127.0.0.1:4123");
        assert_eq!(dispatched, vec![uri]);

        // Subsequent flushes must NOT duplicate the deep link.
        assert!(queue.drain_ready().is_none());
        assert!(queue.pending.is_empty());
    }
}
