use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult};

pub const SESSIONS_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_MAX_SNAPSHOTS_PER_ROOM: usize = 20;
pub const DEFAULT_RETENTION_DAYS: u32 = 30;
pub const MAX_ITEMS_PER_SNAPSHOT: usize = 200;
pub const MAX_STORE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_SNAPSHOT_NAME_LEN: usize = 120;
pub const MAX_TITLE_LEN: usize = 300;
pub const MAX_GROUP_LEN: usize = 80;

const SENSITIVE_QUERY_KEYS: &[&str] = &[
    "token",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "auth",
    "authorization",
    "apikey",
    "key",
    "secret",
    "password",
    "passwd",
    "pwd",
    "session",
    "sessionid",
    "sid",
    "jwt",
    "code",
    "oauth",
    "sig",
    "signature",
    "credential",
    "bearer",
    "cookie",
    "csrf",
    "xsrf",
    "nonce",
    "state",
    "xamzsignature",
    "xamzcredential",
    "xamzsecuritytoken",
    "xgoogsignature",
    "xgoogcredential",
];

const SENSITIVE_QUERY_SUFFIXES: &[&str] =
    &["_token", "_key", "_secret", "_sig", "_signature", "_auth"];

static SESSION_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResearchSessionSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub auto_snapshots_enabled: bool,
    #[serde(default)]
    pub graph_ingestion_enabled: bool,
    #[serde(default = "default_max_snapshots")]
    pub max_snapshots_per_room: usize,
    #[serde(default = "default_retention_days")]
    pub retention_days: u32,
}

fn default_max_snapshots() -> usize {
    DEFAULT_MAX_SNAPSHOTS_PER_ROOM
}

fn default_retention_days() -> u32 {
    DEFAULT_RETENTION_DAYS
}

impl Default for ResearchSessionSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_snapshots_enabled: false,
            graph_ingestion_enabled: false,
            max_snapshots_per_room: DEFAULT_MAX_SNAPSHOTS_PER_ROOM,
            retention_days: DEFAULT_RETENTION_DAYS,
        }
    }
}

