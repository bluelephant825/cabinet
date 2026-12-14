use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::ai_manager::types::{CredentialEntry, SecretStoreStatus};
use crate::error::{CoreError, CoreResult};

const KEYCHAIN_SERVICE: &str = "com.runcabinet.cabinet.ai-manager";
const KEYCHAIN_INDEX_KEY: &str = "__CABINET_KEYCHAIN_INDEX__";

/// Known AI credential env var names mapped to provider ids for least-privilege scoping.
pub const PROVIDER_ENV_KEYS: &[(&str, &str)] = &[
    ("ANTHROPIC_API_KEY", "anthropic-api"),
    ("OPENAI_API_KEY", "openai-api"),
    ("GEMINI_API_KEY", "google-ai"),
    ("GOOGLE_AI_API_KEY", "google-ai"),
    ("OPENROUTER_API_KEY", "openrouter"),
    ("GROQ_API_KEY", "groq"),
    ("XAI_API_KEY", "grok-cli"),
    ("HUGGINGFACE_API_KEY", "huggingface"),
    ("HF_TOKEN", "huggingface"),
];

pub fn is_valid_env_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_uppercase() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
}

pub fn mask_last_four(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 8 {
        trimmed[trimmed.len() - 4..].to_string()
    } else {
        String::new()
    }
}

fn cabinet_env_path(data_dir: &Path) -> PathBuf {
    if let Ok(explicit) = env::var("CABINET_ENV_FILE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    // Check parent project root (e.g. ./data -> ./.cabinet.env) first when it exists,
    // otherwise store inside `<data_dir>/.cabinet.env` for self-contained data dirs.
    if let Some(parent) = data_dir.parent() {
        let parent_env = parent.join(".cabinet.env");
        if parent_env.exists() {
            return parent_env;
        }
    }
    data_dir.join(".cabinet.env")
}

pub fn os_keychain_available() -> bool {
    if env::var("CABINET_DISABLE_KEYCHAIN").ok().as_deref() == Some("1") {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        Path::new("/usr/bin/security").exists()
    }
    #[cfg(target_os = "linux")]
    {
        crate::runner::find_executable_on_path("secret-tool").is_some()
    }
    #[cfg(target_os = "windows")]
    {
        crate::runner::find_executable_on_path("powershell").is_some()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        false
    }
}

fn keychain_backend_label() -> &'static str {
    if !os_keychain_available() {
        return "cabinet_env_file";
    }
    #[cfg(target_os = "macos")]
    {
        "macos_keychain"
    }
    #[cfg(target_os = "linux")]
    {
        "linux_secret_service"
    }
    #[cfg(target_os = "windows")]
    {
        "windows_credential_manager"
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        "cabinet_env_file"
    }
}

fn keychain_get(account: &str) -> Option<String> {
    if !os_keychain_available() {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/bin/security")
            .args([
                "find-generic-password",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                account,
                "-w",
            ])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let val = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if val.is_empty() { None } else { Some(val) }
    }
    #[cfg(target_os = "linux")]
    {
        let out = Command::new("secret-tool")
            .args(["lookup", "service", KEYCHAIN_SERVICE, "account", account])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let val = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if val.is_empty() { None } else { Some(val) }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = account;
        None
    }
}

fn keychain_set(account: &str, value: &str) -> bool {
    if !os_keychain_available() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        // `-U` updates existing generic password item atomically.
        Command::new("/usr/bin/security")
            .args([
                "add-generic-password",
                "-U",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                account,
                "-w",
                value,
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "linux")]
    {
        use std::io::Write;
        use std::process::Stdio;
        let Ok(mut child) = Command::new("secret-tool")
            .args([
                "store",
                "--label",
                &format!("Cabinet AI Manager ({account})"),
                "service",
                KEYCHAIN_SERVICE,
                "account",
                account,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return false;
        };
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(value.as_bytes());
        }
        child.wait().map(|s| s.success()).unwrap_or(false)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (account, value);
        false
    }
}

fn keychain_delete(account: &str) -> bool {
    if !os_keychain_available() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/security")
            .args([
                "delete-generic-password",
                "-s",
                KEYCHAIN_SERVICE,
                "-a",
                account,
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("secret-tool")
            .args(["clear", "service", KEYCHAIN_SERVICE, "account", account])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = account;
        false
    }
}

fn read_keychain_index() -> Vec<String> {
    keychain_get(KEYCHAIN_INDEX_KEY)
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .unwrap_or_default()
}

fn write_keychain_index(keys: &[String]) {
    if let Ok(json) = serde_json::to_string(keys) {
        let _ = keychain_set(KEYCHAIN_INDEX_KEY, &json);
    }
}

pub fn read_cabinet_env(data_dir: &Path) -> BTreeMap<String, String> {
    let path = cabinet_env_path(data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    let mut map = BTreeMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if !is_valid_env_key(key) {
            continue;
        }
        let mut val = v.trim().to_string();
        if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val = val[1..val.len() - 1].to_string();
        }
        map.insert(key.to_string(), val);
    }
    map
}

