use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing::warn;
use utoipa::ToSchema;

use crate::auth::sha256;
use crate::browser::{CdpPipeHandle, strip_crx_header};
use crate::error::{CoreError, CoreResult};

const DEFAULT_CHROME_VERSION: &str = "160.0.0.0";
const MAX_ICON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CRX_DOWNLOAD_BYTES: &str = "104857600";
const MAX_UNPACK_ENTRIES: usize = 10_000;
const MAX_UNPACK_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserExtensionRecord {
    pub id: String,
    pub name: String,
    pub version: String,
    pub path: String,
    pub description: String,
    pub icon_data_url: Option<String>,
    pub popup_html: Option<String>,
    pub options_page: Option<String>,
    #[serde(default)]
    pub content_script_matches: Vec<String>,
    pub enabled: bool,
    pub pinned: bool,
    pub runtime_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unpacked: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserExtensionsResponse {
    pub extensions: Vec<BrowserExtensionRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserExtensionResponse {
    pub extension: BrowserExtensionRecord,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InstallExtensionRequest {
    #[serde(alias = "id")]
    pub id_or_url: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoadUnpackedExtensionRequest {
    pub path: String,
}

#[derive(Debug, Clone)]
pub struct ExtensionMetadata {
    pub name: String,
    pub version: String,
    pub description: String,
    pub icon_data_url: Option<String>,
    pub popup_html: Option<String>,
    pub options_page: Option<String>,
    pub content_script_matches: Vec<String>,
    pub manifest: Value,
}

/// Extract a 32-character `[a-p]{32}` Chrome Web Store extension ID from a raw
/// ID or store URL.
pub fn extract_extension_id(input: &str) -> Option<String> {
    static EXT_ID_RE: OnceLock<Regex> = OnceLock::new();
    let re = EXT_ID_RE.get_or_init(|| Regex::new(r"[a-p]{32}").unwrap());
    re.find(input.trim()).map(|m| m.as_str().to_string())
}

fn is_valid_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

/// Chromium's deterministic unpacked extension ID (`id_util::GenerateId`):
/// SHA-256 over base64-decoded `manifest.key` when present, else the UTF-8
/// bytes of the extension directory path; first 16 digest bytes map nibbles
/// `0..15` to `'a'..'p'`.
pub fn derive_extension_id(dir: &Path, manifest: &Value) -> String {
    let key_str = manifest
        .get("key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let decoded_key = key_str.and_then(|raw| base64::engine::general_purpose::STANDARD.decode(raw).ok());
    let fallback_path = fs::canonicalize(dir)
        .unwrap_or_else(|_| dir.to_path_buf())
        .to_string_lossy()
        .into_owned();
    let hash_input: &[u8] = match decoded_key.as_deref() {
        Some(bytes) if !bytes.is_empty() => bytes,
        _ => fallback_path.as_bytes(),
    };
    let digest = sha256(hash_input);
    let mut out = String::with_capacity(32);
    for byte in digest.iter().take(16) {
        out.push((b'a' + (byte >> 4)) as char);
        out.push((b'a' + (byte & 0x0f)) as char);
    }
    out
}

/// Resolve `__MSG_<key>__` placeholders against `_locales/<default_locale>/messages.json`,
/// falling back to `_locales/en/messages.json` with case-insensitive key lookup.
pub fn resolve_i18n_message(dir: &Path, manifest: &Value, raw: &str) -> String {
    if !raw.starts_with("__MSG_") || !raw.ends_with("__") || raw.len() <= 8 {
        return raw.to_string();
    }
    let msg_key = &raw[6..raw.len() - 2];
    let default_locale = manifest
        .get("default_locale")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| {
            !s.is_empty() && !s.contains('/') && !s.contains('\\') && !s.contains("..")
        })
        .unwrap_or("en");

    let mut candidates = vec![default_locale];
    if default_locale != "en" {
        candidates.push("en");
    }

    for locale in candidates {
        let messages_path = dir.join("_locales").join(locale).join("messages.json");
        let Ok(content) = fs::read_to_string(&messages_path) else {
            continue;
        };
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&content) else {
            continue;
        };
        if let Some(msg) = map
            .get(msg_key)
            .and_then(|v| v.get("message"))
            .and_then(Value::as_str)
        {
            return msg.to_string();
        }
        let lower = msg_key.to_lowercase();
        for (k, v) in &map {
            if k.to_lowercase() == lower {
                if let Some(msg) = v.get("message").and_then(Value::as_str) {
                    return msg.to_string();
                }
            }
        }
    }

    raw.to_string()
}

fn mime_for_icon_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("svg") => "image/svg+xml",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("png") | _ => "image/png",
    }
}

/// Read an extension icon inside `dir` (with path-traversal guard) and encode
/// it as a `data:image/...;base64,...` URL.
pub fn icon_data_url_for(dir: &Path, manifest: &Value) -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    if let Some(icons) = manifest.get("icons").and_then(Value::as_object) {
        for size in ["128", "48", "16"] {
            if let Some(rel) = icons.get(size).and_then(Value::as_str) {
                candidates.push(rel.to_string());
            }
        }
    }
    let action_icon = manifest
        .get("action")
        .or_else(|| manifest.get("browser_action"))
        .and_then(|a| a.get("default_icon"));
    match action_icon {
        Some(Value::String(rel)) => candidates.push(rel.clone()),
        Some(Value::Object(map)) => {
            for size in ["128", "48", "32", "16"] {
                if let Some(rel) = map.get(size).and_then(Value::as_str) {
                    candidates.push(rel.to_string());
                }
            }
            for v in map.values() {
                if let Some(rel) = v.as_str() {
                    candidates.push(rel.to_string());
                }
            }
        }
        _ => {}
    }

    let dir_canon = fs::canonicalize(dir).ok()?;
    for rel in candidates {
        let trimmed = rel.trim().trim_start_matches(['/', '\\']);
        if trimmed.is_empty() {
            continue;
        }
        let rel_path = Path::new(trimmed);
        if rel_path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
        {
            continue;
        }
        let candidate = dir.join(rel_path);
        let Ok(canon) = fs::canonicalize(&candidate) else {
            continue;
        };
        if !canon.starts_with(&dir_canon) || !canon.is_file() {
            continue;
        }
        let Ok(meta) = fs::metadata(&canon) else {
            continue;
        };
        if meta.len() > MAX_ICON_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(&canon) else {
            continue;
        };
        let mime = mime_for_icon_path(&canon);
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        return Some(format!("data:{mime};base64,{b64}"));
    }
    None
}

fn read_manifest_json(dir: &Path) -> CoreResult<Value> {
    let manifest_path = dir.join("manifest.json");
    if !manifest_path.is_file() {
        return Err(CoreError::InvalidPath(
            "No manifest.json found in extension folder".into(),
        ));
    }
    let raw = fs::read_to_string(&manifest_path)?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|_| CoreError::InvalidPath("manifest.json is not valid JSON".into()))?;
    if !parsed.is_object() {
        return Err(CoreError::InvalidPath(
            "manifest.json must be a JSON object".into(),
        ));
    }
    Ok(parsed)
}

fn validate_unpacked_manifest(manifest: &Value) -> CoreResult<()> {
    let has_mv = manifest
        .get("manifest_version")
        .and_then(Value::as_u64)
        .is_some();
    let has_name = manifest
        .get("name")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_mv || !has_name {
        return Err(CoreError::InvalidPath(
            "manifest.json is missing required fields (manifest_version, name)".into(),
        ));
    }
    Ok(())
}

/// Extract normalized extension metadata from `<dir>/manifest.json`.
pub fn describe_extension(dir: &Path, id: &str) -> CoreResult<ExtensionMetadata> {
    let manifest = read_manifest_json(dir)?;
    Ok(describe_extension_from_manifest(dir, id, manifest))
}