impl ResearchSessionSettings {
    pub fn clamped(mut self) -> Self {
        self.max_snapshots_per_room = self.max_snapshots_per_room.clamp(1, 100);
        self.retention_days = self.retention_days.clamp(1, 365);
        self
    }
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResearchSessionSettingsRequest {
    pub enabled: Option<bool>,
    pub auto_snapshots_enabled: Option<bool>,
    pub graph_ingestion_enabled: Option<bool>,
    pub max_snapshots_per_room: Option<usize>,
    pub retention_days: Option<u32>,
}

/// Strict allowlist for persisted snapshot items: never stores tabId, targetId,
/// cookies, credentials, bodies, html, text, grants, runId, capabilityId,
/// private, incognito, or agentOwned flags.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshotItem {
    pub id: String,
    pub url: String,
    pub title: String,
    pub order: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResearchSessionSnapshot {
    #[serde(default = "default_schema_version")]
    pub version: u32,
    pub id: String,
    pub workspace_id: String,
    pub name: String,
    pub created_at: String,
    pub expires_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_item_id: Option<String>,
    pub items: Vec<SessionSnapshotItem>,
}

fn default_schema_version() -> u32 {
    SESSIONS_SCHEMA_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshotStoreFile {
    #[serde(default = "default_schema_version")]
    pub version: u32,
    #[serde(default)]
    pub snapshots: Vec<ResearchSessionSnapshot>,
}

impl Default for SessionSnapshotStoreFile {
    fn default() -> Self {
        Self {
            version: SESSIONS_SCHEMA_VERSION,
            snapshots: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshotCandidateItem {
    pub id: Option<String>,
    pub url: String,
    pub title: Option<String>,
    pub group: Option<String>,
    pub private: Option<bool>,
    pub incognito: Option<bool>,
    pub agent_owned: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionSnapshotRequest {
    pub name: String,
    pub room: Option<String>,
    pub active_item_id: Option<String>,
    pub private_session: Option<bool>,
    pub incognito: Option<bool>,
    #[serde(default)]
    pub items: Vec<SessionSnapshotCandidateItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshotPreviewItem {
    pub id: String,
    pub url: String,
    pub title: String,
    pub order: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    pub is_active: bool,
    pub already_open: bool,
    pub duplicate_in_snapshot: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshotPreview {
    pub snapshot_id: String,
    pub name: String,
    pub workspace_id: String,
    pub created_at: String,
    pub expires_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_item_id: Option<String>,
    pub items: Vec<SessionSnapshotPreviewItem>,
    pub skipped_unsafe_count: usize,
    pub reactivates_agents: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotBuildError {
    PrivateSessionExcluded,
    NoPersistableItems,
    InvalidName,
}

impl std::fmt::Display for SnapshotBuildError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PrivateSessionExcluded => {
                write!(f, "Private or incognito sessions cannot be saved as snapshots")
            }
            Self::NoPersistableItems => {
                write!(f, "No eligible http(s) tabs remain after sanitization")
            }
            Self::InvalidName => write!(f, "Snapshot name cannot be empty"),
        }
    }
}

impl SnapshotBuildError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::PrivateSessionExcluded => "private_session_excluded",
            Self::NoPersistableItems => "no_persistable_items",
            Self::InvalidName => "invalid_name",
        }
    }
}

fn percent_decode_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_sensitive_query_key(raw_key: &str) -> bool {
    let decoded = percent_decode_component(raw_key).to_ascii_lowercase();
    for suffix in SENSITIVE_QUERY_SUFFIXES {
        if decoded.ends_with(suffix) {
            return true;
        }
    }
    let normalized: String = decoded
        .chars()
        .filter(|c| *c != '-' && *c != '_')
        .collect();
    SENSITIVE_QUERY_KEYS.contains(&normalized.as_str())
}

fn is_base64url_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn looks_like_jwt(val: &str) -> bool {
    if !val.starts_with("eyJ") {
        return false;
    }
    let mut parts = val.split('.');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(a), Some(b), Some(c), None) => {
            is_base64url_segment(a) && is_base64url_segment(b) && is_base64url_segment(c)
        }
        _ => false,
    }
}

fn is_sensitive_query_value(raw_val: &str) -> bool {
    let decoded = percent_decode_component(raw_val);
    let trimmed = decoded.trim();
    if trimmed.is_empty() {
        return false;
    }
    if looks_like_jwt(trimmed) {
        return true;
    }
    trimmed.starts_with("sk-")
        || trimmed.starts_with("ghp_")
        || trimmed.starts_with("gho_")
        || trimmed.starts_with("github_pat_")
        || trimmed.starts_with("AIza")
        || trimmed.starts_with("AKIA")
        || trimmed
            .get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case("bearer "))
}

/// Sanitize a candidate URL for durable research session snapshots:
/// - Requires `http://` or `https://` with non-empty host (lowercased scheme + host).
/// - Rejects control characters and embedded credentials (`@` in authority).
/// - Always strips `#fragment`.
/// - Strips sensitive query parameter keys (case-insensitive) and token/JWT values.
pub fn sanitize_snapshot_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_ascii_control()) {
        return None;
    }
    // Lowercase scheme check without touching path/query case
    let (scheme, after_scheme) = if let Some(rest) = trimmed.strip_prefix("https://") {
        ("https", rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        ("http", rest)
    } else if trimmed.len() >= 8 && trimmed[..8].eq_ignore_ascii_case("https://") {
        ("https", &trimmed[8..])
    } else if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("http://") {
        ("http", &trimmed[7..])
    } else {
        return None;
    };

    // Strip fragment unconditionally
    let without_fragment = after_scheme.split('#').next().unwrap_or("");
    let (authority_raw, path_and_query) = match without_fragment.find(['/', '?']) {
        Some(idx) => (&without_fragment[..idx], &without_fragment[idx..]),
        None => (without_fragment, ""),
    };

    if authority_raw.is_empty() || authority_raw.contains('@') {
        return None;
    }
    // Lowercase host (authority) while keeping valid IPv6 brackets and ports intact
    let authority = authority_raw.to_ascii_lowercase();
    let host_part = if let Some(after_open) = authority.strip_prefix('[') {
        let end = after_open.find(']')?;
        let host = &after_open[..end];
        if host.is_empty() {
            return None;
        }
        let rest = &after_open[end + 1..];
        if !rest.is_empty() {
            let port = rest.strip_prefix(':')?;
            if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
        }
        host
    } else {
        if let Some((host, port)) = authority.split_once(':') {
            if host.is_empty() || port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            host
        } else {
            authority.as_str()
        }
    };
    if host_part.is_empty() || host_part.contains(char::is_whitespace) || host_part.contains('\\') {
        return None;
    }

    let (path_raw, query_opt) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    let path = if path_raw.is_empty() { "/" } else { path_raw };

    let filtered_query = query_opt.and_then(|q| {
        let kept: Vec<&str> = q
            .split('&')
            .filter(|pair| !pair.is_empty())
            .filter(|pair| {
                let (k, v) = match pair.split_once('=') {
                    Some((k, v)) => (k, v),
                    None => (*pair, ""),
                };
                !is_sensitive_query_key(k) && !is_sensitive_query_value(v)
            })
            .collect();
        if kept.is_empty() {
            None
        } else {
            Some(kept.join("&"))
        }
    });

    Some(match filtered_query {
        Some(q) => format!("{scheme}://{authority}{path}?{q}"),
        None => format!("{scheme}://{authority}{path}"),
    })
}