fn write_cabinet_env(data_dir: &Path, values: &BTreeMap<String, String>) -> CoreResult<()> {
    let path = cabinet_env_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut lines = Vec::with_capacity(values.len());
    for (key, value) in values {
        let needs_quote = value.chars().any(|c| c.is_whitespace() || matches!(c, '=' | '"' | '\'' | '#'));
        if needs_quote {
            lines.push(format!("{key}=\"{}\"", value.replace('"', "\\\"")));
        } else {
            lines.push(format!("{key}={value}"));
        }
    }
    let content = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    let tmp = path.with_extension(format!("env.{}.tmp", std::process::id()));
    fs::write(&tmp, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Resolve a secret by env-var key with priority:
/// 1. OS Keychain (desktop primary store)
/// 2. `.cabinet.env` (`0600` fallback)
/// 3. Process environment (`std::env::var`)
pub fn resolve_secret(data_dir: &Path, key: &str) -> Option<(String, &'static str)> {
    if !is_valid_env_key(key) {
        return None;
    }
    if let Some(val) = keychain_get(key) {
        return Some((val, keychain_backend_label()));
    }
    let env_map = read_cabinet_env(data_dir);
    if let Some(val) = env_map.get(key).filter(|v| !v.is_empty()) {
        return Some((val.clone(), "cabinet_env_file"));
    }
    if let Ok(val) = env::var(key) {
        if !val.trim().is_empty() {
            return Some((val, "process_env"));
        }
    }
    None
}

/// Store a credential in OS Keychain when available, falling back to `.cabinet.env` (`0600`).
pub fn set_secret(data_dir: &Path, key: &str, value: &str) -> CoreResult<CredentialEntry> {
    if !is_valid_env_key(key) {
        return Err(CoreError::InvalidPath(format!(
            "Invalid env var name `{key}`: must match ^[A-Z][A-Z0-9_]*$"
        )));
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidPath("Credential value cannot be empty".into()));
    }

    let backend = if keychain_set(key, trimmed) {
        let mut idx = read_keychain_index();
        if !idx.iter().any(|k| k == key) {
            idx.push(key.to_string());
            idx.sort();
            write_keychain_index(&idx);
        }
        keychain_backend_label()
    } else {
        let mut map = read_cabinet_env(data_dir);
        map.insert(key.to_string(), trimmed.to_string());
        write_cabinet_env(data_dir, &map)?;
        "cabinet_env_file"
    };

    Ok(CredentialEntry {
        key: key.to_string(),
        provider_id: provider_id_for_env_key(key).map(str::to_string),
        backend: backend.to_string(),
        has_value: true,
        last_four: mask_last_four(trimmed),
    })
}

/// Delete a credential from both OS Keychain and `.cabinet.env`.
pub fn delete_secret(data_dir: &Path, key: &str) -> CoreResult<()> {
    if !is_valid_env_key(key) {
        return Err(CoreError::InvalidPath(format!("Invalid env var name `{key}`")));
    }
    let _ = keychain_delete(key);
    let mut idx = read_keychain_index();
    let before = idx.len();
    idx.retain(|k| k != key);
    if idx.len() != before {
        write_keychain_index(&idx);
    }

    let mut map = read_cabinet_env(data_dir);
    if map.remove(key).is_some() {
        write_cabinet_env(data_dir, &map)?;
    }
    Ok(())
}

pub fn provider_id_for_env_key(key: &str) -> Option<&'static str> {
    PROVIDER_ENV_KEYS
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, pid)| *pid)
}