fn describe_extension_from_manifest(
    dir: &Path,
    id: &str,
    manifest: Value,
) -> ExtensionMetadata {
    let raw_name = manifest.get("name").and_then(Value::as_str).unwrap_or("");
    let resolved_name = if raw_name.trim().is_empty() {
        format!("Extension {}", &id[..8.min(id.len())])
    } else {
        resolve_i18n_message(dir, &manifest, raw_name)
    };

    let version = manifest
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("0.0.0")
        .to_string();

    let raw_desc = manifest
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let description = if raw_desc.is_empty() {
        String::new()
    } else {
        resolve_i18n_message(dir, &manifest, raw_desc)
    };

    let icon_data_url = icon_data_url_for(dir, &manifest);

    let popup_html = manifest
        .get("action")
        .and_then(|v| v.get("default_popup"))
        .and_then(Value::as_str)
        .or_else(|| {
            manifest
                .get("browser_action")
                .and_then(|v| v.get("default_popup"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            manifest
                .get("page_action")
                .and_then(|v| v.get("default_popup"))
                .and_then(Value::as_str)
        })
        .map(str::to_string);

    let options_page = manifest
        .get("options_ui")
        .and_then(|v| v.get("page"))
        .and_then(Value::as_str)
        .or_else(|| manifest.get("options_page").and_then(Value::as_str))
        .map(str::to_string);

    let mut content_script_matches = Vec::new();
    if let Some(scripts) = manifest.get("content_scripts").and_then(Value::as_array) {
        for cs in scripts {
            if let Some(matches) = cs.get("matches").and_then(Value::as_array) {
                for m in matches {
                    if let Some(pattern) = m.as_str() {
                        let pat = pattern.to_string();
                        if !content_script_matches.contains(&pat) {
                            content_script_matches.push(pat);
                        }
                    }
                }
            }
        }
    }

    ExtensionMetadata {
        name: resolved_name,
        version,
        description,
        icon_data_url,
        popup_html,
        options_page,
        content_script_matches,
        manifest,
    }
}

/// Unpack a CRX2/CRX3 buffer or raw ZIP archive into `out_dir`, staging via a
/// sibling temporary directory and rejecting zip-slip traversal or oversized archives.
pub fn unpack_crx_or_zip_to_dir(bytes: &[u8], out_dir: &Path) -> CoreResult<()> {
    let zip_slice = if bytes.starts_with(b"Cr24") {
        strip_crx_header(bytes)?
    } else if bytes.starts_with(b"PK\x03\x04") {
        bytes
    } else {
        return Err(CoreError::InvalidPath(
            "Downloaded file is not a valid CRX or ZIP archive".into(),
        ));
    };

    let mut archive = zip::ZipArchive::new(Cursor::new(zip_slice))
        .map_err(|e| CoreError::InvalidPath(format!("Invalid extension ZIP archive: {e}")))?;

    if archive.len() > MAX_UNPACK_ENTRIES {
        return Err(CoreError::InvalidPath(
            "Extension archive contains too many entries".into(),
        ));
    }

    let parent = out_dir.parent().ok_or_else(|| {
        CoreError::InvalidPath("Invalid extension output directory".into())
    })?;
    fs::create_dir_all(parent)?;
    let stage = tempfile::Builder::new()
        .prefix(".ext-unpack-")
        .tempdir_in(parent)?;

    let mut total_bytes: u64 = 0;
    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| CoreError::InvalidPath(format!("Corrupt archive entry: {e}")))?;
        let Some(enclosed) = entry.enclosed_name().map(PathBuf::from) else {
            return Err(CoreError::PathTraversal(
                "Extension archive contains unsafe path traversal entry".into(),
            ));
        };
        if enclosed.as_os_str().is_empty() {
            continue;
        }
        let target = stage.path().join(&enclosed);
        if entry.is_dir() {
            fs::create_dir_all(&target)?;
            continue;
        }
        if let Some(p) = target.parent() {
            fs::create_dir_all(p)?;
        }
        let mut buf = Vec::new();
        let read_limit = MAX_UNPACK_BYTES.saturating_sub(total_bytes).saturating_add(1);
        entry
            .by_ref()
            .take(read_limit)
            .read_to_end(&mut buf)?;
        total_bytes = total_bytes.saturating_add(buf.len() as u64);
        if total_bytes > MAX_UNPACK_BYTES {
            return Err(CoreError::InvalidPath(
                "Extension archive exceeds maximum uncompressed size".into(),
            ));
        }
        fs::write(&target, &buf)?;
    }

    let stage_path = stage.keep();
    if out_dir.exists() {
        fs::remove_dir_all(out_dir)?;
    }
    if let Err(err) = fs::rename(&stage_path, out_dir) {
        let _ = fs::remove_dir_all(&stage_path);
        return Err(CoreError::Io(err));
    }
    Ok(())
}

fn sanitize_chrome_version(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    if cleaned.is_empty() {
        DEFAULT_CHROME_VERSION.to_string()
    } else {
        cleaned
    }
}

fn parse_chrome_version_from_product(product: &str) -> Option<String> {
    product.split_whitespace().find_map(|tok| {
        tok.strip_prefix("Chrome/")
            .map(sanitize_chrome_version)
            .filter(|v| !v.is_empty())
    })
}

/// Download CRX bytes from Chrome Web Store's `update2/crx` endpoint via `/usr/bin/curl`.
pub fn download_crx_bytes(id: &str, chrome_version: &str) -> CoreResult<Vec<u8>> {
    if !is_valid_extension_id(id) {
        return Err(CoreError::InvalidPath("Invalid extension ID".into()));
    }
    let ver = sanitize_chrome_version(chrome_version);
    let url = format!(
        "https://clients2.google.com/service/update2/crx?response=redirect&prodversion={ver}&acceptformat=crx2,crx3&x=id%3D{id}%26uc"
    );
    let ua = format!(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{ver} Safari/537.36"
    );
    let out = Command::new("/usr/bin/curl")
        .args([
            "-fsSL",
            "--max-redirs",
            "5",
            "--max-time",
            "60",
            "--max-filesize",
            MAX_CRX_DOWNLOAD_BYTES,
            "--user-agent",
            &ua,
            &url,
        ])
        .output()
        .map_err(|e| CoreError::Internal(format!("Failed to run /usr/bin/curl: {e}")))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(CoreError::Internal(if stderr.is_empty() {
            format!("Failed to download extension CRX (curl exited with {})", out.status)
        } else {
            format!("Failed to download extension CRX: {stderr}")
        }));
    }
    if out.stdout.is_empty() {
        return Err(CoreError::InvalidPath(
            "Chrome Web Store returned no CRX data. Check the extension ID and availability.".into(),
        ));
    }
    Ok(out.stdout)
}

#[derive(Clone)]
pub struct ExtensionManager {
    browser_dir: PathBuf,
    records: Arc<Mutex<Option<Vec<BrowserExtensionRecord>>>>,
    op_lock: Arc<tokio::sync::Mutex<()>>,
}