fn normalize_url_for_compare(sanitized_url: &str) -> String {
    let without_hash = sanitized_url.split('#').next().unwrap_or(sanitized_url);
    let Some((scheme_and_auth, rest)) = without_hash.split_once("://") else {
        return without_hash.to_string();
    };
    let (auth, path_and_query) = match rest.find(['/', '?']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let (path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    let trimmed_path = path.trim_end_matches('/');
    let norm_path = if trimmed_path.is_empty() {
        "/"
    } else {
        trimmed_path
    };
    match query {
        Some(q) if !q.is_empty() => {
            format!("{}://{}{}{}?{}", scheme_and_auth.to_ascii_lowercase(), auth.to_ascii_lowercase(), norm_path, "", q)
        }
        _ => format!(
            "{}://{}{}",
            scheme_and_auth.to_ascii_lowercase(),
            auth.to_ascii_lowercase(),
            norm_path
        ),
    }
}

fn truncate_chars(raw: &str, max_chars: usize) -> String {
    raw.trim().chars().take(max_chars).collect()
}

pub fn build_sanitized_snapshot(
    workspace_id: &str,
    req: &CreateSessionSnapshotRequest,
    settings: &ResearchSessionSettings,
    now: DateTime<Utc>,
) -> Result<(ResearchSessionSnapshot, usize), SnapshotBuildError> {
    if req.private_session == Some(true) || req.incognito == Some(true) {
        return Err(SnapshotBuildError::PrivateSessionExcluded);
    }
    let name = truncate_chars(&req.name, MAX_SNAPSHOT_NAME_LEN);
    if name.is_empty() {
        return Err(SnapshotBuildError::InvalidName);
    }

    let mut excluded_count = 0usize;
    let mut kept_items = Vec::new();
    let mut used_ids = HashSet::new();

    for candidate in &req.items {
        if kept_items.len() >= MAX_ITEMS_PER_SNAPSHOT {
            excluded_count += 1;
            continue;
        }
        if candidate.private == Some(true)
            || candidate.incognito == Some(true)
            || candidate.agent_owned == Some(true)
        {
            excluded_count += 1;
            continue;
        }
        let Some(clean_url) = sanitize_snapshot_url(&candidate.url) else {
            excluded_count += 1;
            continue;
        };
        let requested_id = candidate
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let id = match requested_id {
            Some(rid) if used_ids.insert(rid.clone()) => rid,
            _ => {
                let mut generated = format!("snap-item-{}", Uuid::new_v4().simple());
                while !used_ids.insert(generated.clone()) {
                    generated = format!("snap-item-{}", Uuid::new_v4().simple());
                }
                generated
            }
        };
        let title_raw = candidate
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean_url);
        let title = truncate_chars(title_raw, MAX_TITLE_LEN);
        let group = candidate
            .group
            .as_deref()
            .map(|g| truncate_chars(g, MAX_GROUP_LEN))
            .filter(|g| !g.is_empty());

        kept_items.push(SessionSnapshotItem {
            id,
            url: clean_url,
            title,
            order: kept_items.len(),
            group,
        });
    }

    if kept_items.is_empty() {
        return Err(SnapshotBuildError::NoPersistableItems);
    }

    let active_item_id = req
        .active_item_id
        .as_deref()
        .map(str::trim)
        .filter(|aid| kept_items.iter().any(|item| item.id == *aid))
        .map(str::to_string);

    let clamped = settings.clone().clamped();
    let expires_at = now + Duration::days(i64::from(clamped.retention_days));

    Ok((
        ResearchSessionSnapshot {
            version: SESSIONS_SCHEMA_VERSION,
            id: format!("snap-{}", Uuid::new_v4().simple()),
            workspace_id: workspace_id.to_string(),
            name,
            created_at: now.to_rfc3339(),
            expires_at: expires_at.to_rfc3339(),
            active_item_id,
            items: kept_items,
        },
        excluded_count,
    ))
}

pub fn parse_sessions_store_bytes(bytes: &[u8]) -> Result<SessionSnapshotStoreFile, String> {
    let raw: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|e| format!("Sessions JSON parse error: {e}"))?;
    let obj = raw
        .as_object()
        .ok_or_else(|| "Sessions JSON root must be an object".to_string())?;
    let snapshots_val = obj
        .get("snapshots")
        .ok_or_else(|| "Sessions JSON missing snapshots array".to_string())?;
    if !snapshots_val.is_array() {
        return Err("Sessions JSON snapshots field must be an array".to_string());
    }
    serde_json::from_value(raw).map_err(|e| format!("Sessions JSON schema error: {e}"))
}

