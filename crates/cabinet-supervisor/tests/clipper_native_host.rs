use std::fs;
use std::io::{Cursor, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;

use cabinet_supervisor::clipper_bridge::{
    CLIPPER_EXTENSION_ORIGIN, encode_native_message, read_native_message,
};
use serde_json::{Value, json};
use tempfile::TempDir;

fn run_native_subprocess(user_data_dir: &Path, origin: &str, request: &Value) -> Value {
    let bin = env!("CARGO_BIN_EXE_cabinet-supervisor");
    let mut child = Command::new(bin)
        .args([
            "--clipper-native-host",
            "--user-data-dir",
            &user_data_dir.to_string_lossy(),
            "--launcher",
            &user_data_dir.join("unused-launcher").to_string_lossy(),
            origin,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn cabinet-supervisor --clipper-native-host");

    let framed = encode_native_message(request);
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&framed)
        .expect("write framed stdin");

    let output = child.wait_with_output().expect("wait native host");
    assert!(
        output.status.success(),
        "native host exited non-zero: {:?}, stderr={}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "native host wrote unexpected stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let mut cursor = Cursor::new(output.stdout);
    let parsed = read_native_message(&mut cursor).expect("parse framed stdout");
    assert_eq!(cursor.position() as usize, cursor.get_ref().len());
    parsed
}

#[test]
fn real_supervisor_binary_discovers_loopback_fixture_over_framed_stdio() {
    let tmp = TempDir::new().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let root_str = tmp.path().to_string_lossy().to_string();

    let server = thread::spawn(move || {
        let (mut sock, _) = listener.accept().unwrap();
        let mut req_buf = [0u8; 512];
        let _ = sock.read(&mut req_buf);
        let body = serde_json::json!({
            "status": "ok",
            "dataDir": root_str,
            "installKind": "chromium-macos",
            "stale": false
        })
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes());
    });

    fs::write(
        tmp.path().join("cabinet-config.json"),
        serde_json::json!({ "appPort": port }).to_string(),
    )
    .unwrap();

    let response = run_native_subprocess(
        tmp.path(),
        CLIPPER_EXTENSION_ORIGIN,
        &json!({ "action": "discover", "version": 1 }),
    );
    server.join().unwrap();

    assert_eq!(response["success"], true);
    assert_eq!(response["version"], 1);
    assert_eq!(response["apiUrl"], format!("http://127.0.0.1:{port}"));
}

#[test]
fn real_supervisor_binary_rejects_unlisted_extension_origin() {
    let tmp = TempDir::new().unwrap();
    let response = run_native_subprocess(
        tmp.path(),
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        &json!({ "action": "discover", "version": 1 }),
    );
    assert_eq!(response["success"], false);
    assert!(response.get("apiUrl").is_none());
}
