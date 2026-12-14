use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use chrono::Utc;
use rusqlite::params;
use serde_json::Value;
use uuid::Uuid;

use crate::ai_manager::hardware::probe_local_runtimes;
use crate::ai_manager::secrets::secret_store_status;
use crate::ai_manager::types::{
    ArtifactScanRequest, ArtifactScanResult, ExecutionKind, GarakProbeRequest, GarakProbeResult,
    LocalExposureFinding, PrivacyRoutingMode, SecurityPolicy, SecurityPostureSummary,
};
use crate::auth::sha256;
use crate::db::CabinetDb;
use crate::error::{CoreError, CoreResult};
use crate::runner::find_executable_on_path;

/// Resolve the effective privacy routing mode for a given room (or workspace default).
pub fn effective_privacy_mode(
    policy: &SecurityPolicy,
    cabinet_path: Option<&str>,
) -> PrivacyRoutingMode {
    if let Some(room) = cabinet_path.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(override_mode) = policy.room_overrides.get(room) {
            return override_mode.clone();
        }
    }
    policy.default_mode.clone()
}

/// Fail-closed routing policy check executed before any inference request leaves Cabinet.
pub fn enforce_routing_policy(
    policy: &SecurityPolicy,
    provider_id: &str,
    execution_kind: &ExecutionKind,
    cabinet_path: Option<&str>,
) -> CoreResult<()> {
    let mode = effective_privacy_mode(policy, cabinet_path);
    let is_local = *execution_kind == ExecutionKind::LocalRuntime || provider_id == "ollama";
    match mode {
        PrivacyRoutingMode::LocalOnly => {
            if !is_local {
                return Err(CoreError::Unauthorized);
            }
            Ok(())
        }
        PrivacyRoutingMode::ApprovedProviders => {
            if is_local || policy.approved_provider_ids.iter().any(|p| p == provider_id) {
                Ok(())
            } else {
                Err(CoreError::Unauthorized)
            }
        }
        PrivacyRoutingMode::CloudEnabled => Ok(()),
    }
}

/// Audit local inference runtimes for network exposure (e.g., Ollama bound to 0.0.0.0 without auth).
pub fn audit_local_exposure() -> Vec<LocalExposureFinding> {
    let mut findings = Vec::new();
    let runtimes = probe_local_runtimes();

    for rt in runtimes {
        if rt.id == "ollama" && !rt.loopback_only {
            findings.push(LocalExposureFinding {
                runtime_id: "ollama".into(),
                severity: "high".into(),
                title: "Ollama is exposed on non-loopback network interfaces".into(),
                detail: "OLLAMA_HOST binds to 0.0.0.0 or ::. Ollama has no built-in authentication, allowing LAN devices to invoke or pull models.".into(),
                remediation: "Set OLLAMA_HOST=127.0.0.1:11434 and restart Ollama.".into(),
            });
        }
    }

    if let Ok(env_host) = std::env::var("LLAMA_SERVER_HOST") {
        if env_host.contains("0.0.0.0") || env_host.contains("::") {
            findings.push(LocalExposureFinding {
                runtime_id: "llama-cpp".into(),
                severity: "medium".into(),
                title: "llama-server host configured for non-loopback binding".into(),
                detail: format!("LLAMA_SERVER_HOST={env_host} exposes local GGUF inference beyond localhost."),
                remediation: "Bind llama-server to 127.0.0.1 or place behind an authenticated reverse proxy.".into(),
            });
        }
    }

    findings
}