impl ExtensionManager {
    pub fn from_env(data_parent_dir: &Path) -> Self {
        let browser_dir = std::env::var("CABINET_USER_DATA")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|d| PathBuf::from(d).join("Browser"))
            .unwrap_or_else(|| data_parent_dir.join(".cabinet-state").join("browser"));
        Self::new(browser_dir)
    }

    pub fn new(browser_dir: PathBuf) -> Self {
        Self {
            browser_dir,
            records: Arc::new(Mutex::new(None)),
            op_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn browser_dir(&self) -> &Path {
        &self.browser_dir
    }

    fn state_path(&self) -> PathBuf {
        self.browser_dir.join("extensions.json")
    }

    fn extensions_root(&self) -> PathBuf {
        self.browser_dir.join("Extensions")
    }

    fn load_records_from_disk(&self) -> Vec<BrowserExtensionRecord> {
        let path = self.state_path();
        let Ok(raw) = fs::read_to_string(&path) else {
            return Vec::new();
        };
        serde_json::from_str::<Vec<BrowserExtensionRecord>>(&raw).unwrap_or_default()
    }

    fn save_records_atomic(&self, records: &[BrowserExtensionRecord]) -> CoreResult<()> {
        fs::create_dir_all(&self.browser_dir)?;
        let path = self.state_path();
        let tmp = self.browser_dir.join("extensions.json.tmp");
        let body = serde_json::to_string_pretty(records)
            .map_err(|e| CoreError::Internal(format!("Serialize extensions: {e}")))?;
        fs::write(&tmp, body)?;
        fs::rename(&tmp, &path)?;
        Ok(())
    }

    fn snapshot_records(&self) -> Vec<BrowserExtensionRecord> {
        let mut guard = self.records.lock().unwrap();
        if let Some(ref cached) = *guard {
            return cached.clone();
        }
        let loaded = self.load_records_from_disk();
        *guard = Some(loaded.clone());
        loaded
    }

    fn commit_records(&self, next: Vec<BrowserExtensionRecord>) -> CoreResult<()> {
        self.save_records_atomic(&next)?;
        *self.records.lock().unwrap() = Some(next);
        Ok(())
    }

    pub fn list(&self) -> Vec<BrowserExtensionRecord> {
        self.snapshot_records()
    }

    pub async fn install(
        &self,
        id_or_url: &str,
        cdp: Option<&Arc<CdpPipeHandle>>,
    ) -> CoreResult<BrowserExtensionRecord> {
        let id = extract_extension_id(id_or_url).ok_or_else(|| {
            CoreError::InvalidPath("Invalid Chrome Web Store URL or extension ID".into())
        })?;

        let _op = self.op_lock.lock().await;
        let existing_records = self.snapshot_records();
        let existing = existing_records.iter().find(|r| r.id == id).cloned();

        let chrome_version = query_chrome_version_async(cdp).await;
        let id_dl = id.clone();
        let ver_dl = chrome_version.clone();
        let crx_bytes =
            tokio::task::spawn_blocking(move || download_crx_bytes(&id_dl, &ver_dl))
                .await
                .map_err(|e| CoreError::Internal(format!("Download task failed: {e}")))??;

        let out_dir = self.extensions_root().join(&id);
        let out_dir_unpack = out_dir.clone();
        tokio::task::spawn_blocking(move || unpack_crx_or_zip_to_dir(&crx_bytes, &out_dir_unpack))
            .await
            .map_err(|e| CoreError::Internal(format!("Unpack task failed: {e}")))??;

        let meta = describe_extension(&out_dir, &id)?;
        let out_dir_str = out_dir.to_string_lossy().into_owned();
        let existing_runtime_id = existing.as_ref().and_then(|r| r.runtime_id.clone());
        let pinned = existing.as_ref().map(|r| r.pinned).unwrap_or(false);

        if let Some(rid) = existing_runtime_id.as_deref() {
            uninstall_runtime_async(cdp, rid).await;
        }

        let runtime_id = if let Some(handle) = cdp {
            let pre_targets = snapshot_page_targets_async(handle).await;
            let pub_hosts = extension_publisher_hosts_from_dir(&out_dir, &meta.name);
            handle.arm_extension_onboarding_guard(
                &pre_targets,
                &HashSet::new(),
                &pub_hosts,
                None,
                Duration::from_secs(8),
            );
            let loaded_id = load_unpacked_async(handle, &out_dir_str).await?;
            if let Some(ref rid) = loaded_id {
                let mut rids = HashSet::new();
                rids.insert(rid.clone());
                handle.arm_extension_onboarding_guard(
                    &pre_targets,
                    &rids,
                    &pub_hosts,
                    None,
                    Duration::from_secs(8),
                );
            }
            sweep_new_extension_tabs_async(
                handle,
                &pre_targets,
                loaded_id.as_deref(),
                &pub_hosts,
                None,
            )
            .await;
            loaded_id
        } else {
            None
        };

        let record = BrowserExtensionRecord {
            id: id.clone(),
            name: meta.name,
            version: meta.version,
            path: out_dir_str,
            description: meta.description,
            icon_data_url: meta.icon_data_url,
            popup_html: meta.popup_html,
            options_page: meta.options_page,
            content_script_matches: meta.content_script_matches,
            enabled: true,
            pinned,
            runtime_id,
            unpacked: None,
        };

        let mut next = self.snapshot_records();
        if let Some(slot) = next.iter_mut().find(|r| r.id == id) {
            *slot = record.clone();
        } else {
            next.push(record.clone());
        }
        self.commit_records(next)?;
        Ok(record)
    }

    pub async fn install_unpacked(
        &self,
        raw_dir: &str,
        cdp: Option<&Arc<CdpPipeHandle>>,
    ) -> CoreResult<BrowserExtensionRecord> {
        let trimmed = raw_dir.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidPath("path is required".into()));
        }
        let dir_path = Path::new(trimmed);
        if !dir_path.is_dir() {
            return Err(CoreError::InvalidPath(
                "The selected path is not a folder".into(),
            ));
        }
        let canon_dir = fs::canonicalize(dir_path)?;
        let manifest = read_manifest_json(&canon_dir)?;
        validate_unpacked_manifest(&manifest)?;

        let _op = self.op_lock.lock().await;
        let canon_str = canon_dir.to_string_lossy().into_owned();
        let derived_id = derive_extension_id(&canon_dir, &manifest);
        let existing_records = self.snapshot_records();
        let existing_idx = existing_records
            .iter()
            .position(|entry| entry.id == derived_id || (entry.unpacked == Some(true) && entry.path == canon_str));
        let existing = existing_idx.map(|i| existing_records[i].clone());
        let mut id = existing
            .as_ref()
            .map(|r| r.id.clone())
            .unwrap_or(derived_id);
        let pinned = existing.as_ref().map(|r| r.pinned).unwrap_or(false);
        let existing_runtime_id = existing.as_ref().and_then(|r| r.runtime_id.clone());

        let meta = describe_extension_from_manifest(&canon_dir, &id, manifest);

        if let Some(rid) = existing_runtime_id.as_deref() {
            uninstall_runtime_async(cdp, rid).await;
        }

        let runtime_id = if let Some(handle) = cdp {
            let pre_targets = snapshot_page_targets_async(handle).await;
            let pub_hosts = extension_publisher_hosts_from_dir(&canon_dir, &meta.name);
            handle.arm_extension_onboarding_guard(
                &pre_targets,
                &HashSet::new(),
                &pub_hosts,
                None,
                Duration::from_secs(8),
            );
            let loaded_id = match load_unpacked_async(handle, &canon_str).await {
                Ok(rid) => rid,
                Err(err) => {
                    let msg = err.to_string().to_lowercase();
                    if existing_runtime_id.is_some()
                        && (msg.contains("already") || msg.contains("duplicate"))
                    {
                        existing_runtime_id.clone()
                    } else {
                        return Err(err);
                    }
                }
            };
            if let Some(ref rid) = loaded_id {
                id = rid.clone();
                let mut rids = HashSet::new();
                rids.insert(rid.clone());
                handle.arm_extension_onboarding_guard(
                    &pre_targets,
                    &rids,
                    &pub_hosts,
                    None,
                    Duration::from_secs(8),
                );
                sweep_new_extension_tabs_async(handle, &pre_targets, Some(rid), &pub_hosts, None)
                    .await;
            }
            loaded_id
        } else {
            None
        };

        let record = BrowserExtensionRecord {
            id: id.clone(),
            name: meta.name,
            version: meta.version,
            path: canon_str.clone(),
            description: meta.description,
            icon_data_url: meta.icon_data_url,
            popup_html: meta.popup_html,
            options_page: meta.options_page,
            content_script_matches: meta.content_script_matches,
            enabled: true,
            pinned,
            runtime_id,
            unpacked: Some(true),
        };

        let mut next = self.snapshot_records();
        let target_idx = existing.as_ref().and_then(|prev| {
            next.iter().position(|r| r.id == prev.id)
        }).or_else(|| next.iter().position(|r| r.id == id || (r.unpacked == Some(true) && r.path == canon_str)));
        if let Some(idx) = target_idx {
            next[idx] = record.clone();
        } else {
            next.push(record.clone());
        }
        self.commit_records(next)?;
        Ok(record)
    }

    pub async fn uninstall(
        &self,
        id: &str,
        cdp: Option<&Arc<CdpPipeHandle>>,
    ) -> CoreResult<()> {
        let _op = self.op_lock.lock().await;
        let records = self.snapshot_records();
        let rec = records
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;

        if let Some(rid) = rec.runtime_id.as_deref() {
            uninstall_runtime_async(cdp, rid).await;
        }

        // Only remove managed extension directories copied under <browser_dir>/Extensions/<id>.
        // User-selected unpacked folders (unpacked == Some(true)) are never deleted on disk.
        if rec.unpacked != Some(true) && is_valid_extension_id(&rec.id) {
            let managed_dir = self.extensions_root().join(&rec.id);
            if Path::new(&rec.path) == managed_dir && managed_dir.exists() {
                let _ = fs::remove_dir_all(&managed_dir);
            }
        }

        let mut next = self.snapshot_records();
        next.retain(|r| r.id != id);
        self.commit_records(next)?;
        Ok(())
    }

    pub async fn enable(
        &self,
        id: &str,
        cdp: Option<&Arc<CdpPipeHandle>>,
    ) -> CoreResult<BrowserExtensionRecord> {
        let _op = self.op_lock.lock().await;
        let records = self.snapshot_records();
        let mut rec = records
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;

        let dir = Path::new(&rec.path);
        if !dir.is_dir() {
            return Err(CoreError::NotFound(
                "The extension folder no longer exists".into(),
            ));
        }
        let meta = describe_extension(dir, &rec.id)?;
        rec.name = meta.name;
        rec.version = meta.version;
        rec.description = meta.description;
        rec.icon_data_url = meta.icon_data_url;
        rec.popup_html = meta.popup_html;
        rec.options_page = meta.options_page;
        rec.content_script_matches = meta.content_script_matches;
        rec.enabled = true;

        rec.runtime_id = if let Some(handle) = cdp {
            let pre_targets = snapshot_page_targets_async(handle).await;
            let pub_hosts = extension_publisher_hosts_from_dir(dir, &rec.name);
            handle.arm_extension_onboarding_guard(
                &pre_targets,
                &HashSet::new(),
                &pub_hosts,
                None,
                Duration::from_secs(8),
            );
            let loaded_id = load_unpacked_async(handle, &rec.path).await?;
            if let Some(ref rid) = loaded_id {
                let mut rids = HashSet::new();
                rids.insert(rid.clone());
                handle.arm_extension_onboarding_guard(
                    &pre_targets,
                    &rids,
                    &pub_hosts,
                    None,
                    Duration::from_secs(8),
                );
            }
            sweep_new_extension_tabs_async(
                handle,
                &pre_targets,
                loaded_id.as_deref(),
                &pub_hosts,
                None,
            )
            .await;
            loaded_id
        } else {
            None
        };

        let mut next = self.snapshot_records();
        let slot = next
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;
        *slot = rec.clone();
        self.commit_records(next)?;
        Ok(rec)
    }

    pub async fn disable(
        &self,
        id: &str,
        cdp: Option<&Arc<CdpPipeHandle>>,
    ) -> CoreResult<BrowserExtensionRecord> {
        let _op = self.op_lock.lock().await;
        let records = self.snapshot_records();
        let mut rec = records
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;

        if let Some(rid) = rec.runtime_id.as_deref() {
            uninstall_runtime_async(cdp, rid).await;
        }
        rec.enabled = false;
        rec.runtime_id = None;

        let mut next = self.snapshot_records();
        let slot = next
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;
        *slot = rec.clone();
        self.commit_records(next)?;
        Ok(rec)
    }

    pub async fn reload(
        &self,
        id: &str,
        cdp: Option<&Arc<CdpPipeHandle>>,
    ) -> CoreResult<BrowserExtensionRecord> {
        let _op = self.op_lock.lock().await;
        let records = self.snapshot_records();
        let mut rec = records
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;

        let dir = Path::new(&rec.path);
        if !dir.is_dir() {
            return Err(CoreError::NotFound(
                "The extension folder no longer exists".into(),
            ));
        }
        let manifest = read_manifest_json(dir)?;
        if rec.unpacked == Some(true) {
            validate_unpacked_manifest(&manifest)?;
        }

        let mut next_id = if rec.unpacked == Some(true) {
            derive_extension_id(dir, &manifest)
        } else {
            rec.id.clone()
        };
        let meta = describe_extension_from_manifest(dir, &next_id, manifest);
        rec.name = meta.name;
        rec.version = meta.version;
        rec.description = meta.description;
        rec.icon_data_url = meta.icon_data_url;
        rec.popup_html = meta.popup_html;
        rec.options_page = meta.options_page;
        rec.content_script_matches = meta.content_script_matches;

        if let Some(rid) = rec.runtime_id.as_deref() {
            uninstall_runtime_async(cdp, rid).await;
        }

        rec.runtime_id = if rec.enabled {
            if let Some(handle) = cdp {
                let pre_targets = snapshot_page_targets_async(handle).await;
                let pub_hosts =
                    extension_publisher_hosts_from_dir(Path::new(&rec.path), &rec.name);
                handle.arm_extension_onboarding_guard(
                    &pre_targets,
                    &HashSet::new(),
                    &pub_hosts,
                    None,
                    Duration::from_secs(8),
                );
                let loaded_id = match load_unpacked_async(handle, &rec.path).await {
                    Ok(rid) => rid,
                    Err(err) => {
                        let msg = err.to_string().to_lowercase();
                        if msg.contains("already") || msg.contains("duplicate") {
                            uninstall_runtime_async(Some(handle), &rec.id).await;
                            load_unpacked_async(handle, &rec.path).await?
                        } else {
                            return Err(err);
                        }
                    }
                };
                if let Some(ref rid) = loaded_id {
                    next_id = rid.clone();
                    let mut rids = HashSet::new();
                    rids.insert(rid.clone());
                    handle.arm_extension_onboarding_guard(
                        &pre_targets,
                        &rids,
                        &pub_hosts,
                        None,
                        Duration::from_secs(8),
                    );
                    sweep_new_extension_tabs_async(
                        handle,
                        &pre_targets,
                        Some(rid),
                        &pub_hosts,
                        None,
                    )
                    .await;
                }
                loaded_id
            } else {
                None
            }
        } else {
            None
        };

        rec.id = next_id;

        let mut next = self.snapshot_records();
        let pos = next
            .iter()
            .position(|r| r.id == id)
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;
        next[pos] = rec.clone();
        self.commit_records(next)?;
        Ok(rec)
    }

    pub fn set_pinned(&self, id: &str, pinned: bool) -> CoreResult<BrowserExtensionRecord> {
        let mut records = self.snapshot_records();
        let slot = records
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or_else(|| CoreError::NotFound(format!("Extension not found: {id}")))?;
        slot.pinned = pinned;
        let updated = slot.clone();
        self.commit_records(records)?;
        Ok(updated)
    }

    /// Re-load every enabled extension right after Chromium starts (CDP
    /// `Extensions.loadUnpacked` registrations do not persist across browser exits).
    /// Closes only newly created onboarding tabs attributable to a loaded extension.
    pub fn apply_all_blocking(&self, cdp: &CdpPipeHandle) -> usize {
        self.apply_all_blocking_with_origin(cdp, None)
    }

    /// Same as [`apply_all_blocking`], additionally protecting `protected_origin`
    /// (the Cabinet host shell origin) from ever being treated as an onboarding tab.
    pub fn apply_all_blocking_with_origin(
        &self,
        cdp: &CdpPipeHandle,
        protected_origin: Option<&str>,
    ) -> usize {
        if cdp.is_closed() {
            return 0;
        }
        let mut records = self.load_records_from_disk();
        if records.is_empty() {
            *self.records.lock().unwrap() = Some(records);
            return 0;
        }

        let pre_targets = snapshot_page_targets_blocking(cdp);
        let prev_active = cdp.active_target_id_snapshot();
        let mut pre_publisher_hosts = HashSet::new();
        for rec in &records {
            if rec.enabled && Path::new(&rec.path).is_dir() {
                pre_publisher_hosts.extend(extension_publisher_hosts_from_dir(
                    Path::new(&rec.path),
                    &rec.name,
                ));
            }
        }
        cdp.arm_extension_onboarding_guard(
            &pre_targets,
            &HashSet::new(),
            &pre_publisher_hosts,
            protected_origin,
            Duration::from_secs(8),
        );
        let mut loaded_runtime_ids = HashSet::new();
        let mut loaded_publisher_hosts = HashSet::new();

        for rec in &mut records {
            if !rec.enabled {
                rec.runtime_id = None;
                continue;
            }
            if !Path::new(&rec.path).is_dir() {
                warn!(id = %rec.id, path = %rec.path, "extension directory missing on disk; skipping");
                rec.runtime_id = None;
                continue;
            }
            match cdp.send_blocking(
                "Extensions.loadUnpacked",
                Some(json!({ "path": rec.path })),
                Duration::from_secs(10),
            ) {
                Ok(val) => {
                    let rid = val
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    if let Some(ref loaded_rid) = rid {
                        loaded_runtime_ids.insert(loaded_rid.clone());
                        loaded_publisher_hosts.extend(extension_publisher_hosts_from_dir(
                            Path::new(&rec.path),
                            &rec.name,
                        ));
                    }
                    rec.runtime_id = rid;
                }
                Err(err) => {
                    warn!(id = %rec.id, error = %err, "failed to load extension on launch");
                    rec.runtime_id = None;
                }
            }
        }

        if let Err(err) = self.commit_records(records) {
            warn!(error = %err, "failed to persist extension runtime IDs after launch");
        }

        let loaded_count = loaded_runtime_ids.len();
        if loaded_count > 0 && !cdp.is_closed() {
            cdp.arm_extension_onboarding_guard(
                &pre_targets,
                &loaded_runtime_ids,
                &loaded_publisher_hosts,
                protected_origin,
                Duration::from_secs(8),
            );
            let mut closed_any = false;
            for delay_ms in [250u64, 500, 1000, 1750] {
                if cdp.is_closed() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(delay_ms));
                let closed_this_pass = sweep_new_extension_tabs_blocking(
                    cdp,
                    &pre_targets,
                    &loaded_runtime_ids,
                    &loaded_publisher_hosts,
                    protected_origin,
                );
                if closed_this_pass {
                    closed_any = true;
                    restore_focus_blocking(cdp, prev_active.as_deref(), &pre_targets);
                }
            }
            if closed_any && !cdp.is_closed() {
                restore_focus_blocking(cdp, prev_active.as_deref(), &pre_targets);
            }
        }

        loaded_count
    }
}