/// List all stored credentials (masked — never returns plaintext values).
pub fn list_credentials(data_dir: &Path) -> Vec<CredentialEntry> {
    let mut seen: BTreeMap<String, CredentialEntry> = BTreeMap::new();

    // 1. OS Keychain entries (indexed + known provider keys)
    if os_keychain_available() {
        let mut keys = read_keychain_index();
        for (known, _) in PROVIDER_ENV_KEYS {
            if !keys.iter().any(|k| k == known) {
                keys.push((*known).to_string());
            }
        }
        for key in keys {
            if let Some(val) = keychain_get(&key) {
                seen.insert(
                    key.clone(),
                    CredentialEntry {
                        provider_id: provider_id_for_env_key(&key).map(str::to_string),
                        key,
                        backend: keychain_backend_label().to_string(),
                        has_value: true,
                        last_four: mask_last_four(&val),
                    },
                );
            }
        }
    }

    // 2. `.cabinet.env` fallback entries
    for (key, val) in read_cabinet_env(data_dir) {
        if val.is_empty() || seen.contains_key(&key) {
            continue;
        }
        seen.insert(
            key.clone(),
            CredentialEntry {
                provider_id: provider_id_for_env_key(&key).map(str::to_string),
                key,
                backend: "cabinet_env_file".to_string(),
                has_value: true,
                last_four: mask_last_four(&val),
            },
        );
    }

    // 3. Process environment entries for known AI provider keys
    for (key, pid) in PROVIDER_ENV_KEYS {
        if seen.contains_key(*key) {
            continue;
        }
        if let Ok(val) = env::var(key) {
            if !val.trim().is_empty() {
                seen.insert(
                    (*key).to_string(),
                    CredentialEntry {
                        key: (*key).to_string(),
                        provider_id: Some((*pid).to_string()),
                        backend: "process_env".to_string(),
                        has_value: true,
                        last_four: mask_last_four(&val),
                    },
                );
            }
        }
    }

    seen.into_values().collect()
}

pub fn secret_store_status(data_dir: &Path) -> SecretStoreStatus {
    let entries = list_credentials(data_dir);
    SecretStoreStatus {
        backend: keychain_backend_label().to_string(),
        os_keychain_available: os_keychain_available(),
        fallback_env_path: cabinet_env_path(data_dir).display().to_string(),
        stored_keys_count: entries.len(),
    }
}

/// Build a least-privilege environment overlay for a specific provider so an agent
/// running on Anthropic never receives unrelated OpenAI/xAI/OpenRouter keys.
pub fn scoped_env_for_provider(
    data_dir: &Path,
    provider_id: &str,
    explicit_env_var: Option<&str>,
) -> HashMap<String, String> {
    let mut env_out = HashMap::new();
    let normalized = provider_id.trim().to_ascii_lowercase();

    let allowed_keys: Vec<&str> = match normalized.as_str() {
        "claude" | "claude-code" | "anthropic-api" => vec!["ANTHROPIC_API_KEY"],
        "codex" | "codex-cli" | "openai-api" => vec!["OPENAI_API_KEY"],
        "gemini" | "gemini-cli" | "google-ai" | "antigravity-cli" => {
            vec!["GEMINI_API_KEY", "GOOGLE_AI_API_KEY"]
        }
        "openrouter" => vec!["OPENROUTER_API_KEY"],
        "groq" => vec!["GROQ_API_KEY"],
        "grok" | "grok-cli" => vec!["XAI_API_KEY"],
        "opencode" | "pi" => {
            // Multi-provider routers need whichever provider keys the user stored.
            PROVIDER_ENV_KEYS.iter().map(|(k, _)| *k).collect()
        }
        _ => Vec::new(),
    };

    for key in allowed_keys {
        if let Some((val, _)) = resolve_secret(data_dir, key) {
            env_out.insert(key.to_string(), val);
        }
    }
    if let Some(custom_key) = explicit_env_var {
        if is_valid_env_key(custom_key) {
            if let Some((val, _)) = resolve_secret(data_dir, custom_key) {
                env_out.insert(custom_key.to_string(), val);
            }
        }
    }
    env_out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn env_fallback_roundtrip_and_least_privilege_scoping() {
        // Force fallback path in unit tests so we never mutate the developer's macOS Keychain.
        unsafe {
            env::set_var("CABINET_DISABLE_KEYCHAIN", "1");
        }
        let tmp = TempDir::new().unwrap();
        let entry = set_secret(tmp.path(), "ANTHROPIC_API_KEY", "sk-ant-test-secret-1234").unwrap();
        assert_eq!(entry.last_four, "1234");
        assert_eq!(entry.backend, "cabinet_env_file");
        set_secret(tmp.path(), "OPENAI_API_KEY", "sk-openai-secret-9999").unwrap();

        let scoped_anthropic = scoped_env_for_provider(tmp.path(), "anthropic-api", None);
        assert!(scoped_anthropic.contains_key("ANTHROPIC_API_KEY"));
        assert!(!scoped_anthropic.contains_key("OPENAI_API_KEY"));

        let scoped_openai = scoped_env_for_provider(tmp.path(), "openai-api", None);
        assert!(scoped_openai.contains_key("OPENAI_API_KEY"));
        assert!(!scoped_openai.contains_key("ANTHROPIC_API_KEY"));

        delete_secret(tmp.path(), "ANTHROPIC_API_KEY").unwrap();
        assert!(resolve_secret(tmp.path(), "ANTHROPIC_API_KEY").is_none() || env::var("ANTHROPIC_API_KEY").is_ok());
    }
}