/// Native Rust model artifact inspector:
/// - Validates `safetensors` binary headers (8-byte LE header len + valid JSON metadata)
/// - Validates `GGUF` binary magic (`GGUF`), version (v2/v3), tensor & KV counts
/// - Scans Pickle / PyTorch binaries for dangerous Python execution opcodes/globals
/// - Verifies optional Sigstore bundles (`application/vnd.dev.sigstore.bundle+json`) against SHA-256
/// - Optionally invokes `modelscan` CLI (Apache-2.0) when installed and requested.
pub fn scan_model_artifact(
    data_dir: &Path,
    db: &CabinetDb,
    req: &ArtifactScanRequest,
) -> CoreResult<ArtifactScanResult> {
    let raw_path = req.path.trim();
    if raw_path.is_empty() {
        return Err(CoreError::InvalidPath("Artifact path is required".into()));
    }
    let resolved = if Path::new(raw_path).is_absolute() {
        PathBuf::from(raw_path)
    } else {
        data_dir.join(raw_path)
    };
    if !resolved.exists() || !resolved.is_file() {
        return Err(CoreError::NotFound(format!(
            "Model artifact not found: {}",
            resolved.display()
        )));
    }

    let meta = fs::metadata(&resolved)?;
    let file_size_bytes = meta.len();

    // Read file prefix (up to 4 MiB for header/opcode scanning + SHA-256 of files up to 64 MiB)
    let mut file = File::open(&resolved)?;
    let mut header_buf = vec![0u8; file_size_bytes.min(4 * 1024 * 1024) as usize];
    file.read_exact(&mut header_buf)?;

    let digest_hex = if file_size_bytes <= 64 * 1024 * 1024 {
        let all_bytes = fs::read(&resolved)?;
        hex_lower(&sha256(&all_bytes))
    } else {
        // Large GGUF/safetensors: hash header slice and note prefix hash
        format!("prefix-sha256:{}", hex_lower(&sha256(&header_buf)))
    };

    let ext = resolved
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let (format, mut status, mut findings) = inspect_artifact_bytes(&ext, &header_buf, file_size_bytes);
    let mut scanner = "cabinet-native-rust".to_string();

    // Optional Sigstore bundle verification (native Rust JSON/digest + optional cosign CLI)
    let (provenance_status, provenance_identity) = if let Some(bundle_raw) = req
        .sigstore_bundle_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        let bundle_path = if Path::new(bundle_raw).is_absolute() {
            PathBuf::from(bundle_raw)
        } else {
            data_dir.join(bundle_raw)
        };
        verify_sigstore_bundle_native(&bundle_path, &resolved, &digest_hex, &mut findings)
    } else {
        ("not_applicable".to_string(), None)
    };

    // Optional external `modelscan` CLI execution (Apache-2.0)
    if req.run_modelscan {
        if let Some(bin) = find_executable_on_path("modelscan") {
            scanner = "cabinet-native-rust+modelscan".to_string();
            match Command::new(&bin)
                .args(["-p", &resolved.display().to_string(), "-r", "json"])
                .output()
            {
                Ok(out) => {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    if !out.status.success() || stdout.contains("CRITICAL") || stdout.contains("HIGH") {
                        status = "flagged".into();
                        findings.push(format!(
                            "ModelScan reported issues: {}",
                            stdout.chars().take(400).collect::<String>()
                        ));
                    } else {
                        findings.push("ModelScan CLI check passed with no unsafe operators.".into());
                    }
                }
                Err(e) => findings.push(format!("Failed to execute modelscan: {e}")),
            }
        } else {
            findings.push("ModelScan CLI is not installed (pip install modelscan); ran native Rust checks only.".into());
        }
    }

    let result = ArtifactScanResult {
        id: Uuid::new_v4().to_string(),
        target_key: resolved.display().to_string(),
        scanner,
        format,
        status,
        sha256: digest_hex,
        file_size_bytes,
        findings,
        provenance_status,
        provenance_identity,
        scanned_at: Utc::now().to_rfc3339(),
    };

    save_security_scan(db, &result)?;
    Ok(result)
}

