//! OPDS 1.x (Atom XML) & OPDS 2.0 (JSON) catalog client, parser, and 1-click
//! SSRF-safe EPUB downloader into a Cabinet room.

use std::fs;
use std::path::Path;
use std::process::Command;

use chrono::Utc;
use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use tempfile::NamedTempFile;
use uuid::Uuid;

use crate::db::CabinetDb;
use crate::error::{CoreError, CoreResult};
use crate::library::{LibraryItemDto, index_file_item};
use crate::path_policy::resolve_content_path;
use crate::ssrf::{resolve_and_validate_public_url, validate_public_http_url};

const OPDS_USER_AGENT: &str = "Cabinet-Library/1.0 (+https://runcabinet.com)";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpdsCatalogDto {
    pub id: String,
    pub name: String,
    pub url: String,
    pub description: Option<String>,
    pub kind: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpdsEntryDto {
    pub id: String,
    pub title: String,
    pub author: String,
    pub summary: Option<String>,
    pub cover_url: Option<String>,
    pub epub_url: Option<String>,
    pub navigation_url: Option<String>,
    pub published: Option<String>,
    pub language: Option<String>,
    pub categories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpdsFeedDto {
    pub title: String,
    pub feed_url: String,
    pub next_url: Option<String>,
    pub search_url: Option<String>,
    pub entries: Vec<OpdsEntryDto>,
}

pub fn list_opds_catalogs(db: &CabinetDb) -> CoreResult<Vec<OpdsCatalogDto>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, name, url, description, kind, created_at
             FROM opds_catalogs
             ORDER BY CASE WHEN kind = 'builtin' THEN 0 ELSE 1 END, created_at ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(OpdsCatalogDto {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    url: r.get(2)?,
                    description: r.get(3)?,
                    kind: r.get(4)?,
                    created_at: r.get(5)?,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
}

pub fn add_opds_catalog(
    db: &CabinetDb,
    name: &str,
    url: &str,
    description: Option<&str>,
) -> CoreResult<OpdsCatalogDto> {
    let trimmed_name = name.trim();
    let trimmed_url = url.trim();
    if trimmed_name.is_empty() {
        return Err(CoreError::InvalidPath("Catalog name is required".into()));
    }
    validate_public_http_url(trimmed_url)?;
    let id = format!("opds-{}", Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let desc = description
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO opds_catalogs (id, name, url, description, kind, created_at)
             VALUES (?1, ?2, ?3, ?4, 'custom', ?5)",
            params![id, trimmed_name, trimmed_url, desc, now],
        )?;
        Ok(OpdsCatalogDto {
            id,
            name: trimmed_name.to_string(),
            url: trimmed_url.to_string(),
            description: desc,
            kind: "custom".to_string(),
            created_at: now,
        })
    })
}

pub fn delete_opds_catalog(db: &CabinetDb, id: &str) -> CoreResult<()> {
    db.with_conn(|conn| {
        conn.execute(
            "DELETE FROM opds_catalogs WHERE id = ?1 AND kind != 'builtin'",
            params![id],
        )?;
        Ok(())
    })
}

/// Resolve a potentially relative `href` against an absolute HTTP(S) `base_url`.
pub fn resolve_relative_url(base_url: &str, href: &str) -> Option<String> {
    let h = href.trim();
    if h.is_empty() {
        return None;
    }
    if h.starts_with("http://") || h.starts_with("https://") {
        return Some(h.to_string());
    }
    let (scheme, rest) = if let Some(r) = base_url.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = base_url.strip_prefix("http://") {
        ("http", r)
    } else {
        return None;
    };
    if let Some(proto_rel) = h.strip_prefix("//") {
        return Some(format!("{scheme}://{proto_rel}"));
    }
    let (origin_host, base_path_full) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let origin = format!("{scheme}://{origin_host}");
    if h.starts_with('/') {
        return Some(format!("{origin}{h}"));
    }
    let base_path_no_query = base_path_full
        .split(['?', '#'])
        .next()
        .unwrap_or("/");
    let dir = match base_path_no_query.rfind('/') {
        Some(idx) => &base_path_no_query[..=idx],
        None => "/",
    };
    let combined = format!("{dir}{h}");
    // Normalize `./` and `../` segments.
    let (path_part, suffix) = match combined.find(['?', '#']) {
        Some(idx) => (&combined[..idx], &combined[idx..]),
        None => (combined.as_str(), ""),
    };
    let mut stack: Vec<&str> = Vec::new();
    for seg in path_part.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            other => stack.push(other),
        }
    }
    let trailing_slash = path_part.ends_with('/') && !stack.is_empty();
    let normalized = if stack.is_empty() {
        "/".to_string()
    } else if trailing_slash {
        format!("/{}/", stack.join("/"))
    } else {
        format!("/{}", stack.join("/"))
    };
    Some(format!("{origin}{normalized}{suffix}"))
}

