use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::auth::sha256;
use crate::error::{CoreError, CoreResult};
use crate::ssrf::{resolve_and_validate_public_url, validate_public_http_url};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssFeed {
    pub id: String,
    pub url: String,
    pub name: String,
    #[serde(default)]
    pub folder: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub added_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssArticle {
    pub id: String,
    pub feed_id: String,
    pub title: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub authors: Vec<String>,
    #[serde(default)]
    pub categories: Vec<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    pub first_seen_at: String,
    #[serde(default)]
    pub read: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssCondition {
    pub field: String,
    pub operator: String,
    #[serde(default)]
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssRule {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_selection: Option<bool>,
    #[serde(default)]
    pub feed_ids: Vec<String>,
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default = "default_mode_all")]
    pub mode: String,
    #[serde(default)]
    pub conditions: Vec<RssCondition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssConfig {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub automatic: bool,
    #[serde(default = "default_interval")]
    pub interval_minutes: u64,
    #[serde(default = "default_retention")]
    pub retention: usize,
    #[serde(default)]
    pub feeds: Vec<RssFeed>,
    #[serde(default)]
    pub rules: Vec<RssRule>,
    #[serde(default)]
    pub briefs: Vec<Value>,
}

impl Default for RssConfig {
    fn default() -> Self {
        Self {
            version: 1,
            revision: 0,
            automatic: false,
            interval_minutes: 30,
            retention: 500,
            feeds: Vec::new(),
            rules: Vec::new(),
            briefs: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RssCache {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub articles: Vec<RssArticle>,
    #[serde(default)]
    pub seen: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<Vec<String>>,
    #[serde(default)]
    pub checked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attempt_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failures: Option<u32>,
}

impl Default for RssCache {
    fn default() -> Self {
        Self {
            version: 1,
            articles: Vec::new(),
            seen: Vec::new(),
            deleted: None,
            checked_at: None,
            etag: None,
            last_modified: None,
            error: None,
            next_attempt_at: None,
            failures: None,
        }
    }
}

fn default_true() -> bool {
    true
}
fn default_v1() -> u32 {
    1
}
fn default_interval() -> u64 {
    30
}
fn default_retention() -> usize {
    500
}
fn default_mode_all() -> String {
    "all".to_string()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = sha256(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub fn new_rss_id() -> String {
    Uuid::new_v4().to_string()
}

pub fn valid_rss_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn resolve_room_dir(data_dir: &Path, room: &str) -> CoreResult<PathBuf> {
    let trimmed = room.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(data_dir.to_path_buf());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed == ".." || trimmed.starts_with('.') {
        return Err(CoreError::InvalidPath("Invalid room".into()));
    }
    let dir = data_dir.join(trimmed);
    if !dir.is_dir() {
        return Err(CoreError::NotFound("Room not found".into()));
    }
    Ok(dir)
}

fn write_json_atomic<T: Serialize>(target: &Path, value: &T) -> CoreResult<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(CoreError::Io)?;
    }
    let serialized = serde_json::to_string_pretty(value)
        .map_err(|e| CoreError::Internal(format!("RSS JSON serialize failed: {e}")))?;
    let tmp = target.with_extension(format!("json.tmp-{}", Uuid::new_v4()));
    fs::write(&tmp, serialized.as_bytes()).map_err(CoreError::Io)?;
    fs::rename(&tmp, target).map_err(CoreError::Io)?;
    Ok(())
}

pub fn read_rss_config(room_dir: &Path) -> RssConfig {
    let path = room_dir.join(".agents").join(".config").join("rss.json");
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<RssConfig>(&raw).ok())
        .unwrap_or_default()
}

pub fn write_rss_config(room_dir: &Path, config: &RssConfig) -> CoreResult<()> {
    let path = room_dir.join(".agents").join(".config").join("rss.json");
    write_json_atomic(&path, config)
}

pub fn read_rss_cache(room_dir: &Path, feed_id: &str) -> RssCache {
    if !valid_rss_id(feed_id) {
        return RssCache::default();
    }
    let path = room_dir
        .join(".agents")
        .join(".runtime")
        .join("rss")
        .join(format!("{feed_id}.json"));
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<RssCache>(&raw).ok())
        .unwrap_or_default()
}

pub fn write_rss_cache(room_dir: &Path, feed_id: &str, cache: &RssCache) -> CoreResult<()> {
    if !valid_rss_id(feed_id) {
        return Err(CoreError::InvalidPath("Invalid RSS identifier".into()));
    }
    let path = room_dir
        .join(".agents")
        .join(".runtime")
        .join("rss")
        .join(format!("{feed_id}.json"));
    write_json_atomic(&path, cache)
}

pub fn read_brief_runs_summary(room_dir: &Path) -> Vec<Value> {
    let path = room_dir
        .join(".agents")
        .join(".runtime")
        .join("rss")
        .join("brief-runs.json");
    let raw = match fs::read_to_string(path) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    arr.into_iter()
        .filter_map(|run| {
            let obj = run.as_object()?;
            Some(json!({
                "id": obj.get("id").cloned().unwrap_or(Value::Null),
                "briefId": obj.get("briefId").cloned().unwrap_or(Value::Null),
                "createdAt": obj.get("createdAt").cloned().unwrap_or(Value::Null),
                "status": obj.get("status").cloned().unwrap_or(Value::Null),
                "conversationId": obj.get("conversationId").cloned().unwrap_or(Value::Null),
                "pagePath": obj.get("pagePath").cloned().unwrap_or(Value::Null),
                "error": obj.get("error").cloned().unwrap_or(Value::Null),
                "omitted": obj.get("omitted").cloned().unwrap_or(json!(0)),
            }))
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Exclusion rule matching (parity with src/lib/rss/filters.ts)
// ---------------------------------------------------------------------------

pub fn extract_host(url: &str) -> Option<String> {
    let after = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let host_port = after.split('/').next()?;
    let host = host_port
        .rsplit('@')
        .next()?
        .split(':')
        .next()?
        .trim()
        .to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

fn parse_timestamp_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|dt| dt.timestamp_millis())
        .or_else(|| {
            DateTime::parse_from_rfc2822(value)
                .ok()
                .map(|dt| dt.timestamp_millis())
        })
        .or_else(|| {
            NaiveDate::parse_from_str(value.trim(), "%Y-%m-%d")
                .ok()
                .and_then(|d| d.and_hms_opt(0, 0, 0))
                .map(|dt| dt.and_utc().timestamp_millis())
        })
}

fn condition_matches(article: &RssArticle, cond: &RssCondition, now_ms: i64) -> bool {
    let values: Vec<String> = match cond.field.as_str() {
        "title" => vec![article.title.clone()],
        "body" => vec![article.text.clone()],
        "author" => article.authors.clone(),
        "category" => article.categories.clone(),
        "language" => article.language.clone().into_iter().collect(),
        "url" => article.url.clone().into_iter().collect(),
        "domain" => article
            .url
            .as_deref()
            .and_then(extract_host)
            .into_iter()
            .collect(),
        "date" => article.published_at.clone().into_iter().collect(),
        "age" => article
            .published_at
            .as_deref()
            .and_then(parse_timestamp_ms)
            .map(|ts| format!("{}", (now_ms - ts) as f64 / 86_400_000.0))
            .into_iter()
            .collect(),
        _ => Vec::new(),
    }
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect();

    match cond.operator.as_str() {
        "is-missing" => return values.is_empty(),
        "is-present" => return !values.is_empty(),
        _ => {}
    }
    if values.is_empty() {
        return false;
    }
    let target = cond.value.to_lowercase();
    match cond.operator.as_str() {
        "not-equals" => values.iter().all(|v| v.to_lowercase() != target),
        "does-not-contain" => values.iter().all(|v| !v.to_lowercase().contains(&target)),
        "contains" => values.iter().any(|v| v.to_lowercase().contains(&target)),
        "equals" => values.iter().any(|v| v.to_lowercase() == target),
        "before" => {
            let Some(t_ms) = parse_timestamp_ms(&cond.value) else {
                return false;
            };
            values
                .iter()
                .any(|v| parse_timestamp_ms(v).is_some_and(|ms| ms < t_ms))
        }
        "after" => {
            let Some(t_ms) = parse_timestamp_ms(&cond.value) else {
                return false;
            };
            values
                .iter()
                .any(|v| parse_timestamp_ms(v).is_some_and(|ms| ms > t_ms))
        }
        "greater-than" => {
            let Ok(target_num) = cond.value.trim().parse::<f64>() else {
                return false;
            };
            values
                .iter()
                .any(|v| v.trim().parse::<f64>().is_ok_and(|n| n > target_num))
        }
        "less-than" => {
            let Ok(target_num) = cond.value.trim().parse::<f64>() else {
                return false;
            };
            values
                .iter()
                .any(|v| v.trim().parse::<f64>().is_ok_and(|n| n < target_num))
        }
        _ => false,
    }
}

pub fn matching_rules(
    article: &RssArticle,
    rules: &[RssRule],
    folder: &str,
    now_ms: i64,
) -> Vec<String> {
    rules
        .iter()
        .filter(|rule| {
            if !rule.enabled || rule.conditions.is_empty() {
                return false;
            }
            let scope_ok = (rule.feed_ids.is_empty() && rule.folders.is_empty())
                || rule.feed_ids.iter().any(|id| id == &article.feed_id)
                || rule
                    .folders
                    .iter()
                    .any(|f| folder == f || folder.starts_with(&format!("{f}/")));
            if !scope_ok {
                return false;
            }
            if rule.mode == "any" {
                rule.conditions
                    .iter()
                    .any(|c| condition_matches(article, c, now_ms))
            } else {
                rule.conditions
                    .iter()
                    .all(|c| condition_matches(article, c, now_ms))
            }
        })
        .map(|r| r.name.clone())
        .collect()
}

// ---------------------------------------------------------------------------
// RSS 2.0 / Atom / RDF / JSON Feed parser
// ---------------------------------------------------------------------------

fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = input[i..].find(';') {
                if semi_rel <= 12 {
                    let entity = &input[i + 1..i + semi_rel];
                    let decoded = match entity {
                        "amp" => Some("&".to_string()),
                        "lt" => Some("<".to_string()),
                        "gt" => Some(">".to_string()),
                        "quot" => Some("\"".to_string()),
                        "apos" => Some("'".to_string()),
                        "nbsp" => Some(" ".to_string()),
                        s if s.starts_with("#x") || s.starts_with("#X") => {
                            u32::from_str_radix(&s[2..], 16)
                                .ok()
                                .and_then(char::from_u32)
                                .map(|c| c.to_string())
                        }
                        s if s.starts_with('#') => s[1..]
                            .parse::<u32>()
                            .ok()
                            .and_then(char::from_u32)
                            .map(|c| c.to_string()),
                        _ => None,
                    };
                    if let Some(ch) = decoded {
                        out.push_str(&ch);
                        i += semi_rel + 1;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn unwrap_cdata(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("<![CDATA[") {
        if let Some(inner) = rest.strip_suffix("]]>") {
            return inner.to_string();
        }
    }
    decode_xml_entities(trimmed)
}

fn strip_unsafe_and_extract_text(html: &str) -> (String, String) {
    static UNSAFE_REGEXES: OnceLock<Vec<Regex>> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();

    let unsafe_regexes = UNSAFE_REGEXES.get_or_init(|| {
        ["script", "style", "iframe", "object", "form", "template"]
            .into_iter()
            .map(|tag| Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}\s*>")).unwrap())
            .collect()
    });
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"(?s)<[^>]+>").unwrap());

    let mut sanitized: String = html.chars().take(128_000).collect();
    for re in unsafe_regexes {
        sanitized = re.replace_all(&sanitized, "").into_owned();
    }
    let plain_raw = tag_re.replace_all(&sanitized, " ");
    let decoded = decode_xml_entities(&plain_raw);
    let plain = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
    (sanitized, plain)
}

fn normalize_public_link(raw: &str, base: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4000 {
        return None;
    }
    let resolved = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if trimmed.starts_with("//") {
        let scheme = if base.starts_with("http://") {
            "http:"
        } else {
            "https:"
        };
        format!("{scheme}{trimmed}")
    } else if trimmed.starts_with('/') {
        let origin = base
            .split("://")
            .nth(1)
            .and_then(|rest| rest.split('/').next())
            .map(|host| {
                let scheme = base.split("://").next().unwrap_or("https");
                format!("{scheme}://{host}")
            })?;
        format!("{origin}{trimmed}")
    } else {
        return None;
    };
    if resolved.len() > 4000 {
        return None;
    }
    let authority = resolved.split("://").nth(1)?.split('/').next()?;
    if authority.contains('@') {
        return None;
    }
    Some(resolved)
}

fn parse_feed_date(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc).to_rfc3339());
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(s) {
        return Some(dt.with_timezone(&Utc).to_rfc3339());
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
        "%a, %d %b %Y %H:%M:%S GMT",
        "%a, %d %b %Y %H:%M:%S UTC",
        "%d %b %Y %H:%M:%S %z",
        "%d %b %Y %H:%M:%S GMT",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(ndt.and_utc().to_rfc3339());
        }
        if let Ok(dt) = DateTime::parse_from_str(s, fmt) {
            return Some(dt.with_timezone(&Utc).to_rfc3339());
        }
    }
    if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        if let Some(ndt) = d.and_hms_opt(0, 0, 0) {
            return Some(ndt.and_utc().to_rfc3339());
        }
    }
    None
}

fn extract_tag_inner(xml: &str, tag: &str) -> Option<String> {
    let escaped = regex::escape(tag);
    let pat = format!(r"(?is)<{escaped}(?:\s[^>]*)?>(.*?)</{escaped}\s*>");
    let re = Regex::new(&pat).ok()?;
    re.captures(xml)
        .and_then(|c| c.get(1))
        .map(|m| unwrap_cdata(m.as_str()))
}

fn extract_all_tag_inners(xml: &str, tag: &str) -> Vec<String> {
    let escaped = regex::escape(tag);
    let pat = format!(r"(?is)<{escaped}(?:\s[^>]*)?>(.*?)</{escaped}\s*>");
    let Ok(re) = Regex::new(&pat) else {
        return Vec::new();
    };
    re.captures_iter(xml)
        .filter_map(|c| c.get(1).map(|m| unwrap_cdata(m.as_str())))
        .filter(|s| !s.trim().is_empty())
        .collect()
}

fn extract_xml_attr(tag_html: &str, attr: &str) -> Option<String> {
    let pat = format!(r#"(?is)\b{}\s*=\s*(?:"([^"]*)"|'([^']*)')"#, regex::escape(attr));
    let re = Regex::new(&pat).ok()?;
    re.captures(tag_html).and_then(|c| {
        c.get(1)
            .or_else(|| c.get(2))
            .map(|m| decode_xml_entities(m.as_str()))
    })
}

fn extract_atom_link(entry_xml: &str) -> Option<String> {
    let re = Regex::new(r"(?is)<link\b([^>]*)/?>").ok()?;
    let mut fallback: Option<String> = None;
    for cap in re.captures_iter(entry_xml) {
        let attrs = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let Some(href) = extract_xml_attr(attrs, "href") else {
            continue;
        };
        let rel = extract_xml_attr(attrs, "rel").unwrap_or_default();
        if rel.is_empty() || rel.eq_ignore_ascii_case("alternate") {
            return Some(href);
        }
        if fallback.is_none() {
            fallback = Some(href);
        }
    }
    fallback
}

fn extract_atom_categories(entry_xml: &str) -> Vec<String> {
    let Ok(re) = Regex::new(r"(?is)<category\b([^>]*)/?>") else {
        return Vec::new();
    };
    re.captures_iter(entry_xml)
        .filter_map(|c| {
            let attrs = c.get(1)?.as_str();
            extract_xml_attr(attrs, "label").or_else(|| extract_xml_attr(attrs, "term"))
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn parse_feed_document(
    content: &str,
    base_url: &str,
    feed_id: &str,
    now_iso: &str,
) -> CoreResult<Vec<RssArticle>> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err(CoreError::Internal("Empty feed response".into()));
    }

    // JSON Feed (https://jsonfeed.org/version/1.1)
    if trimmed.starts_with('{') {
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if let Some(items) = val.get("items").and_then(Value::as_array) {
                let feed_lang = val
                    .get("language")
                    .and_then(Value::as_str)
                    .map(|s| s.chars().take(100).collect::<String>());
                let mut map: HashMap<String, RssArticle> = HashMap::new();
                for item in items.iter().take(500) {
                    let raw_url = item
                        .get("url")
                        .or_else(|| item.get("external_url"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let url = normalize_public_link(raw_url, base_url);
                    let raw_html = item
                        .get("content_html")
                        .or_else(|| item.get("summary"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let (html, extracted_plain) = strip_unsafe_and_extract_text(raw_html);
                    let plain = item
                        .get("content_text")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or(extracted_plain);
                    let raw_title = item.get("title").and_then(Value::as_str).unwrap_or("");
                    let (_, clean_title) = strip_unsafe_and_extract_text(raw_title);
                    let title = if clean_title.is_empty() {
                        "Untitled article".to_string()
                    } else {
                        clean_title.chars().take(1000).collect()
                    };
                    let authors: Vec<String> = item
                        .get("authors")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|a| a.get("name").and_then(Value::as_str))
                                .map(|s| s.chars().take(500).collect())
                                .take(50)
                                .collect()
                        })
                        .unwrap_or_default();
                    let categories: Vec<String> = item
                        .get("tags")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(|s| s.chars().take(500).collect())
                                .take(50)
                                .collect()
                        })
                        .unwrap_or_default();
                    let published_at = item
                        .get("date_published")
                        .or_else(|| item.get("date_modified"))
                        .and_then(Value::as_str)
                        .and_then(parse_feed_date);
                    let identity = item
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| url.clone())
                        .unwrap_or_else(|| format!("{title}\n{plain}"));
                    let id = sha256_hex(format!("{feed_id}\n{identity}").as_bytes())[..32].to_string();
                    map.insert(
                        id.clone(),
                        RssArticle {
                            id,
                            feed_id: feed_id.to_string(),
                            title,
                            url,
                            html,
                            text: plain.chars().take(128_000).collect(),
                            authors,
                            categories,
                            language: item
                                .get("language")
                                .and_then(Value::as_str)
                                .map(|s| s.chars().take(100).collect())
                                .or_else(|| feed_lang.clone()),
                            published_at,
                            first_seen_at: now_iso.to_string(),
                            read: false,
                        },
                    );
                }
                return Ok(map.into_values().collect());
            }
        }
    }

    // Reject obvious HTML error pages instead of silently wiping out with 0 items
    let head_lower: String = trimmed.chars().take(512).collect::<String>().to_ascii_lowercase();
    let is_xml_feed = head_lower.contains("<rss")
        || head_lower.contains("<feed")
        || head_lower.contains("<rdf:rdf")
        || head_lower.contains("<?xml");
    if !is_xml_feed {
        return Err(CoreError::Internal("Response is not a valid RSS or Atom feed".into()));
    }

    let feed_language = extract_tag_inner(trimmed, "language")
        .or_else(|| extract_tag_inner(trimmed, "dc:language"))
        .map(|s| s.trim().chars().take(100).collect::<String>())
        .filter(|s| !s.is_empty());

    let item_re = Regex::new(r"(?is)<item(?:\s[^>]*)?>(.*?)</item\s*>").unwrap();
    let entry_re = Regex::new(r"(?is)<entry(?:\s[^>]*)?>(.*?)</entry\s*>").unwrap();

    let is_atom = !item_re.is_match(trimmed) && entry_re.is_match(trimmed);
    let blocks: Vec<&str> = if is_atom {
        entry_re
            .captures_iter(trimmed)
            .filter_map(|c| c.get(1).map(|m| m.as_str()))
            .take(500)
            .collect()
    } else {
        item_re
            .captures_iter(trimmed)
            .filter_map(|c| c.get(1).map(|m| m.as_str()))
            .take(500)
            .collect()
    };

    let mut unique: HashMap<String, RssArticle> = HashMap::new();
    for block in blocks {
        let raw_link = if is_atom {
            extract_atom_link(block).or_else(|| extract_tag_inner(block, "link"))
        } else {
            extract_tag_inner(block, "link").or_else(|| extract_atom_link(block))
        };
        let url = raw_link
            .as_deref()
            .and_then(|l| normalize_public_link(l, base_url));

        let raw_body = extract_tag_inner(block, "content:encoded")
            .or_else(|| extract_tag_inner(block, "content"))
            .or_else(|| extract_tag_inner(block, "description"))
            .or_else(|| extract_tag_inner(block, "summary"))
            .unwrap_or_default();
        let (html, plain) = strip_unsafe_and_extract_text(&raw_body);

        let raw_title = extract_tag_inner(block, "title").unwrap_or_default();
        let (_, clean_title) = strip_unsafe_and_extract_text(&raw_title);
        let title = if clean_title.is_empty() {
            "Untitled article".to_string()
        } else {
            clean_title.chars().take(1000).collect()
        };

        let mut authors: Vec<String> = Vec::new();
        for author_xml in extract_all_tag_inners(block, "author") {
            let name = extract_tag_inner(&author_xml, "name").unwrap_or(author_xml);
            let cleaned = name.trim().chars().take(500).collect::<String>();
            if !cleaned.is_empty() {
                authors.push(cleaned);
            }
        }
        if authors.is_empty() {
            for creator in extract_all_tag_inners(block, "dc:creator") {
                let cleaned = creator.trim().chars().take(500).collect::<String>();
                if !cleaned.is_empty() {
                    authors.push(cleaned);
                }
            }
        }
        authors.truncate(50);

        let mut categories = extract_all_tag_inners(block, "category");
        if categories.is_empty() {
            categories = extract_atom_categories(block);
        }
        let categories: Vec<String> = categories
            .into_iter()
            .map(|c| c.trim().chars().take(500).collect::<String>())
            .filter(|c| !c.is_empty())
            .take(50)
            .collect();

        let published_at = extract_tag_inner(block, "pubDate")
            .or_else(|| extract_tag_inner(block, "published"))
            .or_else(|| extract_tag_inner(block, "updated"))
            .or_else(|| extract_tag_inner(block, "dc:date"))
            .as_deref()
            .and_then(parse_feed_date);

        let identity = extract_tag_inner(block, "id")
            .or_else(|| extract_tag_inner(block, "guid"))
            .filter(|s| !s.trim().is_empty())
            .or_else(|| url.clone())
            .unwrap_or_else(|| format!("{title}\n{plain}"));
        let id = sha256_hex(format!("{feed_id}\n{identity}").as_bytes())[..32].to_string();

        unique.insert(
            id.clone(),
            RssArticle {
                id,
                feed_id: feed_id.to_string(),
                title,
                url,
                html,
                text: plain.chars().take(128_000).collect(),
                authors,
                categories,
                language: feed_language.clone(),
                published_at,
                first_seen_at: now_iso.to_string(),
                read: false,
            },
        );
    }

    Ok(unique.into_values().collect())
}

// ---------------------------------------------------------------------------
// Network fetch via /usr/bin/curl (with SSRF check + conditional headers)
// ---------------------------------------------------------------------------

struct FetchFeedResult {
    articles: Option<Vec<RssArticle>>, // None on HTTP 304 Not Modified
    etag: Option<String>,
    last_modified: Option<String>,
}

fn fetch_feed_sync(feed: &RssFeed, prev: &RssCache) -> CoreResult<FetchFeedResult> {
    resolve_and_validate_public_url(&feed.url)?;

    let hdr_file = std::env::temp_dir().join(format!("cabinet-rss-hdr-{}.txt", Uuid::new_v4()));
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.args([
        "-sS",
        "-L",
        "--max-time",
        "20",
        "--connect-timeout",
        "10",
        "--max-redirs",
        "5",
        "--max-filesize",
        "5242880",
        "-A",
        "Cabinet-RSS/0.8 (+https://runcabinet.com)",
        "-H",
        "Accept: application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9, */*;q=0.5",
        "-D",
    ])
    .arg(&hdr_file)
    .args(["-w", "\n%{http_code}"]);

    if let Some(ref etag) = prev.etag {
        if !etag.trim().is_empty() {
            cmd.args(["-H", &format!("If-None-Match: {}", etag.trim())]);
        }
    }
    if let Some(ref lm) = prev.last_modified {
        if !lm.trim().is_empty() {
            cmd.args(["-H", &format!("If-Modified-Since: {}", lm.trim())]);
        }
    }
    cmd.arg(&feed.url);

    let output = cmd.output().map_err(CoreError::Io);
    let headers_raw = fs::read_to_string(&hdr_file).unwrap_or_default();
    let _ = fs::remove_file(&hdr_file);

    let output = output?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(CoreError::Internal(format!(
            "curl failed: {}",
            stderr.trim()
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (body, code_str) = match stdout.rsplit_once('\n') {
        Some((b, c)) => (b, c.trim()),
        None => ("", stdout.trim()),
    };
    let status_code = code_str.parse::<u16>().unwrap_or(0);

    // Parse ETag & Last-Modified from the final response block in headers_raw.
    let mut etag = prev.etag.clone();
    let mut last_modified = prev.last_modified.clone();
    for line in headers_raw.lines() {
        let trimmed = line.trim();
        if trimmed.to_ascii_lowercase().starts_with("http/") {
            etag = None;
            last_modified = None;
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "etag" && !val.is_empty() {
                etag = Some(val);
            } else if key == "last-modified" && !val.is_empty() {
                last_modified = Some(val);
            }
        }
    }

    if status_code == 304 {
        return Ok(FetchFeedResult {
            articles: None,
            etag: etag.or_else(|| prev.etag.clone()),
            last_modified: last_modified.or_else(|| prev.last_modified.clone()),
        });
    }
    if !(200..300).contains(&status_code) {
        return Err(CoreError::Internal(format!("HTTP {status_code}")));
    }

    let now_iso = Utc::now().to_rfc3339();
    let articles = parse_feed_document(body, &feed.url, &feed.id, &now_iso)?;
    Ok(FetchFeedResult {
        articles: Some(articles),
        etag,
        last_modified,
    })
}

// ---------------------------------------------------------------------------
// OPML helpers
// ---------------------------------------------------------------------------

pub fn export_opml(feeds: &[RssFeed]) -> String {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let mut by_folder: HashMap<String, Vec<&RssFeed>> = HashMap::new();
    for f in feeds {
        by_folder.entry(f.folder.clone()).or_default().push(f);
    }
    let mut folders: Vec<String> = by_folder.keys().cloned().collect();
    folders.sort();
    let mut out = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<opml version=\"2.0\">\n  <head><title>Cabinet RSS Feeds</title></head>\n  <body>\n",
    );
    for folder in folders {
        let Some(list) = by_folder.get(&folder) else {
            continue;
        };
        if !folder.is_empty() {
            out.push_str(&format!(
                "    <outline text=\"{}\" title=\"{}\">\n",
                esc(&folder),
                esc(&folder)
            ));
        }
        let indent = if folder.is_empty() { "    " } else { "      " };
        for feed in list {
            out.push_str(&format!(
                "{indent}<outline type=\"rss\" text=\"{}\" title=\"{}\" xmlUrl=\"{}\" />\n",
                esc(&feed.name),
                esc(&feed.name),
                esc(&feed.url)
            ));
        }
        if !folder.is_empty() {
            out.push_str("    </outline>\n");
        }
    }
    out.push_str("  </body>\n</opml>\n");
    out
}

pub fn parse_opml_import(
    content: &str,
    existing: &[RssFeed],
) -> (Vec<RssFeed>, usize, usize) {
    let existing_urls: HashSet<String> = existing.iter().map(|f| f.url.clone()).collect();
    let mut seen_urls = existing_urls;
    let mut added = Vec::new();
    let mut duplicates = 0usize;
    let mut invalid = 0usize;
    let now = Utc::now().to_rfc3339();

    let outline_re = Regex::new(r"(?is)<outline\b([^>]*)/?>").unwrap();
    for cap in outline_re.captures_iter(content) {
        let attrs = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let Some(raw_url) = extract_xml_attr(attrs, "xmlUrl")
            .or_else(|| extract_xml_attr(attrs, "xmlurl"))
        else {
            continue;
        };
        let url = raw_url.trim().to_string();
        if validate_public_http_url(&url).is_err() {
            invalid += 1;
            continue;
        }
        if seen_urls.contains(&url) {
            duplicates += 1;
            continue;
        }
        seen_urls.insert(url.clone());
        let name = extract_xml_attr(attrs, "title")
            .or_else(|| extract_xml_attr(attrs, "text"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| extract_host(&url).unwrap_or_else(|| url.clone()));
        added.push(RssFeed {
            id: Uuid::new_v4().to_string(),
            url,
            name: name.chars().take(200).collect(),
            folder: String::new(),
            enabled: true,
            added_at: now.clone(),
        });
    }
    (added, duplicates, invalid)
}

// ---------------------------------------------------------------------------
// RssManager — concurrent background refresh queue + automatic periodic sync
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct RssManager {
    data_dir: PathBuf,
    refreshing: Arc<Mutex<HashSet<String>>>,
    semaphore: Arc<Semaphore>,
}

impl RssManager {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            refreshing: Arc::new(Mutex::new(HashSet::new())),
            semaphore: Arc::new(Semaphore::new(6)),
        }
    }

    pub fn is_refreshing(&self, room: &str, feed: &RssFeed) -> bool {
        let key = format!("{room}:{}:{}", feed.id, feed.url);
        self.refreshing.lock().unwrap().contains(&key)
    }

    pub fn queue_refresh(&self, room: &str, feed: RssFeed) {
        let key = format!("{room}:{}:{}", feed.id, feed.url);
        {
            let mut set = self.refreshing.lock().unwrap();
            if set.contains(&key) {
                return;
            }
            set.insert(key.clone());
        }

        let data_dir = self.data_dir.clone();
        let room_str = room.to_string();
        let refreshing = Arc::clone(&self.refreshing);
        let semaphore = Arc::clone(&self.semaphore);

        tokio::spawn(async move {
            let _permit = semaphore.acquire_owned().await;
            let room_clone = room_str.clone();
            let feed_clone = feed.clone();
            let data_dir_clone = data_dir.clone();
            let _ = tokio::task::spawn_blocking(move || {
                refresh_single_feed_sync(&data_dir_clone, &room_clone, &feed_clone);
            })
            .await;
            refreshing.lock().unwrap().remove(&key);
        });
    }

    pub fn start_auto_refresh_loop(&self) {
        let manager = self.clone();
        tokio::spawn(async move {
            // Brief initial delay so startup stays instant, then tick every 60s.
            tokio::time::sleep(Duration::from_secs(5)).await;
            loop {
                manager.tick_due_feeds();
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
        });
    }

    pub fn tick_due_feeds(&self) {
        let rooms = crate::rooms::list_rooms(&self.data_dir, &self.data_dir)
            .map(|r| r.rooms)
            .unwrap_or_default();
        let now_ms = Utc::now().timestamp_millis();
        for room in rooms {
            let Ok(room_dir) = resolve_room_dir(&self.data_dir, &room.path) else {
                continue;
            };
            let config = read_rss_config(&room_dir);
            if !config.automatic {
                continue;
            }
            for feed in config.feeds.into_iter().filter(|f| f.enabled) {
                let cache = read_rss_cache(&room_dir, &feed.id);
                let due = match cache.next_attempt_at.as_deref().and_then(parse_timestamp_ms) {
                    Some(ts) => ts <= now_ms,
                    None => true,
                };
                if due {
                    self.queue_refresh(&room.path, feed);
                }
            }
        }
    }

    pub fn build_state(&self, room: &str) -> CoreResult<Value> {
        let room_key = if room.trim().is_empty() { "." } else { room.trim() };
        let room_dir = resolve_room_dir(&self.data_dir, room_key)?;
        let config = read_rss_config(&room_dir);
        let now_ms = Utc::now().timestamp_millis();

        let mut enriched_feeds = Vec::with_capacity(config.feeds.len());
        for feed in &config.feeds {
            let cache = read_rss_cache(&room_dir, &feed.id);
            let mut unread = 0usize;
            let mut excluded = 0usize;
            for article in &cache.articles {
                if matching_rules(article, &config.rules, &feed.folder, now_ms).is_empty() {
                    if !article.read {
                        unread += 1;
                    }
                } else {
                    excluded += 1;
                }
            }
            enriched_feeds.push(json!({
                "id": feed.id,
                "url": feed.url,
                "name": feed.name,
                "folder": feed.folder,
                "enabled": feed.enabled,
                "addedAt": feed.added_at,
                "unread": unread,
                "excluded": excluded,
                "checkedAt": cache.checked_at,
                "error": cache.error,
                "refreshing": self.is_refreshing(room_key, feed),
            }));
        }

        let mut next_runs = serde_json::Map::new();
        for brief in &config.briefs {
            if let Some(id) = brief.get("id").and_then(Value::as_str) {
                next_runs.insert(id.to_string(), Value::Null);
            }
        }
        let runs = read_brief_runs_summary(&room_dir);

        Ok(json!({
            "room": room_key,
            "nextRuns": Value::Object(next_runs),
            "config": config,
            "feeds": enriched_feeds,
            "runs": runs,
            "timezone": "UTC",
        }))
    }
}

fn refresh_single_feed_sync(data_dir: &Path, room: &str, feed: &RssFeed) {
    let Ok(room_dir) = resolve_room_dir(data_dir, room) else {
        return;
    };
    let previous = read_rss_cache(&room_dir, &feed.id);
    let fetch_result = fetch_feed_sync(feed, &previous);

    let config = read_rss_config(&room_dir);
    if !config
        .feeds
        .iter()
        .any(|f| f.id == feed.id && f.url == feed.url && f.enabled)
    {
        return;
    }

    let mut cache = read_rss_cache(&room_dir, &feed.id);
    let now = Utc::now();
    cache.checked_at = Some(now.to_rfc3339());

    match fetch_result {
        Ok(result) => {
            cache.error = None;
            cache.failures = Some(0);
            let next_ms = (config.interval_minutes.max(5) as i64) * 60_000;
            cache.next_attempt_at =
                Some((now + chrono::Duration::milliseconds(next_ms)).to_rfc3339());
            cache.etag = result.etag;
            cache.last_modified = result.last_modified;

            if let Some(incoming) = result.articles {
                let mut by_id: HashMap<String, RssArticle> = cache
                    .articles
                    .into_iter()
                    .map(|a| (a.id.clone(), a))
                    .collect();
                let mut seen: HashSet<String> = cache.seen.into_iter().collect();
                let deleted: HashSet<String> = cache
                    .deleted
                    .clone()
                    .unwrap_or_default()
                    .into_iter()
                    .collect();

                for mut article in incoming {
                    if deleted.contains(&article.id) {
                        continue;
                    }
                    if let Some(old) = by_id.get(&article.id) {
                        article.first_seen_at = old.first_seen_at.clone();
                        article.read = old.read;
                    } else if seen.contains(&article.id) {
                        article.read = true;
                    }
                    seen.insert(article.id.clone());
                    by_id.insert(article.id.clone(), article);
                }

                let mut merged: Vec<RssArticle> = by_id.into_values().collect();
                merged.sort_by(|a, b| {
                    let a_ts = a.published_at.as_deref().unwrap_or(&a.first_seen_at);
                    let b_ts = b.published_at.as_deref().unwrap_or(&b.first_seen_at);
                    b_ts.cmp(a_ts).then_with(|| a.id.cmp(&b.id))
                });
                let retention = config.retention.clamp(10, 2000);
                merged.truncate(retention);
                let mut total_bytes = 0usize;
                merged.retain(|article| {
                    let size = serde_json::to_vec(article).map(|v| v.len()).unwrap_or(0);
                    total_bytes += size;
                    total_bytes <= 20 * 1024 * 1024
                });
                cache.articles = merged;
                let mut seen_vec: Vec<String> = seen.into_iter().collect();
                if seen_vec.len() > 10_000 {
                    seen_vec.drain(..seen_vec.len() - 10_000);
                }
                cache.seen = seen_vec;
            }
        }
        Err(_) => {
            let failures = cache.failures.unwrap_or(0).saturating_add(1);
            cache.failures = Some(failures);
            cache.error =
                Some("Feed refresh failed. Check the URL or try again later".to_string());
            let backoff_ms = (60_000i64 * (1i64 << failures.min(10))).min(86_400_000);
            cache.next_attempt_at =
                Some((now + chrono::Duration::milliseconds(backoff_ms)).to_rfc3339());
        }
    }

    let _ = write_rss_cache(&room_dir, &feed.id, &cache);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rss2_and_atom_feeds_with_deterministic_ids() {
        let rss_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <channel>
            <title>Test Feed</title>
            <language>en</language>
            <item>
              <title><![CDATA[Hello &amp; World]]></title>
              <link>https://example.com/posts/1</link>
              <guid>post-1</guid>
              <pubDate>Tue, 06 Oct 2026 14:00:00 +0000</pubDate>
              <dc:creator>Ada</dc:creator>
              <category>AI</category>
              <content:encoded><![CDATA[<p>Body <b>text</b><script>alert(1)</script></p>]]></content:encoded>
            </item>
          </channel>
        </rss>"#;

        let items = parse_feed_document(
            rss_xml,
            "https://example.com/feed.xml",
            "feed-1",
            "2026-10-06T15:00:00Z",
        )
        .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "Hello & World");
        assert_eq!(items[0].url.as_deref(), Some("https://example.com/posts/1"));
        assert_eq!(items[0].authors, vec!["Ada"]);
        assert_eq!(items[0].categories, vec!["AI"]);
        assert!(!items[0].html.contains("<script>"));
        assert_eq!(items[0].text, "Body text");
        assert_eq!(
            items[0].id,
            sha256_hex(b"feed-1\npost-1")[..32]
        );

        let atom_xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <title>Atom Feed</title>
          <entry>
            <id>urn:uuid:1234</id>
            <title>Atom Entry</title>
            <link rel="alternate" href="https://example.org/atom/1" />
            <updated>2026-10-07T12:30:00Z</updated>
            <author><name>Grace</name></author>
            <category term="Rust" />
            <summary>Summary text</summary>
          </entry>
        </feed>"#;
        let entries = parse_feed_document(
            atom_xml,
            "https://example.org/atom.xml",
            "feed-2",
            "2026-10-07T13:00:00Z",
        )
        .unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].title, "Atom Entry");
        assert_eq!(entries[0].url.as_deref(), Some("https://example.org/atom/1"));
        assert_eq!(entries[0].authors, vec!["Grace"]);
        assert_eq!(entries[0].categories, vec!["Rust"]);
    }

    #[test]
    fn matches_exclusion_rules_and_roundtrips_opml() {
        let article = RssArticle {
            id: "a1".into(),
            feed_id: "f1".into(),
            title: "Sponsored Post: Buy Now".into(),
            url: Some("https://promo.example.com/ad".into()),
            html: "<p>Promo</p>".into(),
            text: "Promo".into(),
            authors: vec!["Bot".into()],
            categories: vec!["ads".into()],
            language: Some("en".into()),
            published_at: Some("2026-10-06T12:00:00Z".into()),
            first_seen_at: "2026-10-06T12:05:00Z".into(),
            read: false,
        };
        let rule = RssRule {
            id: "r1".into(),
            name: "Hide Sponsored".into(),
            enabled: true,
            needs_selection: None,
            feed_ids: vec![],
            folders: vec!["Tech".into()],
            mode: "all".into(),
            conditions: vec![RssCondition {
                field: "title".into(),
                operator: "contains".into(),
                value: "sponsored".into(),
            }],
        };
        let matched = matching_rules(&article, &[rule], "Tech/AI", 0);
        assert_eq!(matched, vec!["Hide Sponsored"]);

        let feeds = vec![RssFeed {
            id: "f1".into(),
            url: "https://example.com/rss.xml".into(),
            name: "Example".into(),
            folder: "News".into(),
            enabled: true,
            added_at: "2026-10-06T00:00:00Z".into(),
        }];
        let opml = export_opml(&feeds);
        let (added, dupes, invalid) = parse_opml_import(&opml, &[]);
        assert_eq!(added.len(), 1);
        assert_eq!(dupes, 0);
        assert_eq!(invalid, 0);
        assert_eq!(added[0].url, "https://example.com/rss.xml");
    }
}