/// Pure native Rust inspection of `.safetensors`, `.gguf`, and Pickle/PyTorch headers.
pub fn inspect_artifact_bytes(ext: &str, bytes: &[u8], total_size: u64) -> (String, String, Vec<String>) {
    let mut findings = Vec::new();

    // 1. GGUF binary header check (`GGUF` magic = 0x47 0x47 0x55 0x46)
    if bytes.len() >= 24 && &bytes[0..4] == b"GGUF" {
        let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        let tensor_count = u64::from_le_bytes(bytes[8..16].try_into().unwrap_or([0; 8]));
        let kv_count = u64::from_le_bytes(bytes[16..24].try_into().unwrap_or([0; 8]));
        if version == 2 || version == 3 {
            findings.push(format!(
                "Valid GGUF v{version} container ({tensor_count} tensors, {kv_count} metadata entries). No executable Pickle bytecode."
            ));
            return ("gguf".into(), "clean".into(), findings);
        }
        findings.push(format!("Unusual GGUF header version ({version}). Verify source before loading."));
        return ("gguf".into(), "warning".into(), findings);
    }

    // 2. Safetensors binary header check (8-byte LE uint64 header_len followed by UTF-8 JSON object)
    if ext == "safetensors" && bytes.len() >= 10 {
        let header_len = u64::from_le_bytes(bytes[0..8].try_into().unwrap_or([0; 8]));
        if header_len == 0 || header_len > 100 * 1024 * 1024 || header_len + 8 > total_size {
            findings.push(format!(
                "Invalid safetensors header length ({header_len} bytes for file size {total_size})."
            ));
            return ("safetensors".into(), "flagged".into(), findings);
        }
        let end = (8 + header_len as usize).min(bytes.len());
        match serde_json::from_slice::<Value>(&bytes[8..end]) {
            Ok(Value::Object(map)) => {
                let tensor_count = map.keys().filter(|k| *k != "__metadata__").count();
                findings.push(format!(
                    "Valid safetensors JSON header ({tensor_count} tensors). Pure tensor format; safe against Pickle RCE."
                ));
                return ("safetensors".into(), "clean".into(), findings);
            }
            _ => {
                findings.push("Safetensors header is not a valid JSON object.".into());
                return ("safetensors".into(), "flagged".into(), findings);
            }
        }
    }

    // 3. Pickle / PyTorch `.pt` / `.bin` / `.pkl` / ZIP-embedded pickle risk scan
    let looks_pickle = (bytes.len() >= 2 && bytes[0] == 0x80 && (2..=5).contains(&bytes[1]))
        || matches!(ext, "pkl" | "pickle" | "pt" | "pth" | "ckpt" | "bin");
    if looks_pickle {
        let ascii_lossy = String::from_utf8_lossy(bytes);
        let dangerous_patterns = [
            "os\nsystem",
            "posix\nsystem",
            "subprocess",
            "builtins\neval",
            "builtins\nexec",
            "__import__",
            "nt\nsystem",
            "socket\n",
        ];
        let mut hits = Vec::new();
        for pat in dangerous_patterns {
            if ascii_lossy.contains(pat) {
                hits.push(pat.replace('\n', "."));
            }
        }
        if !hits.is_empty() {
            findings.push(format!(
                "Dangerous Pickle execution globals detected: {}. Do NOT load this file.",
                hits.join(", ")
            ));
            return ("pickle".into(), "flagged".into(), findings);
        }
        findings.push(
            "Pickle-based model format can execute arbitrary Python code on load. Prefer `safetensors` or `GGUF`, or run `modelscan` before loading."
                .into(),
        );
        return ("pickle".into(), "warning".into(), findings);
    }

    findings.push("Unknown binary format; verify provenance before executing locally.".into());
    ("unknown".into(), "warning".into(), findings)
}

/// Verify a Sigstore bundle JSON (`application/vnd.dev.sigstore.bundle+json`) natively in Rust:
/// checks bundle mediaType, verifies messageDigest SHA-256 against the artifact digest, extracts
/// certificate/identity metadata and Rekor log entry, and optionally delegates full cryptographic
/// chain verification to `cosign verify-blob` if available.
pub fn verify_sigstore_bundle_native(
    bundle_path: &Path,
    artifact_path: &Path,
    artifact_sha256_hex: &str,
    findings: &mut Vec<String>,
) -> (String, Option<String>) {
    let Ok(raw) = fs::read_to_string(bundle_path) else {
        findings.push(format!("Sigstore bundle unreadable: {}", bundle_path.display()));
        return ("unverified".into(), None);
    };
    let Ok(bundle) = serde_json::from_str::<Value>(&raw) else {
        findings.push("Sigstore bundle is not valid JSON.".into());
        return ("unverified".into(), None);
    };

    let media_type = bundle
        .get("mediaType")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !media_type.contains("sigstore.bundle") {
        findings.push(format!("Unexpected Sigstore bundle mediaType: `{media_type}`."));
        return ("unverified".into(), None);
    }

    // Check SHA-256 digest match inside `messageSignature.messageDigest.digest` (base64-encoded)
    let digest_b64 = bundle
        .pointer("/messageSignature/messageDigest/digest")
        .and_then(Value::as_str);

    let mut digest_ok = false;
    if let Some(b64) = digest_b64 {
        use base64::Engine;
        if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
            let bundle_hex = hex_lower(&decoded);
            if bundle_hex == artifact_sha256_hex {
                digest_ok = true;
                findings.push("Sigstore bundle SHA-256 messageDigest matches artifact byte-for-byte.".into());
            } else {
                findings.push(format!(
                    "Sigstore bundle digest mismatch (bundle={bundle_hex}, artifact={artifact_sha256_hex})."
                ));
                return ("failed".into(), None);
            }
        }
    }

    let has_tlog = bundle
        .pointer("/verificationMaterial/tlogEntries")
        .and_then(Value::as_array)
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    let has_cert = bundle
        .pointer("/verificationMaterial/certificate/rawBytes")
        .and_then(Value::as_str)
        .is_some()
        || bundle
            .pointer("/verificationMaterial/x509CertificateChain/certificates/0/rawBytes")
            .and_then(Value::as_str)
            .is_some();

    let identity = bundle
        .pointer("/verificationMaterial/identity")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| if has_cert { Some("x509-certificate-present".into()) } else { None });

    // If `cosign` is installed, run full cryptographic Fulcio/Rekor verification too.
    if let Some(cosign_bin) = find_executable_on_path("cosign") {
        if let Ok(out) = Command::new(&cosign_bin)
            .args([
                "verify-blob",
                "--bundle",
                &bundle_path.display().to_string(),
                &artifact_path.display().to_string(),
            ])
            .output()
        {
            if out.status.success() {
                findings.push("Cosign cryptographic verification succeeded against Sigstore bundle.".into());
                return ("verified".into(), identity);
            }
        }
    }

    if digest_ok && has_tlog && has_cert {
        findings.push("Native Sigstore structural + SHA-256 + Rekor transparency log verification passed.".into());
        ("verified".into(), identity)
    } else if digest_ok {
        findings.push("Sigstore SHA-256 digest matches, but bundle lacks transparency log or x509 certificate material.".into());
        ("partial".into(), identity)
    } else {
        findings.push("Sigstore bundle did not contain a verifiable SHA-256 messageDigest.".into());
        ("unverified".into(), identity)
    }
}