fn attr_value(e: &BytesStart<'_>, name: &[u8]) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.as_ref().eq_ignore_ascii_case(name) {
            if let Ok(v) = attr.unescape_value() {
                return Some(v.into_owned());
            }
        }
    }
    None
}

fn local_name_lower(bytes: &[u8]) -> String {
    let raw = String::from_utf8_lossy(bytes);
    match raw.rsplit_once(':') {
        Some((_, local)) => local.to_ascii_lowercase(),
        None => raw.to_ascii_lowercase(),
    }
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Parse an OPDS 1.x Atom XML feed into normalized entries.
pub fn parse_opds_atom_xml(xml: &str, base_url: &str) -> CoreResult<OpdsFeedDto> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut feed_title = String::new();
    let mut next_url: Option<String> = None;
    let mut search_url: Option<String> = None;
    let mut entries: Vec<OpdsEntryDto> = Vec::new();

    let mut in_entry = false;
    let mut in_author = false;
    let mut current_tag: Option<String> = None;
    let mut text_buf = String::new();

    // Per-entry accumulators
    let mut entry_id = String::new();
    let mut entry_title = String::new();
    let mut entry_authors: Vec<String> = Vec::new();
    let mut entry_summary: Option<String> = None;
    let mut entry_cover: Option<String> = None;
    let mut entry_cover_is_thumb = false;
    let mut entry_epub: Option<String> = None;
    let mut entry_nav: Option<String> = None;
    let mut entry_published: Option<String> = None;
    let mut entry_lang: Option<String> = None;
    let mut entry_categories: Vec<String> = Vec::new();

    let process_link = |e: &BytesStart<'_>,
                            in_entry_flag: bool,
                            next_u: &mut Option<String>,
                            search_u: &mut Option<String>,
                            cover_u: &mut Option<String>,
                            cover_thumb: &mut bool,
                            epub_u: &mut Option<String>,
                            nav_u: &mut Option<String>| {
        let Some(href_raw) = attr_value(e, b"href") else {
            return;
        };
        let Some(resolved) = resolve_relative_url(base_url, &href_raw) else {
            return;
        };
        let rel = attr_value(e, b"rel").unwrap_or_default().to_ascii_lowercase();
        let mime = attr_value(e, b"type").unwrap_or_default().to_ascii_lowercase();

        if !in_entry_flag {
            if rel == "next" && next_u.is_none() {
                *next_u = Some(resolved);
            } else if rel == "search" && search_u.is_none() {
                if mime.contains("atom+xml") || resolved.contains("{searchTerms}") {
                    *search_u = Some(resolved);
                }
            }
            return;
        }

        // Cover image
        if rel.contains("opds-spec.org/image/thumbnail") || rel == "http://opds-spec.org/thumbnail"
        {
            if cover_u.is_none() {
                *cover_u = Some(resolved.clone());
                *cover_thumb = true;
            }
        } else if rel.contains("opds-spec.org/image")
            || (mime.starts_with("image/") && (rel.is_empty() || rel.contains("cover")))
        {
            if cover_u.is_none() || *cover_thumb {
                *cover_u = Some(resolved.clone());
                *cover_thumb = false;
            }
        }

        // Direct EPUB acquisition link
        if mime.contains("application/epub+zip") {
            let is_sample = rel.contains("sample");
            if !is_sample && (epub_u.is_none() || rel.contains("open-access")) {
                *epub_u = Some(resolved.clone());
            }
        }

        // Navigation / subsection feed link
        if (mime.contains("application/atom+xml") || mime.contains("application/opds+json"))
            && rel != "self"
            && rel != "alternate"
            && !rel.contains("acquisition")
        {
            if nav_u.is_none() || rel == "subsection" {
                *nav_u = Some(resolved);
            }
        }
    };

    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let tag = local_name_lower(e.name().as_ref());
                if tag == "entry" {
                    in_entry = true;
                    in_author = false;
                    entry_id.clear();
                    entry_title.clear();
                    entry_authors.clear();
                    entry_summary = None;
                    entry_cover = None;
                    entry_cover_is_thumb = false;
                    entry_epub = None;
                    entry_nav = None;
                    entry_published = None;
                    entry_lang = None;
                    entry_categories.clear();
                } else if in_entry && tag == "author" {
                    in_author = true;
                } else if tag == "link" {
                    process_link(
                        e,
                        in_entry,
                        &mut next_url,
                        &mut search_url,
                        &mut entry_cover,
                        &mut entry_cover_is_thumb,
                        &mut entry_epub,
                        &mut entry_nav,
                    );
                } else if in_entry && tag == "category" {
                    if let Some(cat) = attr_value(e, b"label").or_else(|| attr_value(e, b"term")) {
                        let c = cat.trim();
                        if !c.is_empty() && !entry_categories.iter().any(|x| x == c) {
                            entry_categories.push(c.to_string());
                        }
                    }
                } else {
                    current_tag = Some(tag);
                    text_buf.clear();
                }
            }
            Ok(Event::Empty(ref e)) => {
                let tag = local_name_lower(e.name().as_ref());
                if tag == "link" {
                    process_link(
                        e,
                        in_entry,
                        &mut next_url,
                        &mut search_url,
                        &mut entry_cover,
                        &mut entry_cover_is_thumb,
                        &mut entry_epub,
                        &mut entry_nav,
                    );
                } else if in_entry && tag == "category" {
                    if let Some(cat) = attr_value(e, b"label").or_else(|| attr_value(e, b"term")) {
                        let c = cat.trim();
                        if !c.is_empty() && !entry_categories.iter().any(|x| x == c) {
                            entry_categories.push(c.to_string());
                        }
                    }
                }
            }
            Ok(Event::Text(ref e)) => {
                if current_tag.is_some() {
                    if let Ok(t) = e.unescape() {
                        text_buf.push_str(&t);
                    }
                }
            }
            Ok(Event::CData(ref e)) => {
                if current_tag.is_some() {
                    text_buf.push_str(&String::from_utf8_lossy(e.as_ref()));
                }
            }
            Ok(Event::End(ref e)) => {
                let tag = local_name_lower(e.name().as_ref());
                if tag == "entry" && in_entry {
                    let title = entry_title.trim().to_string();
                    if !title.is_empty() && (entry_epub.is_some() || entry_nav.is_some()) {
                        let id = if entry_id.trim().is_empty() {
                            format!("entry-{}", entries.len() + 1)
                        } else {
                            entry_id.trim().to_string()
                        };
                        let author = if entry_authors.is_empty() {
                            String::new()
                        } else {
                            entry_authors.join(", ")
                        };
                        entries.push(OpdsEntryDto {
                            id,
                            title,
                            author,
                            summary: entry_summary.take(),
                            cover_url: entry_cover.take(),
                            epub_url: entry_epub.take(),
                            navigation_url: entry_nav.take(),
                            published: entry_published.take(),
                            language: entry_lang.take(),
                            categories: std::mem::take(&mut entry_categories),
                        });
                    }
                    in_entry = false;
                    in_author = false;
                    current_tag = None;
                    text_buf.clear();
                } else if tag == "author" && in_entry {
                    in_author = false;
                } else if current_tag.as_deref() == Some(tag.as_str()) {
                    let val = text_buf.trim().to_string();
                    if !val.is_empty() {
                        if !in_entry {
                            if tag == "title" && feed_title.is_empty() {
                                feed_title = val;
                            }
                        } else if in_author {
                            if tag == "name" {
                                entry_authors.push(val);
                            }
                        } else {
                            match tag.as_str() {
                                "id" => entry_id = val,
                                "title" => entry_title = val,
                                "summary" => entry_summary = Some(strip_html_tags(&val)),
                                "content" if entry_summary.is_none() => {
                                    entry_summary = Some(strip_html_tags(&val));
                                }
                                "published" | "issued" => entry_published = Some(val),
                                "updated" if entry_published.is_none() => {
                                    entry_published = Some(val);
                                }
                                "language" => entry_lang = Some(val),
                                _ => {}
                            }
                        }
                    }
                    current_tag = None;
                    text_buf.clear();
                }
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(CoreError::Internal(format!(
                    "Failed to parse OPDS XML feed: {err}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    if feed_title.is_empty() {
        feed_title = "OPDS Catalog".to_string();
    }

    Ok(OpdsFeedDto {
        title: feed_title,
        feed_url: base_url.to_string(),
        next_url,
        search_url,
        entries,
    })
}

fn json_string_or_localized(val: &JsonValue) -> Option<String> {
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        return if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }
    if let Some(obj) = val.as_object() {
        if let Some(en) = obj.get("en").and_then(JsonValue::as_str) {
            return Some(en.trim().to_string());
        }
        for v in obj.values() {
            if let Some(s) = v.as_str() {
                return Some(s.trim().to_string());
            }
        }
    }
    None
}

fn extract_opds2_authors(val: &JsonValue) -> String {
    let mut out = Vec::new();
    match val {
        JsonValue::String(s) => {
            if !s.trim().is_empty() {
                out.push(s.trim().to_string());
            }
        }
        JsonValue::Object(obj) => {
            if let Some(name) = obj.get("name").and_then(json_string_or_localized) {
                out.push(name);
            }
        }
        JsonValue::Array(arr) => {
            for item in arr {
                let s = extract_opds2_authors(item);
                if !s.is_empty() {
                    out.push(s);
                }
            }
        }
        _ => {}
    }
    out.join(", ")
}

/// Parse an OPDS 2.0 JSON feed into normalized entries.
pub fn parse_opds2_json(raw: &str, base_url: &str) -> CoreResult<OpdsFeedDto> {
    let v: JsonValue = serde_json::from_str(raw)
        .map_err(|e| CoreError::Internal(format!("Invalid OPDS 2.0 JSON: {e}")))?;

    let title = v
        .get("metadata")
        .and_then(|m| m.get("title"))
        .and_then(json_string_or_localized)
        .unwrap_or_else(|| "OPDS Catalog".to_string());

    let mut next_url: Option<String> = None;
    let mut search_url: Option<String> = None;
    if let Some(links) = v.get("links").and_then(JsonValue::as_array) {
        for link in links {
            let rel = link
                .get("rel")
                .and_then(JsonValue::as_str)
                .unwrap_or_default()
                .to_ascii_lowercase();
            let href = link.get("href").and_then(JsonValue::as_str).unwrap_or("");
            if let Some(resolved) = resolve_relative_url(base_url, href) {
                if rel == "next" && next_url.is_none() {
                    next_url = Some(resolved);
                } else if rel == "search" && search_url.is_none() {
                    search_url = Some(resolved);
                }
            }
        }
    }

    let mut entries = Vec::new();

    if let Some(navs) = v.get("navigation").and_then(JsonValue::as_array) {
        for (idx, nav) in navs.iter().enumerate() {
            let Some(nav_title) = nav.get("title").and_then(json_string_or_localized) else {
                continue;
            };
            let Some(href) = nav.get("href").and_then(JsonValue::as_str) else {
                continue;
            };
            let Some(resolved) = resolve_relative_url(base_url, href) else {
                continue;
            };
            entries.push(OpdsEntryDto {
                id: format!("nav-{idx}"),
                title: nav_title,
                author: String::new(),
                summary: None,
                cover_url: None,
                epub_url: None,
                navigation_url: Some(resolved),
                published: None,
                language: None,
                categories: Vec::new(),
            });
        }
    }

    if let Some(pubs) = v.get("publications").and_then(JsonValue::as_array) {
        for (idx, pub_item) in pubs.iter().enumerate() {
            let meta = pub_item.get("metadata").unwrap_or(&JsonValue::Null);
            let Some(pub_title) = meta.get("title").and_then(json_string_or_localized) else {
                continue;
            };
            let id = meta
                .get("identifier")
                .and_then(JsonValue::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("pub-{idx}"));
            let author = meta
                .get("author")
                .map(extract_opds2_authors)
                .unwrap_or_default();
            let summary = meta
                .get("description")
                .and_then(json_string_or_localized)
                .map(|s| strip_html_tags(&s));
            let published = meta
                .get("published")
                .and_then(JsonValue::as_str)
                .map(str::to_string);
            let language = meta
                .get("language")
                .and_then(JsonValue::as_str)
                .map(str::to_string);

            let mut cover_url = None;
            if let Some(imgs) = pub_item.get("images").and_then(JsonValue::as_array) {
                for img in imgs {
                    if let Some(href) = img.get("href").and_then(JsonValue::as_str) {
                        if let Some(r) = resolve_relative_url(base_url, href) {
                            cover_url = Some(r);
                            break;
                        }
                    }
                }
            }

            let mut epub_url = None;
            if let Some(links) = pub_item.get("links").and_then(JsonValue::as_array) {
                for link in links {
                    let mime = link
                        .get("type")
                        .and_then(JsonValue::as_str)
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    if mime.contains("application/epub+zip") {
                        if let Some(href) = link.get("href").and_then(JsonValue::as_str) {
                            if let Some(r) = resolve_relative_url(base_url, href) {
                                epub_url = Some(r);
                                break;
                            }
                        }
                    }
                }
            }

            entries.push(OpdsEntryDto {
                id,
                title: pub_title,
                author,
                summary,
                cover_url,
                epub_url,
                navigation_url: None,
                published,
                language,
                categories: Vec::new(),
            });
        }
    }

    Ok(OpdsFeedDto {
        title,
        feed_url: base_url.to_string(),
        next_url,
        search_url,
        entries,
    })
}

/// Fetch and parse an OPDS 1.x or 2.0 feed via SSRF-checked `/usr/bin/curl`.
pub fn fetch_opds_feed(raw_url: &str) -> CoreResult<OpdsFeedDto> {
    let trimmed = raw_url.trim();
    resolve_and_validate_public_url(trimmed)?;

    let output = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "-L",
            "--max-time",
            "20",
            "--connect-timeout",
            "10",
            "--max-redirs",
            "5",
            "--max-filesize",
            "10485760",
            "-A",
            OPDS_USER_AGENT,
            "-H",
            "Accept: application/atom+xml, application/opds+json, application/xml, text/xml;q=0.9, application/json;q=0.8, */*;q=0.5",
            "-w",
            "\n%{http_code}",
            trimmed,
        ])
        .output()
        .map_err(CoreError::Io)?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(CoreError::Internal(format!(
            "Failed to fetch OPDS feed: {}",
            stderr.trim()
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let (body, code_str) = stdout
        .rsplit_once('\n')
        .unwrap_or((stdout.as_ref(), "200"));
    let status: u16 = code_str.trim().parse().unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(CoreError::Internal(format!(
            "OPDS server returned HTTP {status}"
        )));
    }

    let trimmed_body = body.trim_start();
    if trimmed_body.starts_with('{') {
        parse_opds2_json(trimmed_body, trimmed)
    } else {
        parse_opds_atom_xml(trimmed_body, trimmed)
    }
}

fn sanitize_epub_stem(title: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() || ch == ' ' || ch == '-' || ch == '_' {
            if ch == '-' {
                if !last_dash {
                    out.push(ch);
                }
                last_dash = true;
            } else {
                out.push(ch);
                last_dash = false;
            }
        }
    }
    let cleaned = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = cleaned.chars().take(100).collect();
    let trimmed = truncated.trim().trim_matches(['.', '-']);
    if trimmed.is_empty() {
        format!("book-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        trimmed.to_string()
    }
}

/// Download a remote EPUB from an OPDS acquisition URL with full SSRF validation,
/// ZIP verification, atomic write into `<room>/Books/<title>.epub`, and Library indexing.
pub fn download_opds_epub_to_room(
    data_dir: &Path,
    db: &CabinetDb,
    raw_url: &str,
    title: &str,
    room_path: Option<&str>,
) -> CoreResult<LibraryItemDto> {
    let trimmed = raw_url.trim();
    resolve_and_validate_public_url(trimmed)?;

    let room_norm = room_path
        .map(str::trim)
        .filter(|r| !r.is_empty() && *r != "." && *r != "__root__");

    let base_dir_vpath = match room_norm {
        Some(r) => format!("{}/Books", r.trim_matches('/')),
        None => "Books".to_string(),
    };
    let dest_dir_abs = resolve_content_path(data_dir, &base_dir_vpath)?;
    fs::create_dir_all(&dest_dir_abs)?;

    let stem = sanitize_epub_stem(title);
    let mut candidate_vpath = format!("{base_dir_vpath}/{stem}.epub");
    let mut candidate_abs = resolve_content_path(data_dir, &candidate_vpath)?;
    let mut counter = 2usize;
    while candidate_abs.exists() && counter < 1000 {
        candidate_vpath = format!("{base_dir_vpath}/{stem} ({counter}).epub");
        candidate_abs = resolve_content_path(data_dir, &candidate_vpath)?;
        counter += 1;
    }

    let tmp_download = NamedTempFile::new_in(&dest_dir_abs)?;
    let tmp_path = tmp_download.path().to_path_buf();

    let output = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "-L",
            "--max-time",
            "60",
            "--connect-timeout",
            "15",
            "--max-redirs",
            "6",
            "--max-filesize",
            "209715200",
            "-A",
            OPDS_USER_AGENT,
            "-o",
        ])
        .arg(&tmp_path)
        .args(["-w", "%{http_code}", trimmed])
        .output()
        .map_err(CoreError::Io)?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(CoreError::Internal(format!(
            "Failed to download EPUB: {}",
            stderr.trim()
        )));
    }
    let status: u16 = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(CoreError::Internal(format!(
            "EPUB download returned HTTP {status}"
        )));
    }

    // Verify ZIP/EPUB magic header (`PK\x03\x04`) before persisting.
    let head = fs::read(&tmp_path)?;
    if head.len() < 4 || &head[..4] != b"PK\x03\x04" {
        return Err(CoreError::InvalidPath(
            "Downloaded file is not a valid EPUB archive".into(),
        ));
    }

    tmp_download
        .persist(&candidate_abs)
        .map_err(|e| CoreError::Io(e.error))?;

    index_file_item(data_dir, db, &candidate_vpath)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_opds_urls() {
        assert_eq!(
            resolve_relative_url("https://standardebooks.org/feeds/opds", "/ebooks/test.epub"),
            Some("https://standardebooks.org/ebooks/test.epub".to_string())
        );
        assert_eq!(
            resolve_relative_url(
                "https://standardebooks.org/feeds/opds/new-releases",
                "subjects/fiction"
            ),
            Some("https://standardebooks.org/feeds/opds/subjects/fiction".to_string())
        );
        assert_eq!(
            resolve_relative_url(
                "https://example.org/a/b/feed.xml",
                "../books/demo.epub?v=1"
            ),
            Some("https://example.org/a/books/demo.epub?v=1".to_string())
        );
    }

    #[test]
    fn parses_opds_atom_xml_books_and_subsections() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/">
          <title>Standard Ebooks - New Releases</title>
          <link rel="next" href="/feeds/opds/new-releases?page=2" type="application/atom+xml"/>
          <link rel="search" href="/feeds/opds/search?query={searchTerms}" type="application/atom+xml"/>
          <entry>
            <id>urn:book:1</id>
            <title>Meditations</title>
            <author><name>Marcus Aurelius</name></author>
            <summary type="html">&lt;p&gt;Stoic reflections.&lt;/p&gt;</summary>
            <dc:language>en-US</dc:language>
            <category label="Philosophy" term="philosophy"/>
            <link rel="http://opds-spec.org/image/thumbnail" type="image/jpeg" href="/covers/med-thumb.jpg"/>
            <link rel="http://opds-spec.org/image" type="image/jpeg" href="/covers/med.jpg"/>
            <link rel="http://opds-spec.org/acquisition/open-access" type="application/epub+zip" href="/ebooks/meditations.epub"/>
          </entry>
          <entry>
            <id>urn:nav:philosophy</id>
            <title>Philosophy</title>
            <link rel="subsection" type="application/atom+xml;profile=opds-catalog" href="/feeds/opds/subjects/philosophy"/>
          </entry>
        </feed>"#;

        let feed = parse_opds_atom_xml(xml, "https://standardebooks.org/feeds/opds/new-releases")
            .unwrap();
        assert_eq!(feed.title, "Standard Ebooks - New Releases");
        assert_eq!(
            feed.next_url.as_deref(),
            Some("https://standardebooks.org/feeds/opds/new-releases?page=2")
        );
        assert_eq!(feed.entries.len(), 2);
        assert_eq!(feed.entries[0].title, "Meditations");
        assert_eq!(feed.entries[0].author, "Marcus Aurelius");
        assert_eq!(feed.entries[0].summary.as_deref(), Some("Stoic reflections."));
        assert_eq!(
            feed.entries[0].cover_url.as_deref(),
            Some("https://standardebooks.org/covers/med.jpg")
        );
        assert_eq!(
            feed.entries[0].epub_url.as_deref(),
            Some("https://standardebooks.org/ebooks/meditations.epub")
        );
        assert_eq!(feed.entries[0].categories, vec!["Philosophy"]);
        assert_eq!(
            feed.entries[1].navigation_url.as_deref(),
            Some("https://standardebooks.org/feeds/opds/subjects/philosophy")
        );
    }

    #[test]
    fn parses_opds2_json_feed() {
        let json = r#"{
            "metadata": { "title": "My OPDS 2.0 Server" },
            "links": [
                { "rel": "next", "href": "/opds/v2?page=2", "type": "application/opds+json" }
            ],
            "navigation": [
                { "title": "All Books", "href": "/opds/v2/all" }
            ],
            "publications": [
                {
                    "metadata": {
                        "identifier": "urn:isbn:123",
                        "title": "The Art of War",
                        "author": [{ "name": "Sun Tzu" }],
                        "description": "Classic military treatise."
                    },
                    "images": [{ "href": "/covers/art.jpg", "type": "image/jpeg" }],
                    "links": [{ "href": "/books/art.epub", "type": "application/epub+zip" }]
                }
            ]
        }"#;

        let feed = parse_opds2_json(json, "https://books.example.com/opds/v2").unwrap();
        assert_eq!(feed.title, "My OPDS 2.0 Server");
        assert_eq!(
            feed.next_url.as_deref(),
            Some("https://books.example.com/opds/v2?page=2")
        );
        assert_eq!(feed.entries.len(), 2);
        assert_eq!(
            feed.entries[0].navigation_url.as_deref(),
            Some("https://books.example.com/opds/v2/all")
        );
        assert_eq!(feed.entries[1].title, "The Art of War");
        assert_eq!(feed.entries[1].author, "Sun Tzu");
        assert_eq!(
            feed.entries[1].epub_url.as_deref(),
            Some("https://books.example.com/books/art.epub")
        );
    }

    #[test]
    fn rejects_private_ssrf_urls_for_opds_catalogs() {
        let db = CabinetDb::open_in_memory().unwrap();
        assert!(add_opds_catalog(&db, "Local", "http://127.0.0.1:8080/opds", None).is_err());
        assert!(add_opds_catalog(&db, "Meta", "http://169.254.169.254/latest", None).is_err());
        let added = add_opds_catalog(&db, "Public", "https://example.org/opds.xml", None).unwrap();
        let list = list_opds_catalogs(&db).unwrap();
        assert!(list.iter().any(|c| c.id == added.id));
        delete_opds_catalog(&db, &added.id).unwrap();
    }
}