async fn query_chrome_version_async(cdp: Option<&Arc<CdpPipeHandle>>) -> String {
    let Some(handle) = cdp else {
        return DEFAULT_CHROME_VERSION.to_string();
    };
    if handle.is_closed() {
        return DEFAULT_CHROME_VERSION.to_string();
    }
    match handle.send("Browser.getVersion", None, None).await {
        Ok(val) => val
            .get("product")
            .and_then(Value::as_str)
            .and_then(parse_chrome_version_from_product)
            .unwrap_or_else(|| DEFAULT_CHROME_VERSION.to_string()),
        Err(_) => DEFAULT_CHROME_VERSION.to_string(),
    }
}

async fn load_unpacked_async(
    cdp: &CdpPipeHandle,
    extension_dir: &str,
) -> CoreResult<Option<String>> {
    let res = cdp
        .send(
            "Extensions.loadUnpacked",
            Some(json!({ "path": extension_dir })),
            None,
        )
        .await?;
    Ok(res.get("id").and_then(Value::as_str).map(str::to_string))
}

async fn uninstall_runtime_async(cdp: Option<&Arc<CdpPipeHandle>>, runtime_id: &str) {
    let Some(handle) = cdp else {
        return;
    };
    if handle.is_closed() {
        return;
    }
    let _ = handle
        .send(
            "Extensions.uninstall",
            Some(json!({ "id": runtime_id })),
            None,
        )
        .await;
}

async fn snapshot_page_targets_async(cdp: &CdpPipeHandle) -> HashSet<String> {
    let Ok(res) = cdp.send("Target.getTargets", None, None).await else {
        return HashSet::new();
    };
    collect_page_target_ids(&res)
}

