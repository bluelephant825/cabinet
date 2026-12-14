use std::process::Command;

use chrono::Utc;
use rusqlite::params;
use serde_json::Value;
use uuid::Uuid;

use crate::ai_manager::catalog::{probe_local_http, probe_ollama_tags};
use crate::ai_manager::types::{
    CanonicalModel, FitStatus, HardwareBenchmarkRecord, HardwareBenchmarkRequest,
    HardwareFitResponse, HardwareProfile, LocalRuntimeStatus, ModelFitAssessment,
    RegisterHardwareProfileRequest,
};
use crate::db::CabinetDb;
use crate::error::{CoreError, CoreResult};
use crate::runner::find_executable_on_path;

/// Detect local machine hardware specs natively (macOS `sysctl`, Linux `/proc`, or portable fallback).
pub fn detect_local_hardware() -> HardwareProfile {
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(4);

    let (cpu_model, total_ram_bytes, available_ram_bytes, gpu_vendor, gpu_name, gpu_vram_bytes, unified_memory, bandwidth_gbps) =
        detect_os_hardware(&os, &arch);

    let mut backends = vec!["cpu".to_string()];
    if os == "macos" && arch == "aarch64" {
        backends.push("metal".into());
        if find_executable_on_path("mlx_lm.server").is_some()
            || find_executable_on_path("python3").is_some()
        {
            backends.push("mlx".into());
        }
    }
    if gpu_vendor.as_deref() == Some("NVIDIA") {
        backends.push("cuda".into());
    }
    if gpu_vendor.as_deref() == Some("AMD") {
        backends.push("rocm".into());
    }
    if find_executable_on_path("ollama").is_some() {
        backends.push("ollama".into());
    }
    if find_executable_on_path("llama-server").is_some()
        || find_executable_on_path("llama-cli").is_some()
    {
        backends.push("llama_cpp".into());
    }

    HardwareProfile {
        id: "local".into(),
        name: format!("This Machine ({os}/{arch})"),
        source: "local".into(),
        endpoint_url: None,
        os,
        arch,
        cpu_model,
        cpu_cores,
        total_ram_bytes,
        available_ram_bytes,
        gpu_vendor,
        gpu_name,
        gpu_vram_bytes,
        unified_memory,
        memory_bandwidth_gbps: Some(bandwidth_gbps),
        backends,
        last_probed_at: Utc::now().to_rfc3339(),
    }
}

fn detect_os_hardware(
    os: &str,
    arch: &str,
) -> (
    String,
    u64,
    u64,
    Option<String>,
    Option<String>,
    Option<u64>,
    bool,
    f64,
) {
    if os == "macos" {
        let cpu = run_sysctl("machdep.cpu.brand_string")
            .unwrap_or_else(|| if arch == "aarch64" { "Apple Silicon".into() } else { "Intel x86_64".into() });
        let total_ram = run_sysctl("hw.memsize")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(16 * 1024 * 1024 * 1024);
        let unified = arch == "aarch64";
        // Apple Silicon macOS allows ~75% of unified memory for GPU/Metal workloads by default
        let usable = if unified {
            (total_ram as f64 * 0.75) as u64
        } else {
            (total_ram as f64 * 0.65) as u64
        };
        let bandwidth = estimate_apple_bandwidth_gbps(&cpu, total_ram);
        let (vendor, gpu_name, vram) = if unified {
            (Some("Apple".into()), Some(format!("{cpu} GPU (Unified)")), Some(usable))
        } else {
            (None, None, None)
        };
        return (cpu, total_ram, usable, vendor, gpu_name, vram, unified, bandwidth);
    }

    if os == "linux" {
        let cpu = std::fs::read_to_string("/proc/cpuinfo")
            .ok()
            .and_then(|txt| {
                txt.lines()
                    .find(|l| l.starts_with("model name"))
                    .and_then(|l| l.split_once(':'))
                    .map(|(_, v)| v.trim().to_string())
            })
            .unwrap_or_else(|| format!("Linux {arch} CPU"));

        let mut total_kb: u64 = 16 * 1024 * 1024;
        let mut avail_kb: u64 = 10 * 1024 * 1024;
        if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
            for line in meminfo.lines() {
                if let Some(rest) = line.strip_prefix("MemTotal:") {
                    if let Some(num) = rest.split_whitespace().next().and_then(|n| n.parse::<u64>().ok()) {
                        total_kb = num;
                    }
                } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                    if let Some(num) = rest.split_whitespace().next().and_then(|n| n.parse::<u64>().ok()) {
                        avail_kb = num;
                    }
                }
            }
        }
        let total_ram = total_kb * 1024;
        let avail_ram = avail_kb * 1024;

        // Probe NVIDIA GPU via nvidia-smi when available
        if let Ok(out) = Command::new("nvidia-smi")
            .args(["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])
            .output()
        {
            if out.status.success() {
                let first = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if let Some((name, mb_str)) = first.split_once(',') {
                    if let Ok(mb) = mb_str.trim().parse::<u64>() {
                        let vram = mb * 1024 * 1024;
                        return (
                            cpu,
                            total_ram,
                            avail_ram,
                            Some("NVIDIA".into()),
                            Some(name.trim().to_string()),
                            Some(vram),
                            false,
                            450.0,
                        );
                    }
                }
            }
        }

        return (cpu, total_ram, avail_ram, None, None, None, false, 50.0);
    }

    (
        format!("{os} {arch} CPU"),
        16 * 1024 * 1024 * 1024,
        10 * 1024 * 1024 * 1024,
        None,
        None,
        None,
        false,
        50.0,
    )
}