fn parse_rfc3339(ts: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

/// Remove expired snapshots, re-sanitize every item URL, sort newest-first,
/// and enforce `max_per_room`.
pub fn prune_and_sanitize_snapshots(
    snapshots: Vec<ResearchSessionSnapshot>,
    now: DateTime<Utc>,
    max_per_room: usize,
) -> Vec<ResearchSessionSnapshot> {
    let cap = max_per_room.clamp(1, 100);
    let mut kept = Vec::new();
    for mut snap in snapshots {
        let Some(exp) = parse_rfc3339(&snap.expires_at) else {
            continue;
        };
        if exp <= now {
            continue;
        }
        let mut items = Vec::with_capacity(snap.items.len());
        for item in snap.items {
            if let Some(clean_url) = sanitize_snapshot_url(&item.url) {
                items.push(SessionSnapshotItem {
                    id: item.id,
                    url: clean_url,
                    title: truncate_chars(&item.title, MAX_TITLE_LEN),
                    order: items.len(),
                    group: item
                        .group
                        .as_deref()
                        .map(|g| truncate_chars(g, MAX_GROUP_LEN))
                        .filter(|g| !g.is_empty()),
                });
            }
        }
        snap.items = items;
        if let Some(ref aid) = snap.active_item_id {
            if !snap.items.iter().any(|i| &i.id == aid) {
                snap.active_item_id = None;
            }
        }
        kept.push(snap);
    }
    kept.sort_by(|a, b| {
        let ta = parse_rfc3339(&a.created_at);
        let tb = parse_rfc3339(&b.created_at);
        tb.cmp(&ta).then_with(|| b.id.cmp(&a.id))
    });
    kept.truncate(cap);
    kept
}

/// Build an explicit preview before reopening snapshot URLs.
/// Re-validates every URL, counts any unsafe/tampered URLs skipped, marks
/// already-open and duplicate URLs, and always sets `reactivates_agents: false`.
pub fn build_snapshot_preview(
    snapshot: &ResearchSessionSnapshot,
    open_urls: &[String],
) -> SessionSnapshotPreview {
    let open_norm: HashSet<String> = open_urls
        .iter()
        .filter_map(|u| sanitize_snapshot_url(u))
        .map(|u| normalize_url_for_compare(&u))
        .collect();

    let mut seen_norm = HashSet::new();
    let mut skipped_unsafe_count = 0usize;
    let mut items = Vec::new();
    let active_id = snapshot.active_item_id.as_deref();

    for item in &snapshot.items {
        let Some(clean_url) = sanitize_snapshot_url(&item.url) else {
            skipped_unsafe_count += 1;
            continue;
        };
        let norm = normalize_url_for_compare(&clean_url);
        let duplicate_in_snapshot = !seen_norm.insert(norm.clone());
        let already_open = open_norm.contains(&norm);
        items.push(SessionSnapshotPreviewItem {
            id: item.id.clone(),
            url: clean_url,
            title: item.title.clone(),
            order: items.len(),
            group: item.group.clone(),
            is_active: active_id == Some(item.id.as_str()),
            already_open,
            duplicate_in_snapshot,
        });
    }

    let resolved_active = active_id
        .filter(|aid| items.iter().any(|i| i.id == *aid))
        .map(str::to_string);

    SessionSnapshotPreview {
        snapshot_id: snapshot.id.clone(),
        name: snapshot.name.clone(),
        workspace_id: snapshot.workspace_id.clone(),
        created_at: snapshot.created_at.clone(),
        expires_at: snapshot.expires_at.clone(),
        active_item_id: resolved_active,
        items,
        skipped_unsafe_count,
        reactivates_agents: false,
    }
}

pub fn session_settings_path(data_dir: &Path) -> PathBuf {
    data_dir
        .join(".agents")
        .join(".config")
        .join("browser-sessions-settings.json")
}

pub fn read_session_settings(data_dir: &Path) -> ResearchSessionSettings {
    let path = session_settings_path(data_dir);
    fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<ResearchSessionSettings>(&bytes).ok())
        .map(ResearchSessionSettings::clamped)
        .unwrap_or_default()
}