fn snapshot_page_targets_blocking(cdp: &CdpPipeHandle) -> HashSet<String> {
    let Ok(res) = cdp.send_blocking("Target.getTargets", None, Duration::from_secs(3)) else {
        return HashSet::new();
    };
    collect_page_target_ids(&res)
}

fn collect_page_target_ids(targets_res: &Value) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Some(infos) = targets_res.get("targetInfos").and_then(Value::as_array) else {
        return ids;
    };
    for info in infos {
        if info.get("type").and_then(Value::as_str) == Some("page") {
            if let Some(tid) = info.get("targetId").and_then(Value::as_str) {
                ids.insert(tid.to_string());
            }
        }
    }
    ids
}

/// Returns true for `chrome-extension://` tabs and well-known HTTP(S) onboarding
/// URLs opened by extensions on startup (when `onInstalled("install")` fires).
pub fn is_extension_onboarding_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.starts_with("chrome-extension://") {
        return true;
    }
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else {
        return false;
    };
    let Some(slash_idx) = rest.find('/') else {
        return false;
    };
    let path_and_query = &rest[slash_idx..];
    let path = path_and_query
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    const ONBOARDING_PATH_SEGMENTS: &[&str] = &[
        "/extension-installed",
        "/extension_installed",
        "/extension-welcome",
        "/installed",
        "/install",
        "/welcome",
        "/onboarding",
        "/onboard",
        "/get-started",
        "/getting-started",
        "/thank-you",
        "/thanks",
    ];
    ONBOARDING_PATH_SEGMENTS
        .iter()
        .any(|needle| path.contains(needle))
}

pub(crate) fn is_extension_onboarding_title(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    const ONBOARDING_TITLE_PHRASES: &[&str] = &[
        "welcome to",
        "extension installed",
        "thanks for installing",
        "thank you for installing",
        "getting started",
    ];
    ONBOARDING_TITLE_PHRASES
        .iter()
        .any(|needle| lower.contains(needle))
}

pub(crate) fn matches_extension_onboarding_target(
    url: &str,
    title: &str,
    loaded_runtime_ids: &HashSet<String>,
    publisher_hosts: &HashSet<String>,
    protected_origin: Option<&str>,
) -> bool {
    if protected_origin.is_some_and(|origin| url.starts_with(origin)) {
        return false;
    }
    if loaded_runtime_ids
        .iter()
        .any(|rid| url.starts_with(&format!("chrome-extension://{rid}/")))
    {
        return true;
    }
    !publisher_hosts.is_empty()
        && extract_normalized_http_host(url)
            .is_some_and(|h| host_matches_publisher_hosts(&h, publisher_hosts))
        && (is_extension_onboarding_url(url) || is_extension_onboarding_title(title))
}

const GENERIC_HOMEPAGE_HOSTS: &[&str] = &[
    "chrome.google.com",
    "chromewebstore.google.com",
    "github.com",
    "gitlab.com",
    "google.com",
    "mozilla.org",
    "addons.mozilla.org",
    "microsoft.com",
    "microsoftedge.microsoft.com",
];

pub(crate) fn extract_normalized_http_host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let rest = if trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("https://") {
        &trimmed[8..]
    } else if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("http://") {
        &trimmed[7..]
    } else {
        return None;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = host_port
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() || host.contains('*') || !host.contains('.') {
        return None;
    }
    Some(host.strip_prefix("www.").unwrap_or(&host).to_string())
}

fn primary_domain_label(host: &str) -> &str {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() >= 3 {
        let tld = parts[parts.len() - 1];
        let sld = parts[parts.len() - 2];
        if tld.len() == 2 && matches!(sld, "co" | "com" | "org" | "net" | "gov" | "ac") {
            return parts[parts.len() - 3];
        }
    }
    if parts.len() >= 2 {
        parts[parts.len() - 2]
    } else {
        parts[0]
    }
}

pub(crate) fn host_matches_publisher_hosts(host: &str, publisher_hosts: &HashSet<String>) -> bool {
    publisher_hosts
        .iter()
        .any(|p| host == p.as_str() || host.ends_with(&format!(".{p}")))
}

/// Extract specific, non-wildcard publisher hosts declared in an extension's
/// `manifest.json` so service-worker-opened onboarding tabs (which lack an
/// `openerId` in Chromium's `Target.getTargets`) can be attributed accurately
/// without closing unrelated human `/welcome` or `/thank-you` tabs.
pub fn extract_extension_publisher_hosts(manifest: &Value, name: &str) -> HashSet<String> {
    let mut hosts = HashSet::new();

    if let Some(hp) = manifest.get("homepage_url").and_then(Value::as_str) {
        if let Some(host) = extract_normalized_http_host(hp) {
            if !GENERIC_HOMEPAGE_HOSTS
                .iter()
                .any(|g| host == *g || host.ends_with(&format!(".{g}")))
            {
                hosts.insert(host);
            }
        }
    }

    if let Some(matches) = manifest
        .get("externally_connectable")
        .and_then(|ec| ec.get("matches"))
        .and_then(Value::as_array)
    {
        for entry in matches.iter().filter_map(Value::as_str) {
            let candidate = entry.replace("://*.", "://");
            if let Some(host) = extract_normalized_http_host(&candidate) {
                hosts.insert(host);
            }
        }
    }

    let mut name_tokens = HashSet::new();
    for source in [
        Some(name),
        manifest.get("name").and_then(Value::as_str),
        manifest.get("short_name").and_then(Value::as_str),
    ]
    .into_iter()
    .flatten()
    {
        // Only inspect the product name before any subtitle separator
        // (e.g. "Wikiwand: Wikipedia Modernized" -> "Wikiwand", never "wikipedia").
        let brand = source
            .split([':', '-', '—', '–', '|', '('])
            .next()
            .unwrap_or(source);
        for tok in brand.split(|c: char| !c.is_ascii_alphanumeric()) {
            let lower = tok.to_ascii_lowercase();
            if lower.len() >= 4 {
                name_tokens.insert(lower);
            }
        }
    }

    let mut check_pattern = |pattern: &str| {
        let trimmed = pattern.trim();
        let normalized = if let Some(rest) = trimmed.strip_prefix("*://*.") {
            format!("https://{rest}")
        } else if let Some(rest) = trimmed.strip_prefix("*://") {
            format!("https://{rest}")
        } else if let Some(rest) = trimmed.strip_prefix("https://*.") {
            format!("https://{rest}")
        } else if let Some(rest) = trimmed.strip_prefix("http://*.") {
            format!("http://{rest}")
        } else {
            trimmed.to_string()
        };
        if let Some(host) = extract_normalized_http_host(&normalized) {
            let label = primary_domain_label(&host);
            if label.len() >= 4 && name_tokens.contains(label) {
                hosts.insert(host);
            }
        }
    };

    for key in ["host_permissions", "permissions"] {
        if let Some(arr) = manifest.get(key).and_then(Value::as_array) {
            for entry in arr.iter().filter_map(Value::as_str) {
                check_pattern(entry);
            }
        }
    }
    if let Some(scripts) = manifest.get("content_scripts").and_then(Value::as_array) {
        for script in scripts {
            if let Some(matches) = script.get("matches").and_then(Value::as_array) {
                for entry in matches.iter().filter_map(Value::as_str) {
                    check_pattern(entry);
                }
            }
        }
    }

    hosts
}

fn extension_publisher_hosts_from_dir(dir: &Path, name: &str) -> HashSet<String> {
    let Ok(manifest) = read_manifest_json(dir) else {
        return HashSet::new();
    };
    extract_extension_publisher_hosts(&manifest, name)
}

/// Select newly opened `page` targets that are **provably owned** by one of
/// the loaded extensions (`loaded_runtime_ids`).
///
/// Attribution rules:
/// - Must have `type == "page"` and not be in `pre_existing_page_ids`.
/// - Must never match `protected_origin` (the Cabinet host shell origin).
/// - Must either navigate to `chrome-extension://<rid>/...` for a loaded `rid`,
///   carry an `openerId` pointing to a live target belonging to one of those
///   loaded extensions (e.g. its `service_worker`, `background_page`, or `page`),
///   or open an onboarding URL matching a manifest-declared publisher host.
/// - Ambiguous external HTTP(S) tabs without attributable extension ownership
///   are ALWAYS left open, even if their path ends in `/welcome` or `/thank-you`.
/// - Never closes the last remaining `page` target.
pub fn select_attributable_extension_onboarding_targets(
    target_infos: &[Value],
    pre_existing_page_ids: &HashSet<String>,
    loaded_runtime_ids: &HashSet<String>,
    protected_origin: Option<&str>,
) -> Vec<String> {
    let empty_hosts = HashSet::new();
    select_attributable_extension_onboarding_targets_with_hosts(
        target_infos,
        pre_existing_page_ids,
        loaded_runtime_ids,
        &empty_hosts,
        protected_origin,
    )
}