fn run_sysctl(key: &str) -> Option<String> {
    let out = Command::new("/usr/sbin/sysctl")
        .args(["-n", key])
        .output()
        .or_else(|_| Command::new("sysctl").args(["-n", key]).output())
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

fn estimate_apple_bandwidth_gbps(cpu: &str, total_ram_bytes: u64) -> f64 {
    let lower = cpu.to_ascii_lowercase();
    if lower.contains("ultra") {
        800.0
    } else if lower.contains("max") {
        400.0
    } else if lower.contains("pro") {
        200.0
    } else if total_ram_bytes >= 64 * 1024 * 1024 * 1024 {
        400.0
    } else {
        120.0
    }
}

/// Dynamic hardware fit calculation (following `llmfit` quantization & KV-cache sizing math).
/// Evaluates weight size + FP16 KV-cache at the requested `context_length` + runtime overhead.
pub fn assess_model_fit(
    model: &CanonicalModel,
    profile: &HardwareProfile,
    context_length: u64,
    benchmark: Option<&HardwareBenchmarkRecord>,
) -> ModelFitAssessment {
    let params_b = model.parameter_billions.unwrap_or(7.0);
    let eff_ctx = context_length.clamp(1024, model.context_window.max(4096));

    // Available memory pool: GPU VRAM (or Apple unified budget) if present, else available RAM.
    let usable_bytes = profile
        .gpu_vram_bytes
        .unwrap_or(profile.available_ram_bytes);
    let available_gb = (usable_bytes as f64) / (1024.0 * 1024.0 * 1024.0);

    // KV cache estimate in GB: 2 (K+V) * layers * kv_heads * head_dim * ctx * 2 bytes (FP16)
    let layers = model.num_layers.unwrap_or_else(|| (params_b * 3.5).clamp(24.0, 80.0) as u32) as f64;
    let kv_heads = model.kv_heads.unwrap_or(8) as f64;
    let head_dim = model.head_dim.unwrap_or(128) as f64;
    let kv_bytes = 2.0 * layers * kv_heads * head_dim * (eff_ctx as f64) * 2.0;
    let kv_gb = kv_bytes / (1024.0 * 1024.0 * 1024.0);

    // Runtime & activation overhead (~0.6 GB base + 8% margin)
    let overhead_gb = 0.6;

    // Pick highest quantization that fits within comfortable headroom (`<= 78%`),
    // otherwise fall back to `Q4_K_M` / `IQ4_XS` within `<= 92%`.
    let candidates: &[(&str, f64)] = &[
        ("Q8_0", 8.5),
        ("Q6_K", 6.6),
        ("Q4_K_M", 4.85),
        ("IQ4_XS", 4.25),
    ];

    let mut chosen = ("Q4_K_M", 4.85);
    let mut found = false;
    for &(quant, bpw) in candidates {
        let weights_gb = (params_b * bpw) / 8.0;
        let total = weights_gb + kv_gb + overhead_gb;
        if total <= available_gb * 0.78 {
            chosen = (quant, bpw);
            found = true;
            break;
        }
    }
    if !found {
        for &(quant, bpw) in candidates.iter().rev() {
            let weights_gb = (params_b * bpw) / 8.0;
            let total = weights_gb + kv_gb + overhead_gb;
            if total <= available_gb * 0.92 {
                chosen = (quant, bpw);
                break;
            }
        }
    }

    let weights_gb = (params_b * chosen.1) / 8.0;
    let total_gb = weights_gb + kv_gb + overhead_gb;

    // Estimate decode tok/s from memory bandwidth (effective efficiency ~65% of peak BW)
    let bw = profile.memory_bandwidth_gbps.unwrap_or(80.0);
    let est_toks = ((bw * 0.65) / weights_gb.max(0.5)).clamp(1.0, 250.0);

    let (status, rationale) = if let Some(bench) = benchmark {
        (
            FitStatus::Benchmarked,
            format!(
                "Benchmarked at {:.1} tok/s ({} @ {}K ctx); uses ~{:.1} GB of {:.1} GB available.",
                bench.decode_toks_per_sec,
                bench.quantization.as_deref().unwrap_or(chosen.0),
                eff_ctx / 1024,
                total_gb,
                available_gb
            ),
        )
    } else if total_gb <= available_gb * 0.78 && est_toks >= 12.0 {
        (
            FitStatus::Recommended,
            format!(
                "Fits comfortably in {:.1} GB ({}, ~{:.0} tok/s est. at {}K ctx).",
                available_gb,
                chosen.0,
                est_toks,
                eff_ctx / 1024
            ),
        )
    } else if total_gb <= available_gb * 0.96 {
        (
            FitStatus::CanRun,
            format!(
                "Tight fit (~{:.1} GB / {:.1} GB available at {}K ctx); reduce context for extra headroom.",
                total_gb,
                available_gb,
                eff_ctx / 1024
            ),
        )
    } else {
        (
            FitStatus::CannotRun,
            format!(
                "Requires ~{:.1} GB ({} + {}K KV cache), exceeding {:.1} GB available memory.",
                total_gb,
                chosen.0,
                eff_ctx / 1024,
                available_gb
            ),
        )
    };

    ModelFitAssessment {
        model_id: model.id.clone(),
        model_name: model.name.clone(),
        profile_id: profile.id.clone(),
        status,
        recommended_quantization: chosen.0.to_string(),
        context_length: eff_ctx,
        estimated_weights_gb: round2(weights_gb),
        estimated_kv_cache_gb: round2(kv_gb),
        estimated_total_memory_gb: round2(total_gb),
        available_memory_gb: round2(available_gb),
        estimated_toks_per_sec: round1(est_toks),
        benchmarked_toks_per_sec: benchmark.map(|b| round1(b.decode_toks_per_sec)),
        rationale,
    }
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

pub fn probe_local_runtimes() -> Vec<LocalRuntimeStatus> {
    let mut runtimes = Vec::new();

    // 1. Ollama (`127.0.0.1:11434`)
    let ollama_tags = probe_ollama_tags();
    let ollama_version = fetch_ollama_version();
    let ollama_loaded = fetch_ollama_ps();
    let ollama_running = ollama_version.is_some() || !ollama_tags.is_empty();
    let ollama_host_env = std::env::var("OLLAMA_HOST").unwrap_or_default();
    let ollama_loopback = !ollama_host_env.contains("0.0.0.0") && !ollama_host_env.contains("::");
    runtimes.push(LocalRuntimeStatus {
        id: "ollama".into(),
        name: "Ollama".into(),
        endpoint_url: "http://127.0.0.1:11434".into(),
        running: ollama_running,
        loopback_only: ollama_loopback,
        version: ollama_version,
        installed_models: ollama_tags,
        loaded_models: ollama_loaded,
    });

    // 2. MLX LM (`127.0.0.1:8080`)
    let mlx_running = probe_local_http("http://127.0.0.1:8080/v1/models");
    runtimes.push(LocalRuntimeStatus {
        id: "mlx-lm".into(),
        name: "MLX LM Server".into(),
        endpoint_url: "http://127.0.0.1:8080/v1".into(),
        running: mlx_running,
        loopback_only: true,
        version: None,
        installed_models: if mlx_running {
            probe_openai_local_models("http://127.0.0.1:8080/v1/models")
        } else {
            Vec::new()
        },
        loaded_models: Vec::new(),
    });

    // 3. llama.cpp server (`127.0.0.1:8081`)
    let llama_running = probe_local_http("http://127.0.0.1:8081/v1/models");
    runtimes.push(LocalRuntimeStatus {
        id: "llama-cpp".into(),
        name: "llama.cpp Server".into(),
        endpoint_url: "http://127.0.0.1:8081/v1".into(),
        running: llama_running,
        loopback_only: true,
        version: None,
        installed_models: if llama_running {
            probe_openai_local_models("http://127.0.0.1:8081/v1/models")
        } else {
            Vec::new()
        },
        loaded_models: Vec::new(),
    });

    // 4. LM Studio (external user-installed server on `127.0.0.1:1234`)
    let lms_running = probe_local_http("http://127.0.0.1:1234/v1/models");
    runtimes.push(LocalRuntimeStatus {
        id: "lm-studio".into(),
        name: "LM Studio (External)".into(),
        endpoint_url: "http://127.0.0.1:1234/v1".into(),
        running: lms_running,
        loopback_only: true,
        version: None,
        installed_models: if lms_running {
            probe_openai_local_models("http://127.0.0.1:1234/v1/models")
        } else {
            Vec::new()
        },
        loaded_models: Vec::new(),
    });

    runtimes
}

fn fetch_ollama_version() -> Option<String> {
    let out = Command::new("/usr/bin/curl")
        .args(["-sS", "--max-time", "1", "http://127.0.0.1:11434/api/version"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let val = serde_json::from_slice::<Value>(&out.stdout).ok()?;
    val.get("version").and_then(Value::as_str).map(str::to_string)
}

fn fetch_ollama_ps() -> Vec<String> {
    let out = Command::new("/usr/bin/curl")
        .args(["-sS", "--max-time", "1", "http://127.0.0.1:11434/api/ps"])
        .output();
    let Ok(o) = out else {
        return Vec::new();
    };
    if !o.status.success() {
        return Vec::new();
    }
    serde_json::from_slice::<Value>(&o.stdout)
        .ok()
        .and_then(|v| v.get("models").and_then(Value::as_array).cloned())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("name").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn probe_openai_local_models(url: &str) -> Vec<String> {
    let out = Command::new("/usr/bin/curl")
        .args(["-sS", "--max-time", "1", url])
        .output();
    let Ok(o) = out else {
        return Vec::new();
    };
    if !o.status.success() {
        return Vec::new();
    }
    serde_json::from_slice::<Value>(&o.stdout)
        .ok()
        .and_then(|v| v.get("data").and_then(Value::as_array).cloned())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Probe a remote `llmfit serve` node (`GET /api/v1/system`).
fn probe_remote_llmfit(endpoint_url: &str) -> Option<HardwareProfile> {
    let url = format!("{}/api/v1/system", endpoint_url.trim_end_matches('/'));
    let out = Command::new("/usr/bin/curl")
        .args(["-sS", "--max-time", "4", &url])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let val = serde_json::from_slice::<Value>(&out.stdout).ok()?;
    let sys = val.get("system").unwrap_or(&val);
    let ram_gb = sys
        .get("total_ram_gb")
        .or_else(|| sys.get("totalRamGb"))
        .and_then(Value::as_f64)
        .unwrap_or(32.0);
    let avail_gb = sys
        .get("available_ram_gb")
        .or_else(|| sys.get("availableRamGb"))
        .and_then(Value::as_f64)
        .unwrap_or(ram_gb * 0.75);
    let vram_gb = sys
        .get("gpu_vram_gb")
        .or_else(|| sys.get("gpuVramGb"))
        .and_then(Value::as_f64);
    let cpu_cores = sys
        .get("cpu_cores")
        .or_else(|| sys.get("cpuCores"))
        .and_then(Value::as_u64)
        .unwrap_or(8) as u32;
    let cpu_model = sys
        .get("cpu_name")
        .or_else(|| sys.get("cpuModel"))
        .and_then(Value::as_str)
        .unwrap_or("Remote llmfit CPU")
        .to_string();
    let gpu_name = sys
        .get("gpu_name")
        .or_else(|| sys.get("gpuName"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let unified = sys
        .get("unified_memory")
        .or_else(|| sys.get("unifiedMemory"))
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Some(HardwareProfile {
        id: format!("remote-{}", Uuid::new_v4().simple()),
        name: val
            .get("node")
            .and_then(|n| n.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("Remote llmfit Node")
            .to_string(),
        source: "remote_llmfit".into(),
        endpoint_url: Some(endpoint_url.trim().to_string()),
        os: val
            .get("node")
            .and_then(|n| n.get("os"))
            .and_then(Value::as_str)
            .unwrap_or("linux")
            .to_string(),
        arch: "unknown".into(),
        cpu_model,
        cpu_cores,
        total_ram_bytes: (ram_gb * 1024.0 * 1024.0 * 1024.0) as u64,
        available_ram_bytes: (avail_gb * 1024.0 * 1024.0 * 1024.0) as u64,
        gpu_vendor: None,
        gpu_name,
        gpu_vram_bytes: vram_gb.map(|g| (g * 1024.0 * 1024.0 * 1024.0) as u64),
        unified_memory: unified,
        memory_bandwidth_gbps: Some(if unified { 300.0 } else { 400.0 }),
        backends: vec!["llmfit".into()],
        last_probed_at: Utc::now().to_rfc3339(),
    })
}

pub fn upsert_hardware_profile(db: &CabinetDb, profile: &HardwareProfile) -> CoreResult<()> {
    let backends_json = serde_json::to_string(&profile.backends)
        .unwrap_or_else(|_| "[]".to_string());
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO ai_hardware_profiles (
               id, name, source, endpoint_url, os, arch, cpu_model, cpu_cores,
               total_ram_bytes, available_ram_bytes, gpu_vendor, gpu_name, gpu_vram_bytes,
               unified_memory, memory_bandwidth_gbps, backends_json, last_probed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               source = excluded.source,
               endpoint_url = excluded.endpoint_url,
               os = excluded.os,
               arch = excluded.arch,
               cpu_model = excluded.cpu_model,
               cpu_cores = excluded.cpu_cores,
               total_ram_bytes = excluded.total_ram_bytes,
               available_ram_bytes = excluded.available_ram_bytes,
               gpu_vendor = excluded.gpu_vendor,
               gpu_name = excluded.gpu_name,
               gpu_vram_bytes = excluded.gpu_vram_bytes,
               unified_memory = excluded.unified_memory,
               memory_bandwidth_gbps = excluded.memory_bandwidth_gbps,
               backends_json = excluded.backends_json,
               last_probed_at = excluded.last_probed_at",
            params![
                profile.id,
                profile.name,
                profile.source,
                profile.endpoint_url,
                profile.os,
                profile.arch,
                profile.cpu_model,
                profile.cpu_cores as i64,
                profile.total_ram_bytes as i64,
                profile.available_ram_bytes as i64,
                profile.gpu_vendor,
                profile.gpu_name,
                profile.gpu_vram_bytes.map(|v| v as i64),
                if profile.unified_memory { 1 } else { 0 },
                profile.memory_bandwidth_gbps,
                backends_json,
                profile.last_probed_at,
            ],
        )?;
        Ok(())
    })
}

pub fn list_hardware_profiles(db: &CabinetDb) -> CoreResult<Vec<HardwareProfile>> {
    let local = detect_local_hardware();
    let _ = upsert_hardware_profile(db, &local);
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, name, source, endpoint_url, os, arch, cpu_model, cpu_cores,
                    total_ram_bytes, available_ram_bytes, gpu_vendor, gpu_name, gpu_vram_bytes,
                    unified_memory, memory_bandwidth_gbps, backends_json, last_probed_at
             FROM ai_hardware_profiles
             ORDER BY CASE WHEN id = 'local' THEN 0 ELSE 1 END, name ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                let backends_raw: String = r.get(15)?;
                let backends: Vec<String> = serde_json::from_str(&backends_raw).unwrap_or_default();
                Ok(HardwareProfile {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    source: r.get(2)?,
                    endpoint_url: r.get(3)?,
                    os: r.get(4)?,
                    arch: r.get(5)?,
                    cpu_model: r.get(6)?,
                    cpu_cores: r.get::<_, i64>(7)?.max(1) as u32,
                    total_ram_bytes: r.get::<_, i64>(8)?.max(0) as u64,
                    available_ram_bytes: r.get::<_, i64>(9)?.max(0) as u64,
                    gpu_vendor: r.get(10)?,
                    gpu_name: r.get(11)?,
                    gpu_vram_bytes: r.get::<_, Option<i64>>(12)?.map(|v| v.max(0) as u64),
                    unified_memory: r.get::<_, i64>(13)? != 0,
                    memory_bandwidth_gbps: r.get(14)?,
                    backends,
                    last_probed_at: r.get(16)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

pub fn register_hardware_profile(
    db: &CabinetDb,
    req: &RegisterHardwareProfileRequest,
) -> CoreResult<HardwareProfile> {
    let name = req.name.trim();
    if name.is_empty() {
        return Err(CoreError::InvalidPath("Hardware profile name is required".into()));
    }

    let profile = if req.source == "remote_llmfit" {
        if let Some(url) = req.endpoint_url.as_deref().filter(|u| !u.trim().is_empty()) {
            if let Some(mut probed) = probe_remote_llmfit(url) {
                probed.name = name.to_string();
                probed
            } else {
                build_manual_profile(name, req)
            }
        } else {
            return Err(CoreError::InvalidPath(
                "endpointUrl is required for remote_llmfit profiles".into(),
            ));
        }
    } else {
        build_manual_profile(name, req)
    };

    upsert_hardware_profile(db, &profile)?;
    Ok(profile)
}

fn build_manual_profile(name: &str, req: &RegisterHardwareProfileRequest) -> HardwareProfile {
    let ram_gb = req.total_ram_gb.unwrap_or(32.0).max(4.0);
    let ram_bytes = (ram_gb * 1024.0 * 1024.0 * 1024.0) as u64;
    let avail_bytes = (ram_bytes as f64 * 0.78) as u64;
    let vram_bytes = req
        .gpu_vram_gb
        .map(|g| (g.max(1.0) * 1024.0 * 1024.0 * 1024.0) as u64);
    HardwareProfile {
        id: format!("node-{}", Uuid::new_v4().simple()),
        name: name.to_string(),
        source: req.source.clone(),
        endpoint_url: req.endpoint_url.clone(),
        os: req.os.clone().unwrap_or_else(|| "linux".into()),
        arch: req.arch.clone().unwrap_or_else(|| "x86_64".into()),
        cpu_model: req
            .cpu_model
            .clone()
            .unwrap_or_else(|| "Remote Workstation CPU".into()),
        cpu_cores: req.cpu_cores.unwrap_or(16),
        total_ram_bytes: ram_bytes,
        available_ram_bytes: avail_bytes,
        gpu_vendor: req.gpu_name.as_ref().map(|g| {
            if g.to_ascii_lowercase().contains("nvidia") || g.to_ascii_lowercase().contains("rtx") {
                "NVIDIA".into()
            } else if g.to_ascii_lowercase().contains("apple") {
                "Apple".into()
            } else {
                "GPU".into()
            }
        }),
        gpu_name: req.gpu_name.clone(),
        gpu_vram_bytes: vram_bytes,
        unified_memory: req.unified_memory.unwrap_or(false),
        memory_bandwidth_gbps: Some(req.memory_bandwidth_gbps.unwrap_or(300.0)),
        backends: req
            .backends
            .clone()
            .unwrap_or_else(|| vec!["ollama".into(), "llama_cpp".into()]),
        last_probed_at: Utc::now().to_rfc3339(),
    }
}

pub fn delete_hardware_profile(db: &CabinetDb, id: &str) -> CoreResult<bool> {
    if id == "local" {
        return Err(CoreError::InvalidPath(
            "Cannot delete the built-in local hardware profile".into(),
        ));
    }
    db.with_conn(|conn| {
        let deleted = conn.execute("DELETE FROM ai_hardware_profiles WHERE id = ?1", params![id])?;
        Ok(deleted > 0)
    })
}

pub fn list_benchmarks(db: &CabinetDb, profile_id: &str) -> CoreResult<Vec<HardwareBenchmarkRecord>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, profile_id, model_id, runtime, quantization, context_length,
                    prompt_toks_per_sec, decode_toks_per_sec, memory_bytes, created_at
             FROM ai_hardware_benchmarks
             WHERE profile_id = ?1
             ORDER BY created_at DESC",
        )?;
        let rows = stmt
            .query_map(params![profile_id], |r| {
                Ok(HardwareBenchmarkRecord {
                    id: r.get(0)?,
                    profile_id: r.get(1)?,
                    model_id: r.get(2)?,
                    runtime: r.get(3)?,
                    quantization: r.get(4)?,
                    context_length: r.get::<_, i64>(5)?.max(0) as u64,
                    prompt_toks_per_sec: r.get(6)?,
                    decode_toks_per_sec: r.get(7)?,
                    memory_bytes: r.get::<_, Option<i64>>(8)?.map(|v| v.max(0) as u64),
                    created_at: r.get(9)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

pub fn run_local_benchmark(
    db: &CabinetDb,
    req: &HardwareBenchmarkRequest,
) -> CoreResult<HardwareBenchmarkRecord> {
    let model = req.model_id.trim();
    if model.is_empty() {
        return Err(CoreError::InvalidPath("modelId is required for benchmarking".into()));
    }

    // Attempt live Ollama `/api/generate` timing when runtime is `ollama`.
    let (prompt_tps, decode_tps) = if req.runtime == "ollama" {
        let payload = serde_json::json!({
            "model": model,
            "prompt": "Count from 1 to 20 separated by commas.",
            "stream": false,
            "options": { "num_ctx": req.context_length.min(16384), "num_predict": 48 }
        });
        let out = Command::new("/usr/bin/curl")
            .args([
                "-sS",
                "--max-time",
                "45",
                "-H",
                "Content-Type: application/json",
                "-d",
                &payload.to_string(),
                "http://127.0.0.1:11434/api/generate",
            ])
            .output()
            .map_err(|e| CoreError::Internal(format!("Failed to reach local Ollama: {e}")))?;
        if !out.status.success() {
            return Err(CoreError::Internal(
                "Local Ollama did not answer benchmark request. Ensure Ollama is running and the model is pulled.".into(),
            ));
        }
        let val: Value = serde_json::from_slice(&out.stdout)
            .map_err(|e| CoreError::Internal(format!("Invalid Ollama benchmark response: {e}")))?;
        if let Some(err) = val.get("error").and_then(Value::as_str) {
            return Err(CoreError::Internal(format!("Ollama benchmark error: {err}")));
        }
        let eval_count = val.get("eval_count").and_then(Value::as_f64).unwrap_or(32.0);
        let eval_ns = val.get("eval_duration").and_then(Value::as_f64).unwrap_or(1_000_000_000.0);
        let prompt_count = val.get("prompt_eval_count").and_then(Value::as_f64).unwrap_or(16.0);
        let prompt_ns = val
            .get("prompt_eval_duration")
            .and_then(Value::as_f64)
            .unwrap_or(500_000_000.0);
        let p_tps = if prompt_ns > 0.0 {
            Some(round1(prompt_count / (prompt_ns / 1e9)))
        } else {
            None
        };
        let d_tps = if eval_ns > 0.0 {
            round1(eval_count / (eval_ns / 1e9))
        } else {
            10.0
        };
        (p_tps, d_tps)
    } else {
        return Err(CoreError::InvalidPath(format!(
            "Live benchmarking currently supports `ollama` runtime (got `{}`)",
            req.runtime
        )));
    };

    let record = HardwareBenchmarkRecord {
        id: Uuid::new_v4().to_string(),
        profile_id: req.profile_id.clone(),
        model_id: model.to_string(),
        runtime: req.runtime.clone(),
        quantization: req.quantization.clone(),
        context_length: req.context_length,
        prompt_toks_per_sec: prompt_tps,
        decode_toks_per_sec: decode_tps,
        memory_bytes: None,
        created_at: Utc::now().to_rfc3339(),
    };

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO ai_hardware_benchmarks (
               id, profile_id, model_id, runtime, quantization, context_length,
               prompt_toks_per_sec, decode_toks_per_sec, memory_bytes, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                record.id,
                record.profile_id,
                record.model_id,
                record.runtime,
                record.quantization,
                record.context_length as i64,
                record.prompt_toks_per_sec,
                record.decode_toks_per_sec,
                record.memory_bytes.map(|v| v as i64),
                record.created_at,
            ],
        )?;
        Ok(())
    })?;

    Ok(record)
}

pub fn build_hardware_fit(
    db: &CabinetDb,
    models: &[CanonicalModel],
    profile_id: &str,
    context_length: u64,
) -> CoreResult<HardwareFitResponse> {
    let profiles = list_hardware_profiles(db)?;
    let profile = profiles
        .into_iter()
        .find(|p| p.id == profile_id)
        .unwrap_or_else(detect_local_hardware);
    let benchmarks = list_benchmarks(db, &profile.id)?;
    let runtimes = probe_local_runtimes();

    let assessments: Vec<ModelFitAssessment> = models
        .iter()
        .filter(|m| m.open_weight && m.parameter_billions.is_some())
        .map(|model| {
            let bench = benchmarks.iter().find(|b| {
                b.model_id == model.id
                    || model
                        .deployments
                        .iter()
                        .any(|d| d.upstream_model_id == b.model_id)
            });
            assess_model_fit(model, &profile, context_length, bench)
        })
        .collect();

    Ok(HardwareFitResponse {
        profile,
        context_length,
        llmfit_cli_installed: find_executable_on_path("llmfit").is_some(),
        runtimes,
        assessments,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_manager::catalog::load_offline_snapshot;

    #[test]
    fn scales_memory_with_context_and_classifies_fit_tiers() {
        let cat = load_offline_snapshot().unwrap();
        let qwen32 = cat.models.iter().find(|m| m.id == "qwen/qwen3-32b").unwrap();
        let gemma4 = cat.models.iter().find(|m| m.id == "google/gemma-3-4b").unwrap();

        let small_mac = HardwareProfile {
            id: "small".into(),
            name: "8GB Air".into(),
            source: "manual".into(),
            endpoint_url: None,
            os: "macos".into(),
            arch: "aarch64".into(),
            cpu_model: "Apple M2".into(),
            cpu_cores: 8,
            total_ram_bytes: 8 * 1024 * 1024 * 1024,
            available_ram_bytes: 6 * 1024 * 1024 * 1024,
            gpu_vendor: Some("Apple".into()),
            gpu_name: Some("Apple M2 GPU".into()),
            gpu_vram_bytes: Some(6 * 1024 * 1024 * 1024),
            unified_memory: true,
            memory_bandwidth_gbps: Some(100.0),
            backends: vec!["metal".into(), "ollama".into()],
            last_probed_at: Utc::now().to_rfc3339(),
        };

        let fit_big_on_small = assess_model_fit(qwen32, &small_mac, 32768, None);
        assert_eq!(fit_big_on_small.status, FitStatus::CannotRun);

        let fit_small_4k = assess_model_fit(gemma4, &small_mac, 4096, None);
        let fit_small_64k = assess_model_fit(gemma4, &small_mac, 65536, None);
        assert!(fit_small_64k.estimated_kv_cache_gb > fit_small_4k.estimated_kv_cache_gb);
        assert_eq!(fit_small_4k.status, FitStatus::Recommended);

        let studio = HardwareProfile {
            total_ram_bytes: 128 * 1024 * 1024 * 1024,
            available_ram_bytes: 96 * 1024 * 1024 * 1024,
            gpu_vram_bytes: Some(96 * 1024 * 1024 * 1024),
            memory_bandwidth_gbps: Some(800.0),
            ..small_mac
        };
        let fit_big_on_studio = assess_model_fit(qwen32, &studio, 32768, None);
        assert_eq!(fit_big_on_studio.status, FitStatus::Recommended);
        assert_eq!(fit_big_on_studio.recommended_quantization, "Q8_0");
    }
}