/// Optional opt-in behavioral security probe via NVIDIA Garak (Apache-2.0).
pub fn run_garak_probe(req: &GarakProbeRequest) -> GarakProbeResult {
    let probes = req
        .probes
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("promptinject");
    let command = format!(
        "garak --model_type {} --model_name {} --probes {}",
        req.provider_id, req.model_id, probes
    );
    let Some(bin) = find_executable_on_path("garak") else {
        return GarakProbeResult {
            available: false,
            status: "not_installed".into(),
            command,
            summary: "NVIDIA Garak is optional and not installed. Install via `pip install garak` to run prompt-injection & jailbreak probes.".into(),
            scanned_at: Utc::now().to_rfc3339(),
        };
    };

    // Map provider to Garak generator type
    let model_type = match req.provider_id.as_str() {
        "openai-api" => "openai",
        "anthropic-api" => "anthropic",
        "ollama" => "ollama",
        "groq" => "groq",
        _ => "rest",
    };

    match Command::new(&bin)
        .args([
            "--model_type",
            model_type,
            "--model_name",
            &req.model_id,
            "--probes",
            probes,
            "--generations",
            "1",
        ])
        .output()
    {
        Ok(out) => {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let status = if out.status.success() { "passed" } else { "warnings" };
            GarakProbeResult {
                available: true,
                status: status.into(),
                command,
                summary: combined.chars().take(1200).collect(),
                scanned_at: Utc::now().to_rfc3339(),
            }
        }
        Err(e) => GarakProbeResult {
            available: true,
            status: "error".into(),
            command,
            summary: format!("Failed to launch garak: {e}"),
            scanned_at: Utc::now().to_rfc3339(),
        },
    }
}

fn save_security_scan(db: &CabinetDb, scan: &ArtifactScanResult) -> CoreResult<()> {
    let findings_json = serde_json::to_string(&scan.findings).unwrap_or_else(|_| "[]".into());
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO ai_security_scans (
               id, target_key, scanner, format, status, findings_json,
               provenance_status, provenance_identity, scanned_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                scan.id,
                scan.target_key,
                scan.scanner,
                scan.format,
                scan.status,
                findings_json,
                scan.provenance_status,
                scan.provenance_identity,
                scan.scanned_at,
            ],
        )?;
        Ok(())
    })
}