pub fn select_attributable_extension_onboarding_targets_with_hosts(
    target_infos: &[Value],
    pre_existing_page_ids: &HashSet<String>,
    loaded_runtime_ids: &HashSet<String>,
    loaded_publisher_hosts: &HashSet<String>,
    protected_origin: Option<&str>,
) -> Vec<String> {
    if loaded_runtime_ids.is_empty() {
        return Vec::new();
    }
    let prefixes: Vec<String> = loaded_runtime_ids
        .iter()
        .map(|rid| format!("chrome-extension://{rid}/"))
        .collect();
    let is_loaded_ext_url = |url: &str| prefixes.iter().any(|p| url.starts_with(p));

    let loaded_ext_target_ids: HashSet<&str> = target_infos
        .iter()
        .filter_map(|info| {
            let url = info.get("url").and_then(Value::as_str).unwrap_or("");
            if is_loaded_ext_url(url) {
                info.get("targetId").and_then(Value::as_str)
            } else {
                None
            }
        })
        .collect();

    let mut remaining_pages = target_infos
        .iter()
        .filter(|info| info.get("type").and_then(Value::as_str) == Some("page"))
        .count();

    let mut to_close = Vec::new();
    for info in target_infos {
        if remaining_pages <= 1 {
            break;
        }
        if info.get("type").and_then(Value::as_str) != Some("page") {
            continue;
        }
        let Some(tid) = info.get("targetId").and_then(Value::as_str) else {
            continue;
        };
        if pre_existing_page_ids.contains(tid) {
            continue;
        }
        let url = info.get("url").and_then(Value::as_str).unwrap_or("");
        let title = info.get("title").and_then(Value::as_str).unwrap_or("");
        if protected_origin.is_some_and(|origin| url.starts_with(origin)) {
            continue;
        }
        let owned_by_opener = info
            .get("openerId")
            .and_then(Value::as_str)
            .is_some_and(|opener| loaded_ext_target_ids.contains(opener));
        let owned_by_match = matches_extension_onboarding_target(
            url,
            title,
            loaded_runtime_ids,
            loaded_publisher_hosts,
            protected_origin,
        );
        if owned_by_opener || owned_by_match {
            to_close.push(tid.to_string());
            remaining_pages = remaining_pages.saturating_sub(1);
        }
    }
    to_close
}

fn restore_focus_blocking(
    cdp: &CdpPipeHandle,
    prev_active: Option<&str>,
    pre_existing_pages: &HashSet<String>,
) {
    let target = prev_active
        .filter(|tid| pre_existing_pages.contains(*tid))
        .or_else(|| pre_existing_pages.iter().next().map(String::as_str));
    if let Some(tid) = target {
        let _ = cdp.send_blocking(
            "Target.activateTarget",
            Some(json!({ "targetId": tid })),
            Duration::from_secs(2),
        );
    }
}

async fn sweep_new_extension_tabs_async(
    cdp: &CdpPipeHandle,
    pre_existing: &HashSet<String>,
    runtime_id: Option<&str>,
    publisher_hosts: &HashSet<String>,
    protected_origin: Option<&str>,
) {
    let Some(rid) = runtime_id else {
        return;
    };
    tokio::time::sleep(Duration::from_millis(600)).await;
    if cdp.is_closed() {
        return;
    }
    let Ok(res) = cdp.send("Target.getTargets", None, None).await else {
        return;
    };
    let Some(infos) = res.get("targetInfos").and_then(Value::as_array) else {
        return;
    };
    let mut loaded_ids = HashSet::new();
    loaded_ids.insert(rid.to_string());
    let prev_active = cdp.active_target_id_snapshot();
    let to_close = select_attributable_extension_onboarding_targets_with_hosts(
        infos,
        pre_existing,
        &loaded_ids,
        publisher_hosts,
        protected_origin,
    );
    let mut closed_any = false;
    for tid in to_close {
        if cdp
            .send("Target.closeTarget", Some(json!({ "targetId": tid })), None)
            .await
            .is_ok()
        {
            closed_any = true;
        }
    }
    if closed_any && !cdp.is_closed() {
        let restore_target = prev_active
            .as_deref()
            .filter(|tid| pre_existing.contains(*tid))
            .or_else(|| pre_existing.iter().next().map(String::as_str));
        if let Some(tid) = restore_target {
            let _ = cdp
                .send("Target.activateTarget", Some(json!({ "targetId": tid })), None)
                .await;
        }
    }
}