pub fn write_atomic_json_file(
    target: &Path,
    serialized: &[u8],
    max_bytes: usize,
) -> CoreResult<()> {
    if serialized.len() > max_bytes {
        return Err(CoreError::InvalidPath(format!(
            "Session payload exceeds maximum allowed size ({max_bytes} bytes)"
        )));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(CoreError::Io)?;
    }
    let seq = SESSION_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let ext = format!("json.tmp-{}-{}-{}", std::process::id(), nanos, seq);
    let tmp = target.with_extension(ext);
    let write_res: Result<(), std::io::Error> = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(serialized)?;
        f.sync_all()?;
        fs::rename(&tmp, target)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(CoreError::Io(err));
    }
    Ok(())
}

pub fn write_session_settings(
    data_dir: &Path,
    settings: &ResearchSessionSettings,
) -> CoreResult<ResearchSessionSettings> {
    let clamped = settings.clone().clamped();
    let mut bytes = serde_json::to_vec_pretty(&clamped)
        .map_err(|e| CoreError::Internal(format!("session settings json failed: {e}")))?;
    bytes.push(b'\n');
    write_atomic_json_file(&session_settings_path(data_dir), &bytes, 64 * 1024)?;
    Ok(clamped)
}

pub fn write_sessions_store_atomic(
    path: &Path,
    store: &SessionSnapshotStoreFile,
) -> CoreResult<()> {
    let mut bytes = serde_json::to_vec_pretty(store)
        .map_err(|e| CoreError::Internal(format!("sessions json failed: {e}")))?;
    bytes.push(b'\n');
    write_atomic_json_file(path, &bytes, MAX_STORE_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn sanitize_snapshot_url_strips_fragments_and_sensitive_params() {
        let out = sanitize_snapshot_url(
            "HTTPS://Example.COM/docs/paper?page=3&access_token=abc&sig=deadbeef&q=rust&state=xyz&custom_key=123#section-2",
        )
        .unwrap();
        assert_eq!(out, "https://example.com/docs/paper?page=3&q=rust");

        // Strips JWT values even under benign query param names
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl";
        let with_jwt = format!("https://example.com/view?ref={jwt}&lang=en");
        assert_eq!(
            sanitize_snapshot_url(&with_jwt).unwrap(),
            "https://example.com/view?lang=en"
        );

        // Strips known API key / bearer prefixes
        assert_eq!(
            sanitize_snapshot_url("https://example.com/?x=sk-secret123&y=ghp_abc&z=ok").unwrap(),
            "https://example.com/?z=ok"
        );

        // Rejects unsafe schemes, control chars, empty host, and embedded credentials
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "chrome://settings",
            "chrome-extension://abc/options.html",
            "about:blank",
            "https://user:pass@example.com/private",
            "https:///missing-host",
            "https://example.com/\nline",
        ] {
            assert!(sanitize_snapshot_url(bad).is_none(), "should reject {bad}");
        }
    }

    #[test]
    fn build_snapshot_excludes_private_agent_and_preserves_duplicates() {
        let now = Utc::now();
        let settings = ResearchSessionSettings {
            enabled: true,
            ..Default::default()
        };

        let private_req = CreateSessionSnapshotRequest {
            name: "Incognito".into(),
            private_session: Some(true),
            items: vec![SessionSnapshotCandidateItem {
                url: "https://example.com".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        assert_eq!(
            build_sanitized_snapshot("room-a", &private_req, &settings, now).unwrap_err(),
            SnapshotBuildError::PrivateSessionExcluded
        );

        let mixed_req = CreateSessionSnapshotRequest {
            name: "Literature review".into(),
            active_item_id: Some("dup-2".into()),
            items: vec![
                SessionSnapshotCandidateItem {
                    id: Some("dup-1".into()),
                    url: "https://example.com/paper?token=secret#top".into(),
                    title: Some("Paper".into()),
                    ..Default::default()
                },
                SessionSnapshotCandidateItem {
                    id: Some("priv".into()),
                    url: "https://secret.example.com".into(),
                    private: Some(true),
                    ..Default::default()
                },
                SessionSnapshotCandidateItem {
                    id: Some("agent".into()),
                    url: "https://agent.example.com".into(),
                    agent_owned: Some(true),
                    ..Default::default()
                },
                SessionSnapshotCandidateItem {
                    id: Some("dup-2".into()),
                    url: "https://example.com/paper".into(),
                    title: Some("Paper (second copy)".into()),
                    group: Some("Reading".into()),
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        let (snap, excluded) =
            build_sanitized_snapshot("room-a", &mixed_req, &settings, now).unwrap();
        assert_eq!(excluded, 2);
        assert_eq!(snap.items.len(), 2);
        assert_eq!(snap.items[0].id, "dup-1");
        assert_eq!(snap.items[0].url, "https://example.com/paper");
        assert_eq!(snap.items[1].id, "dup-2");
        assert_eq!(snap.active_item_id.as_deref(), Some("dup-2"));

        let preview = build_snapshot_preview(&snap, &["https://example.com/paper".into()]);
        assert!(!preview.reactivates_agents);
        assert!(preview.items[0].already_open);
        assert!(!preview.items[0].duplicate_in_snapshot);
        assert!(preview.items[1].duplicate_in_snapshot);
        assert!(preview.items[1].is_active);
    }

    #[test]
    fn prune_expiry_retention_and_tampered_preview() {
        let now = Utc::now();
        let expired = ResearchSessionSnapshot {
            version: 1,
            id: "old".into(),
            workspace_id: "r".into(),
            name: "Expired".into(),
            created_at: (now - Duration::days(40)).to_rfc3339(),
            expires_at: (now - Duration::days(1)).to_rfc3339(),
            active_item_id: None,
            items: vec![SessionSnapshotItem {
                id: "1".into(),
                url: "https://example.com/old".into(),
                title: "Old".into(),
                order: 0,
                group: None,
            }],
        };
        let make_live = |id: &str, mins_ago: i64| ResearchSessionSnapshot {
            version: 1,
            id: id.into(),
            workspace_id: "r".into(),
            name: id.into(),
            created_at: (now - Duration::minutes(mins_ago)).to_rfc3339(),
            expires_at: (now + Duration::days(10)).to_rfc3339(),
            active_item_id: None,
            items: vec![SessionSnapshotItem {
                id: "i1".into(),
                url: "https://example.com/ok".into(),
                title: "OK".into(),
                order: 0,
                group: None,
            }],
        };
        let pruned = prune_and_sanitize_snapshots(
            vec![expired, make_live("s1", 30), make_live("s2", 10), make_live("s3", 5)],
            now,
            2,
        );
        let ids: Vec<&str> = pruned.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["s3", "s2"]);

        let mut tampered = make_live("t", 1);
        tampered.items.push(SessionSnapshotItem {
            id: "evil".into(),
            url: "javascript:alert(1)".into(),
            title: "Evil".into(),
            order: 1,
            group: None,
        });
        let preview = build_snapshot_preview(&tampered, &[]);
        assert_eq!(preview.items.len(), 1);
        assert_eq!(preview.skipped_unsafe_count, 1);
        assert!(!preview.reactivates_agents);
    }

    #[test]
    fn parse_corruption_and_atomic_write_safety() {
        assert!(parse_sessions_store_bytes(b"{broken").is_err());
        assert!(parse_sessions_store_bytes(b"[]").is_err());
        assert!(parse_sessions_store_bytes(b"{\"version\":1}").is_err());
        assert!(
            parse_sessions_store_bytes(b"{\"version\":1,\"snapshots\":[]}")
                .unwrap()
                .snapshots
                .is_empty()
        );

        let dir = TempDir::new().unwrap();
        let target = dir.path().join("browser-sessions.json");
        let good = SessionSnapshotStoreFile::default();
        write_sessions_store_atomic(&target, &good).unwrap();
        let before = fs::read_to_string(&target).unwrap();

        // Exceeding payload cap fails without modifying existing file or leaving .tmp-* files
        let oversized = vec![b'x'; MAX_STORE_BYTES + 1];
        assert!(write_atomic_json_file(&target, &oversized, MAX_STORE_BYTES).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), before);
        let temps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(temps.is_empty());
    }
}