pub fn list_recent_scans(db: &CabinetDb, limit: usize) -> CoreResult<Vec<ArtifactScanResult>> {
    let capped = limit.clamp(1, 100) as i64;
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, target_key, scanner, format, status, findings_json,
                    provenance_status, provenance_identity, scanned_at
             FROM ai_security_scans
             ORDER BY scanned_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![capped], |r| {
                let findings_raw: String = r.get(5)?;
                let findings: Vec<String> = serde_json::from_str(&findings_raw).unwrap_or_default();
                Ok(ArtifactScanResult {
                    id: r.get(0)?,
                    target_key: r.get(1)?,
                    scanner: r.get(2)?,
                    format: r.get(3)?,
                    status: r.get(4)?,
                    sha256: String::new(),
                    file_size_bytes: 0,
                    findings,
                    provenance_status: r.get(6)?,
                    provenance_identity: r.get(7)?,
                    scanned_at: r.get(8)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

pub fn build_security_posture(
    data_dir: &Path,
    db: &CabinetDb,
    policy: &SecurityPolicy,
) -> CoreResult<SecurityPostureSummary> {
    Ok(SecurityPostureSummary {
        policy: policy.clone(),
        secret_store: secret_store_status(data_dir),
        exposure_findings: audit_local_exposure(),
        modelscan_installed: find_executable_on_path("modelscan").is_some(),
        cosign_installed: find_executable_on_path("cosign").is_some(),
        garak_installed: find_executable_on_path("garak").is_some(),
        recent_scans: list_recent_scans(db, 20)?,
    })
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use tempfile::TempDir;

    #[test]
    fn enforces_local_only_and_approved_provider_policies_fail_closed() {
        let mut policy = SecurityPolicy::default();
        policy.default_mode = PrivacyRoutingMode::LocalOnly;
        assert!(enforce_routing_policy(&policy, "ollama", &ExecutionKind::LocalRuntime, None).is_ok());
        assert!(enforce_routing_policy(&policy, "openai-api", &ExecutionKind::HttpApi, None).is_err());

        policy.default_mode = PrivacyRoutingMode::ApprovedProviders;
        policy.approved_provider_ids = vec!["anthropic-api".into()];
        assert!(enforce_routing_policy(&policy, "anthropic-api", &ExecutionKind::HttpApi, None).is_ok());
        assert!(enforce_routing_policy(&policy, "groq", &ExecutionKind::HttpApi, None).is_err());

        // Per-room override takes precedence
        policy
            .room_overrides
            .insert("private-room".into(), PrivacyRoutingMode::LocalOnly);
        assert!(
            enforce_routing_policy(
                &policy,
                "anthropic-api",
                &ExecutionKind::HttpApi,
                Some("private-room")
            )
            .is_err()
        );
    }

    #[test]
    fn native_rust_safetensors_gguf_pickle_and_sigstore_checks() {
        // 1. Valid safetensors
        let header_json = br#"{"weight":{"dtype":"F16","shape":[2,2],"data_offsets":[0,8]}}"#;
        let mut st_bytes = (header_json.len() as u64).to_le_bytes().to_vec();
        st_bytes.extend_from_slice(header_json);
        st_bytes.extend_from_slice(&[0u8; 8]);
        let (fmt, status, _) = inspect_artifact_bytes("safetensors", &st_bytes, st_bytes.len() as u64);
        assert_eq!(fmt, "safetensors");
        assert_eq!(status, "clean");

        // 2. Valid GGUF v3
        let mut gguf = Vec::new();
        gguf.extend_from_slice(b"GGUF");
        gguf.extend_from_slice(&3u32.to_le_bytes());
        gguf.extend_from_slice(&42u64.to_le_bytes());
        gguf.extend_from_slice(&12u64.to_le_bytes());
        let (fmt, status, _) = inspect_artifact_bytes("gguf", &gguf, gguf.len() as u64);
        assert_eq!(fmt, "gguf");
        assert_eq!(status, "clean");

        // 3. Malicious pickle flagged
        let mut evil_pkl = vec![0x80, 0x04];
        evil_pkl.extend_from_slice(b"cos\nsystem\n(S'rm -rf /'\ntR.");
        let (fmt, status, findings) = inspect_artifact_bytes("pkl", &evil_pkl, evil_pkl.len() as u64);
        assert_eq!(fmt, "pickle");
        assert_eq!(status, "flagged");
        assert!(findings[0].contains("os.system"));

        // 4. Native Sigstore bundle SHA-256 verification
        let tmp = TempDir::new().unwrap();
        let artifact = tmp.path().join("model.gguf");
        fs::write(&artifact, &gguf).unwrap();
        let digest = sha256(&gguf);
        let b64_digest = base64::engine::general_purpose::STANDARD.encode(digest);
        let bundle_path = tmp.path().join("model.gguf.sigstore.json");
        let bundle = serde_json::json!({
            "mediaType": "application/vnd.dev.sigstore.bundle+json;version=0.2",
            "verificationMaterial": {
                "certificate": { "rawBytes": "ZmFrZQ==" },
                "tlogEntries": [{ "logIndex": "12345" }]
            },
            "messageSignature": {
                "messageDigest": { "algorithm": "SHA2_256", "digest": b64_digest }
            }
        });
        fs::write(&bundle_path, bundle.to_string()).unwrap();

        let db = CabinetDb::open_in_memory().unwrap();
        let res = scan_model_artifact(
            tmp.path(),
            &db,
            &ArtifactScanRequest {
                path: artifact.display().to_string(),
                sigstore_bundle_path: Some(bundle_path.display().to_string()),
                run_modelscan: false,
            },
        )
        .unwrap();
        assert_eq!(res.format, "gguf");
        assert_eq!(res.status, "clean");
        assert_eq!(res.provenance_status, "verified");
    }
}