fn sweep_new_extension_tabs_blocking(
    cdp: &CdpPipeHandle,
    pre_existing: &HashSet<String>,
    loaded_runtime_ids: &HashSet<String>,
    loaded_publisher_hosts: &HashSet<String>,
    protected_origin: Option<&str>,
) -> bool {
    let Ok(res) = cdp.send_blocking("Target.getTargets", None, Duration::from_secs(3)) else {
        return false;
    };
    let Some(infos) = res.get("targetInfos").and_then(Value::as_array) else {
        return false;
    };
    let to_close = select_attributable_extension_onboarding_targets_with_hosts(
        infos,
        pre_existing,
        loaded_runtime_ids,
        loaded_publisher_hosts,
        protected_origin,
    );
    let mut closed_any = false;
    for tid in to_close {
        if cdp
            .send_blocking(
                "Target.closeTarget",
                Some(json!({ "targetId": tid })),
                Duration::from_secs(3),
            )
            .is_ok()
        {
            closed_any = true;
        }
    }
    closed_any
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::tempdir;
    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    // 1x1 transparent PNG
    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    fn build_zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut cursor);
            let options = SimpleFileOptions::default();
            for (name, data) in entries {
                writer.start_file(name, options).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn extract_extension_id_handles_urls_and_raw_ids() {
        let ublock = "cjpalhdlnbpafiamejdnhcphjbkeiagm";
        assert_eq!(extract_extension_id(ublock).as_deref(), Some(ublock));
        assert_eq!(
            extract_extension_id(
                "https://chromewebstore.google.com/detail/ublock-origin/cjpalhdlnbpafiamejdnhcphjbkeiagm?hl=en"
            )
            .as_deref(),
            Some(ublock)
        );
        assert_eq!(
            extract_extension_id(
                "https://chrome.google.com/webstore/detail/foo/cjpalhdlnbpafiamejdnhcphjbkeiagm"
            )
            .as_deref(),
            Some(ublock)
        );
        assert_eq!(extract_extension_id("not-an-id"), None);
        assert_eq!(extract_extension_id("zzz_0123456789_not_a_to_p_32chars"), None);
    }

    #[test]
    fn derive_extension_id_matches_key_and_path_deterministically() {
        let dir = Path::new("/tmp/sample-ext");
        let manifest_with_key = json!({
            "manifest_version": 3,
            "name": "Keyed",
            "key": base64::engine::general_purpose::STANDARD.encode(b"cabinet-test-public-key")
        });
        let id1 = derive_extension_id(dir, &manifest_with_key);
        let id2 = derive_extension_id(Path::new("/tmp/other-dir"), &manifest_with_key);
        assert_eq!(id1.len(), 32);
        assert!(id1.bytes().all(|b| (b'a'..=b'p').contains(&b)));
        assert_eq!(id1, id2, "key-based ID must be independent of directory path");

        let unkeyed = json!({ "manifest_version": 3, "name": "Unkeyed" });
        let path_id_a = derive_extension_id(Path::new("/tmp/ext-a"), &unkeyed);
        let path_id_b = derive_extension_id(Path::new("/tmp/ext-b"), &unkeyed);
        assert_ne!(path_id_a, path_id_b);
        assert!(path_id_a.bytes().all(|b| (b'a'..=b'p').contains(&b)));
    }

    #[test]
    fn resolve_i18n_and_icon_data_url_enforce_bounds_and_locales() {
        let tmp = tempdir().unwrap();
        let ext_dir = tmp.path().join("ext");
        fs::create_dir_all(ext_dir.join("_locales/en")).unwrap();
        fs::create_dir_all(ext_dir.join("icons")).unwrap();
        fs::write(
            ext_dir.join("_locales/en/messages.json"),
            r#"{"appName": {"message": "Localized Name"}}"#,
        )
        .unwrap();
        fs::write(ext_dir.join("icons/icon.png"), TINY_PNG).unwrap();
        let outside_secret = tmp.path().join("secret.png");
        fs::write(&outside_secret, TINY_PNG).unwrap();

        let manifest = json!({
            "manifest_version": 3,
            "default_locale": "fr",
            "name": "__MSG_appname__",
            "icons": { "48": "icons/icon.png" }
        });
        // Case-insensitive lookup + fallback from missing fr locale to en
        assert_eq!(
            resolve_i18n_message(&ext_dir, &manifest, "__MSG_appname__"),
            "Localized Name"
        );
        assert_eq!(
            resolve_i18n_message(&ext_dir, &manifest, "__MSG_missingKey__"),
            "__MSG_missingKey__"
        );
        let icon = icon_data_url_for(&ext_dir, &manifest).unwrap();
        assert!(icon.starts_with("data:image/png;base64,"));

        let traversal_manifest = json!({
            "icons": { "128": "../secret.png" }
        });
        assert_eq!(icon_data_url_for(&ext_dir, &traversal_manifest), None);
    }

    #[test]
    fn unpack_crx3_and_raw_zip_and_reject_zip_slip() {
        let tmp = tempdir().unwrap();
        let zip_bytes = build_zip_bytes(&[
            ("manifest.json", br#"{"manifest_version":3,"name":"ZipExt","version":"1.0"}"#),
            ("bg/worker.js", b"console.log('ok');"),
        ]);

        // Raw ZIP unpack
        let raw_out = tmp.path().join("raw");
        unpack_crx_or_zip_to_dir(&zip_bytes, &raw_out).unwrap();
        assert!(raw_out.join("manifest.json").is_file());
        assert!(raw_out.join("bg/worker.js").is_file());

        // CRX3 header + ZIP unpack
        let mut crx3 = Vec::new();
        crx3.extend_from_slice(b"Cr24");
        crx3.extend_from_slice(&3u32.to_le_bytes());
        crx3.extend_from_slice(&4u32.to_le_bytes());
        crx3.extend_from_slice(&[1, 2, 3, 4]);
        crx3.extend_from_slice(&zip_bytes);
        let crx_out = tmp.path().join("crx3");
        unpack_crx_or_zip_to_dir(&crx3, &crx_out).unwrap();
        assert!(crx_out.join("manifest.json").is_file());

        // Zip-slip traversal must fail
        let evil_zip = build_zip_bytes(&[("../evil.txt", b"pwned")]);
        let evil_out = tmp.path().join("evil");
        let err = unpack_crx_or_zip_to_dir(&evil_zip, &evil_out).unwrap_err();
        assert!(matches!(err, CoreError::PathTraversal(_)));
        assert!(!tmp.path().join("evil.txt").exists());

        // Corrupt bytes must fail
        let bad = unpack_crx_or_zip_to_dir(b"not-a-crx", &tmp.path().join("bad"));
        assert!(bad.is_err());
    }

    #[tokio::test]
    async fn extension_manager_unpacked_lifecycle_persists_and_preserves_source() {
        let tmp = tempdir().unwrap();
        let browser_dir = tmp.path().join("browser");
        let ext_dir = tmp.path().join("my-unpacked-ext");
        fs::create_dir_all(ext_dir.join("_locales/en")).unwrap();
        fs::write(
            ext_dir.join("_locales/en/messages.json"),
            r#"{"extTitle":{"message":"Cabinet Clip"}}"#,
        )
        .unwrap();
        fs::write(ext_dir.join("icon.png"), TINY_PNG).unwrap();
        fs::write(
            ext_dir.join("manifest.json"),
            json!({
                "manifest_version": 3,
                "name": "__MSG_extTitle__",
                "version": "1.0.0",
                "description": "Test description",
                "icons": { "128": "icon.png" },
                "action": { "default_popup": "popup.html" },
                "options_ui": { "page": "options.html" },
                "content_scripts": [{ "matches": ["https://*.example.com/*"], "js": ["cs.js"] }]
            })
            .to_string(),
        )
        .unwrap();

        let mgr = ExtensionManager::new(browser_dir.clone());
        assert!(mgr.list().is_empty());

        let rec = mgr
            .install_unpacked(&ext_dir.to_string_lossy(), None)
            .await
            .unwrap();
        assert_eq!(rec.name, "Cabinet Clip");
        assert_eq!(rec.version, "1.0.0");
        assert_eq!(rec.unpacked, Some(true));
        assert!(rec.enabled);
        assert!(!rec.pinned);
        assert!(rec.icon_data_url.as_deref().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(rec.popup_html.as_deref(), Some("popup.html"));
        assert_eq!(rec.options_page.as_deref(), Some("options.html"));
        assert_eq!(rec.content_script_matches, vec!["https://*.example.com/*"]);

        let pinned = mgr.set_pinned(&rec.id, true).unwrap();
        assert!(pinned.pinned);

        let disabled = mgr.disable(&rec.id, None).await.unwrap();
        assert!(!disabled.enabled);

        let enabled = mgr.enable(&rec.id, None).await.unwrap();
        assert!(enabled.enabled);

        // Update manifest version + add key to test reload metadata & ID update
        let new_key = base64::engine::general_purpose::STANDARD.encode(b"new-key-bytes");
        fs::write(
            ext_dir.join("manifest.json"),
            json!({
                "manifest_version": 3,
                "name": "__MSG_extTitle__",
                "version": "2.0.0",
                "key": new_key
            })
            .to_string(),
        )
        .unwrap();
        let reloaded = mgr.reload(&rec.id, None).await.unwrap();
        assert_eq!(reloaded.version, "2.0.0");
        assert_ne!(reloaded.id, rec.id);
        assert!(reloaded.pinned);

        // Fresh ExtensionManager reads extensions.json back from disk
        let mgr_restarted = ExtensionManager::new(browser_dir);
        let persisted = mgr_restarted.list();
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].id, reloaded.id);
        assert_eq!(persisted[0].version, "2.0.0");

        // Uninstall must drop registration without deleting user's unpacked folder
        mgr_restarted.uninstall(&reloaded.id, None).await.unwrap();
        assert!(mgr_restarted.list().is_empty());
        assert!(ext_dir.join("manifest.json").is_file());
    }

    #[test]
    fn identifies_extension_onboarding_urls() {
        assert!(is_extension_onboarding_url("chrome-extension://abcdefgh/welcome.html"));
        assert!(is_extension_onboarding_url("https://www.wikiwand.com/extension-installed"));
        assert!(is_extension_onboarding_url("https://example.com/Welcome?src=crx#top"));
        assert!(is_extension_onboarding_url("http://localhost:8080/onboarding/step1"));
        assert!(is_extension_onboarding_url("https://example.org/thank-you"));
        assert!(!is_extension_onboarding_url("https://github.com/org/repo"));
        assert!(!is_extension_onboarding_url("about:blank"));
        assert!(!is_extension_onboarding_url("http://127.0.0.1:52658/#/tasks"));
    }

    #[cfg(unix)]
    fn spawn_mock_cdp_pipe<F>(handler: F) -> (Arc<CdpPipeHandle>, std::thread::JoinHandle<()>)
    where
        F: FnMut(&str, &Value) -> Value + Send + 'static,
    {
        use std::fs::File;
        use std::io::{Read, Write};
        use std::os::unix::io::FromRawFd;

        let mut to_mock = [0i32; 2];
        let mut from_mock = [0i32; 2];
        unsafe {
            assert_eq!(libc::pipe(to_mock.as_mut_ptr()), 0);
            assert_eq!(libc::pipe(from_mock.as_mut_ptr()), 0);
        }
        let parent_writer = unsafe { File::from_raw_fd(to_mock[1]) };
        let parent_reader = unsafe { File::from_raw_fd(from_mock[0]) };
        let mut mock_reader = unsafe { File::from_raw_fd(to_mock[0]) };
        let mut mock_writer = unsafe { File::from_raw_fd(from_mock[1]) };

        let join = std::thread::spawn(move || {
            let mut handler = handler;
            let mut acc = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                match mock_reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        acc.extend_from_slice(&buf[..n]);
                        while let Some(pos) = acc.iter().position(|&b| b == 0) {
                            let frame = acc.drain(..=pos).collect::<Vec<u8>>();
                            let text = &frame[..frame.len() - 1];
                            let Ok(req) = serde_json::from_slice::<Value>(text) else {
                                continue;
                            };
                            let Some(id) = req.get("id").and_then(Value::as_u64) else {
                                continue;
                            };
                            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                            let params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                            let result = handler(method, &params);
                            let mut out = serde_json::to_vec(&json!({ "id": id, "result": result }))
                                .unwrap();
                            out.push(0);
                            if mock_writer.write_all(&out).is_err() {
                                return;
                            }
                            let _ = mock_writer.flush();
                        }
                    }
                }
            }
        });

        (CdpPipeHandle::new_for_test(parent_writer, parent_reader), join)
    }

    #[cfg(unix)]
    #[test]
    fn startup_sweep_preserves_user_welcome_and_thank_you_tabs() {
        let rid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let sw_tid = "ext-sw-1";
        let closed = Arc::new(Mutex::new(Vec::<String>::new()));
        let activated = Arc::new(Mutex::new(Vec::<String>::new()));
        let get_targets_calls = Arc::new(Mutex::new(0usize));
        let closed_c = Arc::clone(&closed);
        let activated_c = Arc::clone(&activated);
        let calls_c = Arc::clone(&get_targets_calls);

        let (cdp, _join) = spawn_mock_cdp_pipe(move |method, params| match method {
            "Extensions.loadUnpacked" => json!({ "id": rid }),
            "Target.getTargets" => {
                let mut n = calls_c.lock().unwrap();
                *n += 1;
                if *n == 1 {
                    // Snapshot before loading extensions: shell + restored /welcome + previous page
                    json!({
                        "targetInfos": [
                            { "targetId": "shell-ui", "type": "browser_ui", "url": "http://127.0.0.1:4123/" },
                            { "targetId": "restored-welcome", "type": "page", "url": "https://docs.example.com/welcome" },
                            { "targetId": "prev-page", "type": "page", "url": "https://example.org/research" }
                        ]
                    })
                } else {
                    // During startup sweep: human opens /welcome and /thank-you while fixture extension
                    // opens its own chrome-extension:// onboarding tab + an opener-attributed external tab.
                    json!({
                        "targetInfos": [
                            { "targetId": "shell-ui", "type": "browser_ui", "url": "http://127.0.0.1:4123/" },
                            { "targetId": "restored-welcome", "type": "page", "url": "https://docs.example.com/welcome" },
                            { "targetId": "prev-page", "type": "page", "url": "https://example.org/research" },
                            { "targetId": sw_tid, "type": "service_worker", "url": format!("chrome-extension://{rid}/background.js") },
                            { "targetId": "human-welcome", "type": "page", "url": "https://app.example.com/welcome" },
                            { "targetId": "human-thanks", "type": "page", "url": "https://shop.example.com/thank-you" },
                            { "targetId": "ext-onboarding-self", "type": "page", "url": format!("chrome-extension://{rid}/onboarding.html") },
                            { "targetId": "ext-onboarding-ext", "type": "page", "url": "https://vendor.example.com/extension-installed", "openerId": sw_tid }
                        ]
                    })
                }
            }
            "Target.closeTarget" => {
                if let Some(tid) = params.get("targetId").and_then(Value::as_str) {
                    closed_c.lock().unwrap().push(tid.to_string());
                }
                json!({ "success": true })
            }
            "Target.activateTarget" => {
                if let Some(tid) = params.get("targetId").and_then(Value::as_str) {
                    activated_c.lock().unwrap().push(tid.to_string());
                }
                json!({})
            }
            _ => json!({}),
        });

        let tmp = tempdir().unwrap();
        let browser_dir = tmp.path().join("browser");
        let ext_dir = tmp.path().join("fixture-ext");
        fs::create_dir_all(&ext_dir).unwrap();
        fs::write(
            ext_dir.join("manifest.json"),
            json!({ "manifest_version": 3, "name": "Fixture", "version": "1.0.0" }).to_string(),
        )
        .unwrap();
        let mgr = ExtensionManager::new(browser_dir);
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(mgr.install_unpacked(&ext_dir.to_string_lossy(), None))
            .unwrap();

        let loaded = mgr.apply_all_blocking(&cdp);
        assert_eq!(loaded, 1);

        let closed_ids = closed.lock().unwrap().clone();
        assert!(
            closed_ids.contains(&"ext-onboarding-self".to_string()),
            "expected extension chrome-extension:// onboarding tab to be closed, got {closed_ids:?}"
        );
        assert!(
            closed_ids.contains(&"ext-onboarding-ext".to_string()),
            "expected opener-attributed extension onboarding tab to be closed, got {closed_ids:?}"
        );
        for protected in ["shell-ui", "restored-welcome", "prev-page", "human-welcome", "human-thanks"] {
            assert!(
                !closed_ids.contains(&protected.to_string()),
                "must preserve {protected}, but closed: {closed_ids:?}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enable_and_reload_sweep_preserves_ambiguous_welcome_and_last_page() {
        let rid = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let closed = Arc::new(Mutex::new(Vec::<String>::new()));
        let closed_c = Arc::clone(&closed);

        let (cdp, _join) = spawn_mock_cdp_pipe(move |method, params| match method {
            "Target.getTargets" => json!({
                "targetInfos": [
                    { "targetId": "shell-ui", "type": "browser_ui", "url": "http://127.0.0.1:4123/" },
                    { "targetId": "human-welcome", "type": "page", "url": "https://docs.example.com/welcome" },
                    { "targetId": "human-thanks", "type": "page", "url": "https://docs.example.com/thank-you" },
                    { "targetId": "ext-onboarding", "type": "page", "url": format!("chrome-extension://{rid}/welcome.html") }
                ]
            }),
            "Target.closeTarget" => {
                if let Some(tid) = params.get("targetId").and_then(Value::as_str) {
                    closed_c.lock().unwrap().push(tid.to_string());
                }
                json!({ "success": true })
            }
            _ => json!({}),
        });

        let pre = HashSet::new();
        let hosts = HashSet::new();
        sweep_new_extension_tabs_async(&cdp, &pre, Some(rid), &hosts, None).await;
        let closed_ids = closed.lock().unwrap().clone();
        assert_eq!(closed_ids, vec!["ext-onboarding".to_string()]);
    }

    #[test]
    fn wikiwand_publisher_host_onboarding_tab_is_closed_without_touching_human_or_wikipedia() {
        let manifest = json!({
            "manifest_version": 3,
            "name": "Wikiwand: Wikipedia Modernized",
            "homepage_url": "https://www.wikiwand.com/",
            "host_permissions": ["*://*.wikipedia.org/*", "*://*.wikiwand.com/*"]
        });
        let hosts = extract_extension_publisher_hosts(&manifest, "Wikiwand: Wikipedia Modernized");
        assert!(hosts.contains("wikiwand.com"));
        assert!(!hosts.contains("wikipedia.org"));

        let rid = "dddddddddddddddddddddddddddddddd";
        let mut loaded = HashSet::new();
        loaded.insert(rid.to_string());
        let mut pre = HashSet::new();
        pre.insert("pre-wikiwand".to_string());

        let targets = vec![
            json!({ "targetId": "pre-wikiwand", "type": "page", "url": "https://www.wikiwand.com/extension-installed" }),
            json!({ "targetId": "new-wikiwand", "type": "page", "url": "https://www.wikiwand.com/extension-installed" }),
            json!({ "targetId": "human-welcome", "type": "page", "url": "https://human-site.test/welcome" }),
            json!({ "targetId": "human-wikipedia", "type": "page", "url": "https://en.wikipedia.org/wiki/Welcome" }),
        ];

        let closed = select_attributable_extension_onboarding_targets_with_hosts(
            &targets,
            &pre,
            &loaded,
            &hosts,
            None,
        );
        assert_eq!(closed, vec!["new-wikiwand".to_string()]);

        // Also catches a publisher-host tab whose path is non-standard (e.g. /en/home)
        // when its title is an onboarding welcome page, without touching unrelated
        // "Welcome to Docs" pages or preexisting wikiwand/wikipedia tabs.
        let title_targets = vec![
            json!({ "targetId": "pre-wikiwand", "type": "page", "url": "https://www.wikiwand.com/en/home", "title": "Welcome to Wikiwand in your browser!" }),
            json!({ "targetId": "new-wikiwand-title", "type": "page", "url": "https://www.wikiwand.com/en/home", "title": "Welcome to Wikiwand in your browser!" }),
            json!({ "targetId": "human-docs", "type": "page", "url": "https://docs.example.test/start", "title": "Welcome to Docs" }),
            json!({ "targetId": "human-wikipedia", "type": "page", "url": "https://en.wikipedia.org/wiki/Rust", "title": "Welcome to Wikipedia" }),
        ];
        let closed_by_title = select_attributable_extension_onboarding_targets_with_hosts(
            &title_targets,
            &pre,
            &loaded,
            &hosts,
            None,
        );
        assert_eq!(closed_by_title, vec!["new-wikiwand-title".to_string()]);

        // Must never close last remaining page even when it matches publisher host
        let single_wikiwand = vec![
            json!({ "targetId": "only", "type": "page", "url": "https://www.wikiwand.com/extension-installed" }),
        ];
        assert!(
            select_attributable_extension_onboarding_targets_with_hosts(
                &single_wikiwand,
                &HashSet::new(),
                &loaded,
                &hosts,
                None,
            )
            .is_empty()
        );
    }

    #[test]
    fn onboarding_selector_protects_last_page_and_shell_origin() {
        let rid = "cccccccccccccccccccccccccccccccc";
        let mut loaded = HashSet::new();
        loaded.insert(rid.to_string());
        let pre = HashSet::new();

        // Only 1 page target exists and it belongs to the extension: must NOT close the last page!
        let single_page = vec![
            json!({ "targetId": "shell-ui", "type": "browser_ui", "url": "http://127.0.0.1:4123/" }),
            json!({ "targetId": "only-page", "type": "page", "url": format!("chrome-extension://{rid}/welcome.html") }),
        ];
        assert!(
            select_attributable_extension_onboarding_targets(
                &single_page,
                &pre,
                &loaded,
                Some("http://127.0.0.1:4123"),
            )
            .is_empty()
        );

        // Page whose URL starts with protected shell origin is never closed even with matching openerId
        let shell_opener = vec![
            json!({ "targetId": "sw", "type": "service_worker", "url": format!("chrome-extension://{rid}/bg.js") }),
            json!({ "targetId": "shell-page", "type": "page", "url": "http://127.0.0.1:4123/welcome", "openerId": "sw" }),
            json!({ "targetId": "user-page", "type": "page", "url": "https://example.com/welcome" }),
        ];
        assert!(
            select_attributable_extension_onboarding_targets(
                &shell_opener,
                &pre,
                &loaded,
                Some("http://127.0.0.1:4123"),
            )
            .is_empty()
        );
    }
}
