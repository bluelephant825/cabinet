//! Native EPUB metadata, cover thumbnail, pre-parser, and lazy entry reader.
//!
//! Adapted from Theorem (`https://github.com/bluelephant825/Theorem`, MIT License):
//! `src-tauri/src/epub_parser.rs`, `src-tauri/src/epub_entries.rs`, and
//! `src-tauri/src/batch_ingest/metadata.rs`.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Cursor, Read};
use std::path::Path;

use image::GenericImageView;
use image::codecs::jpeg::JpegEncoder;
use quick_xml::Reader;
use quick_xml::events::Event;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};

const MAX_ENTRY_BYTES: usize = 32 * 1024 * 1024;
const MAX_XML_BYTES: usize = 16 * 1024 * 1024;
const COVER_MAX_W: u32 = 360;
const COVER_MAX_H: u32 = 540;
const COVER_JPEG_QUALITY: u8 = 75;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TocItemDto {
    pub label: String,
    pub href: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subitems: Option<Vec<TocItemDto>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubMetadata {
    pub title: String,
    pub author: String,
    pub description: Option<String>,
    pub publisher: Option<String>,
    pub published_date: Option<String>,
    pub language: Option<String>,
    pub isbn: Option<String>,
    pub series: Option<String>,
    pub series_index: Option<f64>,
    #[serde(skip)]
    pub cover_jpeg: Option<Vec<u8>>,
    pub toc: Vec<TocItemDto>,
}

/// Exact wire payload consumed by `foliate-js-runtime/view.js` (`ZipPrefetch`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZipPrefetch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opf_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opf: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nav_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nav: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ncx_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ncx: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encryption: Option<String>,
    pub sizes: HashMap<String, u64>,
    #[serde(skip_serializing_if = "HashMap::is_empty", default)]
    pub sections: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub toc: Option<Vec<TocItemDto>>,
}

fn strip_xml_bom(bytes: &[u8]) -> Cow<'_, [u8]> {
    if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        return Cow::Borrowed(&bytes[3..]);
    }
    if bytes.len() >= 2 {
        let be = bytes[0] == 0xFE && bytes[1] == 0xFF;
        let le = bytes[0] == 0xFF && bytes[1] == 0xFE;
        if be || le {
            let body = &bytes[2..];
            let mut units = Vec::with_capacity(body.len() / 2);
            for chunk in body.chunks_exact(2) {
                units.push(if be {
                    u16::from_be_bytes([chunk[0], chunk[1]])
                } else {
                    u16::from_le_bytes([chunk[0], chunk[1]])
                });
            }
            return Cow::Owned(String::from_utf16_lossy(&units).into_bytes());
        }
    }
    Cow::Borrowed(bytes)
}

fn local_name(bytes: &[u8]) -> &[u8] {
    match bytes.iter().rposition(|b| *b == b':') {
        Some(idx) => &bytes[idx + 1..],
        None => bytes,
    }
}

fn percent_decode_path(input: &str) -> Cow<'_, str> {
    if !input.as_bytes().contains(&b'%') {
        return Cow::Borrowed(input);
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    Cow::Owned(String::from_utf8_lossy(&out).into_owned())
}

fn normalize_zip_segments(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let normalized = path.replace('\\', "/");
    for seg in normalized.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn resolve_relative(base: &str, target: &str) -> String {
    let raw = target.split(['?', '#']).next().unwrap_or(target);
    let normalized_base = base.replace('\\', "/");
    let decoded = percent_decode_path(raw);
    let rel = decoded.as_ref().trim();
    if let Some(stripped) = rel.strip_prefix('/') {
        return normalize_zip_segments(stripped);
    }
    let combined = match normalized_base.rfind('/') {
        Some(pos) => format!("{}/{}", &normalized_base[..pos], rel),
        None => rel.to_string(),
    };
    normalize_zip_segments(&combined)
}

fn resolve_epub_href(base: &str, target: &str) -> String {
    let clean_target = target.trim();
    if clean_target.is_empty() {
        return String::new();
    }
    if clean_target.starts_with("http://")
        || clean_target.starts_with("https://")
        || clean_target.starts_with("data:")
    {
        return clean_target.to_string();
    }
    let (file_part, fragment_part) = match clean_target.find('#') {
        Some(pos) => (&clean_target[..pos], &clean_target[pos..]),
        None => (clean_target, ""),
    };
    let resolved = if file_part.is_empty() {
        normalize_zip_segments(base)
    } else {
        resolve_relative(base, file_part)
    };
    format!("{resolved}{fragment_part}")
}

fn normalize_label_text(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn read_zip_bytes_by_name<R: Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    name: &str,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    let clean = name.trim_start_matches('/').trim_start_matches("./");
    let decoded = percent_decode_path(clean);

    let index = archive
        .index_for_name(name)
        .or_else(|| archive.index_for_name(clean))
        .or_else(|| archive.index_for_name(decoded.as_ref()))
        .or_else(|| {
            let mut found = None;
            for i in 0..archive.len() {
                if let Ok(f) = archive.by_index_raw(i) {
                    let f_clean = f.name().trim_start_matches('/').trim_start_matches("./");
                    if f_clean.eq_ignore_ascii_case(clean)
                        || f_clean.eq_ignore_ascii_case(decoded.as_ref())
                    {
                        found = Some(i);
                        break;
                    }
                }
            }
            found
        })?;

    let file = archive.by_index(index).ok()?;
    let cap = usize::try_from(file.size()).unwrap_or(max_bytes).min(max_bytes);
    let mut buf = Vec::with_capacity(cap);
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() > max_bytes {
        return None;
    }
    Some(buf)
}

fn read_zip_text_by_name<R: Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    name: &str,
) -> Option<String> {
    let bytes = read_zip_bytes_by_name(archive, name, MAX_XML_BYTES)?;
    let normalized = strip_xml_bom(&bytes);
    Some(String::from_utf8_lossy(normalized.as_ref()).into_owned())
}

fn extract_opf_path_from_container(xml: &str) -> Option<String> {
    let normalized = strip_xml_bom(xml.as_bytes());
    let mut reader = Reader::from_reader(normalized.as_ref());
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) => {
                if local_name(e.name().as_ref()) == b"rootfile" {
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref() == b"full-path" {
                            let val = String::from_utf8_lossy(&attr.value).trim().to_string();
                            if !val.is_empty() {
                                return Some(val);
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    None
}

fn find_opf_path<R: Read + std::io::Seek>(archive: &mut zip::ZipArchive<R>) -> Option<String> {
    if let Some(container) = read_zip_text_by_name(archive, "META-INF/container.xml") {
        if let Some(path) = extract_opf_path_from_container(&container) {
            return Some(path);
        }
    }
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index_raw(i) {
            let name = entry.name();
            if name.to_ascii_lowercase().ends_with(".opf") {
                return Some(name.to_string());
            }
        }
    }
    None
}

/// Detect non-font DRM encryption inside `META-INF/encryption.xml`.
/// Font obfuscation (`http://www.idpf.org/2008/embedding` / Adobe font mangling) is allowed.
fn has_blocking_drm(encryption_xml: &str) -> bool {
    let lower = encryption_xml.to_ascii_lowercase();
    if !lower.contains("encrypteddata") {
        return false;
    }
    let has_font_obfuscation_only = lower.contains("idpf.org/2008/embedding")
        || lower.contains("ns.adobe.com/pdf/enc#rc");
    // If every EncryptedData block is for a font or uses font obfuscation, allow opening.
    // Otherwise (e.g., AES/FairPlay/ADEPT on XHTML), flag DRM.
    let encrypted_blocks = lower.matches("<encrypteddata").count()
        + lower.matches(":encrypteddata").count();
    let font_uri_hits = lower.matches(".otf").count()
        + lower.matches(".ttf").count()
        + lower.matches(".woff").count();
    if has_font_obfuscation_only && (font_uri_hits >= encrypted_blocks || encrypted_blocks <= 1) {
        return false;
    }
    true
}

#[derive(Default)]
struct ParsedOpf {
    title: String,
    author: String,
    description: Option<String>,
    publisher: Option<String>,
    published_date: Option<String>,
    language: Option<String>,
    isbn: Option<String>,
    series: Option<String>,
    series_index: Option<f64>,
    cover_href: Option<String>,
    nav_href: Option<String>,
    ncx_href: Option<String>,
    css_hrefs: Vec<String>,
    spine_hrefs: Vec<String>,
}

fn parse_opf_xml(xml: &str) -> ParsedOpf {
    let normalized = strip_xml_bom(xml.as_bytes());
    let mut reader = Reader::from_reader(normalized.as_ref());
    reader.config_mut().trim_text(true);

    let mut out = ParsedOpf::default();
    let mut cover_item_id: Option<String> = None;
    let mut spine_toc_id: Option<String> = None;
    let mut manifest: Vec<(String, String, String, Option<String>)> = Vec::new();
    let mut spine_idrefs: Vec<String> = Vec::new();

    let mut current_tag = String::new();
    let mut in_series_meta = false;
    let mut in_series_pos_meta = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let lname = local_name(qname.as_ref());
                current_tag = String::from_utf8_lossy(lname).to_string();

                if lname == b"spine" {
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref() == b"toc" {
                            spine_toc_id =
                                Some(String::from_utf8_lossy(&attr.value).to_string());
                        }
                    }
                } else if lname == b"meta" {
                    let mut name_val = String::new();
                    let mut content_val = String::new();
                    for attr in e.attributes().flatten() {
                        match attr.key.as_ref() {
                            b"name" => name_val = String::from_utf8_lossy(&attr.value).to_string(),
                            b"content" => {
                                content_val = String::from_utf8_lossy(&attr.value).to_string()
                            }
                            b"property" => {
                                let p = String::from_utf8_lossy(&attr.value);
                                if p == "belongs-to-collection" {
                                    in_series_meta = true;
                                } else if p == "group-position" {
                                    in_series_pos_meta = true;
                                }
                            }
                            _ => {}
                        }
                    }
                    apply_meta_pair(&mut out, &mut cover_item_id, &name_val, &content_val);
                } else if lname == b"item" {
                    if let Some(item) = parse_manifest_item(e) {
                        manifest.push(item);
                    }
                } else if lname == b"itemref" {
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref() == b"idref" {
                            spine_idrefs.push(String::from_utf8_lossy(&attr.value).to_string());
                        }
                    }
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qname = e.name();
                let lname = local_name(qname.as_ref());
                if lname == b"item" {
                    if let Some(item) = parse_manifest_item(e) {
                        manifest.push(item);
                    }
                } else if lname == b"itemref" {
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref() == b"idref" {
                            spine_idrefs.push(String::from_utf8_lossy(&attr.value).to_string());
                        }
                    }
                } else if lname == b"meta" {
                    let mut name_val = String::new();
                    let mut content_val = String::new();
                    for attr in e.attributes().flatten() {
                        match attr.key.as_ref() {
                            b"name" => name_val = String::from_utf8_lossy(&attr.value).to_string(),
                            b"content" => {
                                content_val = String::from_utf8_lossy(&attr.value).to_string()
                            }
                            _ => {}
                        }
                    }
                    apply_meta_pair(&mut out, &mut cover_item_id, &name_val, &content_val);
                }
            }
            Ok(Event::Text(ref e)) => {
                let text = e.unescape().unwrap_or_default().trim().to_string();
                if !text.is_empty() {
                    if in_series_meta && out.series.is_none() {
                        out.series = Some(text.clone());
                    } else if in_series_pos_meta && out.series_index.is_none() {
                        if let Ok(idx) = text.parse::<f64>() {
                            out.series_index = Some(idx);
                        }
                    }
                    match current_tag.as_str() {
                        "title" if out.title.is_empty() => out.title = text,
                        "creator" if out.author.is_empty() => out.author = text,
                        "description" if out.description.is_none() => out.description = Some(text),
                        "publisher" if out.publisher.is_none() => out.publisher = Some(text),
                        "date" if out.published_date.is_none() => out.published_date = Some(text),
                        "language" if out.language.is_none() => out.language = Some(text),
                        "identifier" if out.isbn.is_none() => out.isbn = Some(text),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(_)) => {
                current_tag.clear();
                in_series_meta = false;
                in_series_pos_meta = false;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    let mut by_id: HashMap<&str, &str> = HashMap::with_capacity(manifest.len());
    for (id, href, media_type, props) in &manifest {
        by_id.insert(id.as_str(), href.as_str());
        if media_type.eq_ignore_ascii_case("text/css") {
            out.css_hrefs.push(href.clone());
        }
        if let Some(p) = props {
            if p.split_whitespace().any(|tok| tok == "nav") && out.nav_href.is_none() {
                out.nav_href = Some(href.clone());
            }
            if p.split_whitespace().any(|tok| tok == "cover-image") && out.cover_href.is_none() {
                out.cover_href = Some(href.clone());
            }
        }
        if media_type.eq_ignore_ascii_case("application/x-dtbncx+xml") && out.ncx_href.is_none() {
            out.ncx_href = Some(href.clone());
        }
    }

    if out.ncx_href.is_none() {
        if let Some(ref toc_id) = spine_toc_id {
            if let Some(href) = by_id.get(toc_id.as_str()) {
                out.ncx_href = Some((*href).to_string());
            }
        }
    }

    if out.cover_href.is_none() {
        if let Some(ref cid) = cover_item_id {
            if let Some(href) = by_id.get(cid.as_str()) {
                out.cover_href = Some((*href).to_string());
            }
        }
    }

    if out.cover_href.is_none() {
        for (id, href, _, _) in &manifest {
            let lid = id.to_ascii_lowercase();
            let lhref = href.to_ascii_lowercase();
            if (lid.contains("cover") || lhref.contains("cover"))
                && (lhref.ends_with(".jpg")
                    || lhref.ends_with(".jpeg")
                    || lhref.ends_with(".png")
                    || lhref.ends_with(".webp"))
            {
                out.cover_href = Some(href.clone());
                break;
            }
        }
    }

    for idref in &spine_idrefs {
        if let Some(href) = by_id.get(idref.as_str()) {
            out.spine_hrefs.push((*href).to_string());
        }
    }

    out
}

fn parse_manifest_item(
    e: &quick_xml::events::BytesStart<'_>,
) -> Option<(String, String, String, Option<String>)> {
    let mut id = String::new();
    let mut href = String::new();
    let mut media_type = String::new();
    let mut props = None;
    for attr in e.attributes().flatten() {
        match attr.key.as_ref() {
            b"id" => id = String::from_utf8_lossy(&attr.value).to_string(),
            b"href" => href = String::from_utf8_lossy(&attr.value).to_string(),
            b"media-type" => media_type = String::from_utf8_lossy(&attr.value).to_string(),
            b"properties" => props = Some(String::from_utf8_lossy(&attr.value).to_string()),
            _ => {}
        }
    }
    if !id.is_empty() && !href.is_empty() {
        Some((id, href, media_type, props))
    } else {
        None
    }
}

fn apply_meta_pair(
    out: &mut ParsedOpf,
    cover_item_id: &mut Option<String>,
    name_val: &str,
    content_val: &str,
) {
    if content_val.is_empty() {
        return;
    }
    if name_val.eq_ignore_ascii_case("cover") {
        *cover_item_id = Some(content_val.to_string());
    } else if name_val.eq_ignore_ascii_case("calibre:series") {
        out.series = Some(content_val.to_string());
    } else if name_val.eq_ignore_ascii_case("calibre:series_index") {
        if let Ok(idx) = content_val.parse::<f64>() {
            out.series_index = Some(idx);
        }
    }
}

fn is_toc_nav_start(e: &quick_xml::events::BytesStart<'_>) -> bool {
    let mut has_toc = false;
    let mut has_other_epub_type = false;
    for attr in e.attributes().flatten() {
        let key = attr.key.as_ref();
        let val = String::from_utf8_lossy(&attr.value);
        if key == b"epub:type" || key == b"type" {
            if val.contains("toc") {
                has_toc = true;
            } else {
                has_other_epub_type = true;
            }
        } else if (key == b"role" && val.contains("doc-toc"))
            || (key == b"id" && val.eq_ignore_ascii_case("toc"))
        {
            has_toc = true;
        }
    }
    has_toc || !has_other_epub_type
}

pub fn parse_nav_toc(nav_xml: &str, nav_path: &str) -> Vec<TocItemDto> {
    let normalized = strip_xml_bom(nav_xml.as_bytes());
    let mut reader = Reader::from_reader(normalized.as_ref());
    reader.config_mut().trim_text(false);

    struct LiBuilder {
        label: String,
        href: String,
        subitems: Vec<TocItemDto>,
    }

    let mut stack: Vec<LiBuilder> = Vec::new();
    let mut root_items: Vec<TocItemDto> = Vec::new();
    let mut in_toc_nav = false;
    let mut nav_depth: usize = 0;
    let mut in_anchor_depth: usize = 0;
    let mut in_span_depth: usize = 0;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"nav" {
                    if !in_toc_nav && is_toc_nav_start(e) {
                        in_toc_nav = true;
                        nav_depth = 1;
                    } else if in_toc_nav {
                        nav_depth += 1;
                    }
                } else if in_toc_nav {
                    if name == b"li" {
                        stack.push(LiBuilder {
                            label: String::new(),
                            href: String::new(),
                            subitems: Vec::new(),
                        });
                    } else if name == b"a" {
                        in_anchor_depth += 1;
                        if let Some(current) = stack.last_mut() {
                            if current.href.is_empty() {
                                for attr in e.attributes().flatten() {
                                    if attr.key.as_ref() == b"href" {
                                        let raw_href = String::from_utf8_lossy(&attr.value);
                                        current.href = resolve_epub_href(nav_path, &raw_href);
                                        break;
                                    }
                                }
                            }
                        }
                    } else if name == b"span" && in_anchor_depth == 0 {
                        in_span_depth += 1;
                    }
                }
            }
            Ok(Event::Text(ref e)) => {
                if in_toc_nav && (in_anchor_depth > 0 || in_span_depth > 0) {
                    if let Some(current) = stack.last_mut() {
                        if let Ok(txt) = e.unescape() {
                            current.label.push_str(&txt);
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"nav" && in_toc_nav {
                    nav_depth = nav_depth.saturating_sub(1);
                    if nav_depth == 0 {
                        in_toc_nav = false;
                        if !root_items.is_empty() {
                            break;
                        }
                    }
                } else if in_toc_nav {
                    if name == b"a" {
                        in_anchor_depth = in_anchor_depth.saturating_sub(1);
                    } else if name == b"span" {
                        in_span_depth = in_span_depth.saturating_sub(1);
                    } else if name == b"li" {
                        if let Some(builder) = stack.pop() {
                            let subitems = if builder.subitems.is_empty() {
                                None
                            } else {
                                Some(builder.subitems)
                            };
                            let item = TocItemDto {
                                label: normalize_label_text(&builder.label),
                                href: builder.href,
                                subitems,
                            };
                            if let Some(parent) = stack.last_mut() {
                                parent.subitems.push(item);
                            } else {
                                root_items.push(item);
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    root_items
}

pub fn parse_ncx_toc(ncx_xml: &str, ncx_path: &str) -> Vec<TocItemDto> {
    let normalized = strip_xml_bom(ncx_xml.as_bytes());
    let mut reader = Reader::from_reader(normalized.as_ref());
    reader.config_mut().trim_text(false);

    struct NavPointBuilder {
        label: String,
        href: String,
        subitems: Vec<TocItemDto>,
    }

    let mut stack: Vec<NavPointBuilder> = Vec::new();
    let mut root_items: Vec<TocItemDto> = Vec::new();
    let mut in_text = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"navPoint" {
                    stack.push(NavPointBuilder {
                        label: String::new(),
                        href: String::new(),
                        subitems: Vec::new(),
                    });
                } else if name == b"text" {
                    in_text = true;
                } else if name == b"content" {
                    if let Some(current) = stack.last_mut() {
                        if current.href.is_empty() {
                            for attr in e.attributes().flatten() {
                                if attr.key.as_ref() == b"src" {
                                    let raw = String::from_utf8_lossy(&attr.value);
                                    current.href = resolve_epub_href(ncx_path, &raw);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            Ok(Event::Empty(ref e)) => {
                if local_name(e.name().as_ref()) == b"content" {
                    if let Some(current) = stack.last_mut() {
                        if current.href.is_empty() {
                            for attr in e.attributes().flatten() {
                                if attr.key.as_ref() == b"src" {
                                    let raw = String::from_utf8_lossy(&attr.value);
                                    current.href = resolve_epub_href(ncx_path, &raw);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            Ok(Event::Text(ref e)) => {
                if in_text {
                    if let Some(current) = stack.last_mut() {
                        if let Ok(txt) = e.unescape() {
                            current.label.push_str(&txt);
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"text" {
                    in_text = false;
                } else if name == b"navPoint" {
                    if let Some(builder) = stack.pop() {
                        let subitems = if builder.subitems.is_empty() {
                            None
                        } else {
                            Some(builder.subitems)
                        };
                        let item = TocItemDto {
                            label: normalize_label_text(&builder.label),
                            href: builder.href,
                            subitems,
                        };
                        if let Some(parent) = stack.last_mut() {
                            parent.subitems.push(item);
                        } else {
                            root_items.push(item);
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    root_items
}

fn fit_within(width: u32, height: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    if width <= max_w && height <= max_h {
        return (width, height);
    }
    let (w, h, mw, mh) = (width as u64, height as u64, max_w as u64, max_h as u64);
    if mw * h <= mh * w {
        (max_w, ((h * mw + w / 2) / w).clamp(1, mh) as u32)
    } else {
        (((w * mh + h / 2) / h).clamp(1, mw) as u32, max_h)
    }
}

fn box_downscale_rgb(
    src: &[u8],
    width: u32,
    height: u32,
    out_w: u32,
    out_h: u32,
) -> Vec<u8> {
    let (w, h, ow, oh) = (width as usize, height as usize, out_w as usize, out_h as usize);
    let x_bounds: Vec<(usize, usize)> = (0..ow)
        .map(|ox| {
            let x0 = ox * w / ow;
            let x1 = ((ox + 1) * w / ow).max(x0 + 1);
            (x0, x1)
        })
        .collect();
    let mut out = vec![0u8; ow * oh * 3];
    let mut sums = vec![0u32; ow * 3];
    for oy in 0..oh {
        let y0 = oy * h / oh;
        let y1 = ((oy + 1) * h / oh).max(y0 + 1);
        sums.fill(0);
        for row in src[y0 * w * 3..y1 * w * 3].chunks_exact(w * 3) {
            for (ox, &(x0, x1)) in x_bounds.iter().enumerate() {
                let (mut r, mut g, mut b) = (0u32, 0u32, 0u32);
                for px in row[x0 * 3..x1 * 3].chunks_exact(3) {
                    r += px[0] as u32;
                    g += px[1] as u32;
                    b += px[2] as u32;
                }
                let s = &mut sums[ox * 3..ox * 3 + 3];
                s[0] += r;
                s[1] += g;
                s[2] += b;
            }
        }
        let rows = (y1 - y0) as u32;
        let dst = &mut out[oy * ow * 3..(oy + 1) * ow * 3];
        for (ox, &(x0, x1)) in x_bounds.iter().enumerate() {
            let n = rows * (x1 - x0) as u32;
            for c in 0..3 {
                dst[ox * 3 + c] = ((sums[ox * 3 + c] + n / 2) / n) as u8;
            }
        }
    }
    out
}

pub fn downsample_cover_to_jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().ok()?;
    let (width, height) = img.dimensions();
    if width == 0 || height == 0 {
        return None;
    }
    let (out_w, out_h) = fit_within(width, height, COVER_MAX_W, COVER_MAX_H);
    let rgb = img.into_rgb8();
    let pixels = if (out_w, out_h) == (width, height) {
        rgb.into_raw()
    } else {
        box_downscale_rgb(rgb.as_raw(), width, height, out_w, out_h)
    };
    let mut jpeg_buf = Vec::with_capacity(pixels.len() / 8);
    let mut enc = JpegEncoder::new_with_quality(&mut jpeg_buf, COVER_JPEG_QUALITY);
    enc.encode(&pixels, out_w, out_h, image::ExtendedColorType::Rgb8)
        .ok()?;
    Some(jpeg_buf)
}

pub fn parse_title_author_from_filename(path: &Path) -> (String, String) {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled");
    let clean = stem.replace('_', " ").trim().to_string();
    if let Some((p1, p2)) = clean.split_once(" - ") {
        let p1 = p1.trim();
        let p2 = p2.trim();
        if !p1.is_empty() && !p2.is_empty() {
            return (p2.to_string(), p1.to_string());
        }
    }
    if clean.ends_with(')') {
        if let Some(paren_start) = clean.rfind('(') {
            let title_part = clean[..paren_start].trim();
            let author_part = clean[paren_start + 1..clean.len() - 1].trim();
            if !title_part.is_empty() && !author_part.is_empty() {
                return (title_part.to_string(), author_part.to_string());
            }
        }
    }
    (clean, String::new())
}

pub fn parse_epub_metadata(path: &Path) -> CoreResult<EpubMetadata> {
    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| CoreError::InvalidPath(format!("Invalid EPUB ZIP: {e}")))?;

    if let Some(enc) = read_zip_text_by_name(&mut archive, "META-INF/encryption.xml") {
        if has_blocking_drm(&enc) {
            return Err(CoreError::InvalidPath(
                "DRM-encrypted EPUB files are not supported".to_string(),
            ));
        }
    }

    let opf_path = find_opf_path(&mut archive)
        .ok_or_else(|| CoreError::InvalidPath("OPF rootfile not found in EPUB".to_string()))?;
    let opf_xml = read_zip_text_by_name(&mut archive, &opf_path)
        .ok_or_else(|| CoreError::InvalidPath(format!("Failed to read OPF '{opf_path}'")))?;
    let opf = parse_opf_xml(&opf_xml);

    let (fallback_title, fallback_author) = parse_title_author_from_filename(path);
    let title = if opf.title.trim().is_empty() || opf.title.eq_ignore_ascii_case("unknown") {
        fallback_title
    } else {
        opf.title
    };
    let author = if opf.author.trim().is_empty() || opf.author.eq_ignore_ascii_case("unknown") {
        fallback_author
    } else {
        opf.author
    };

    let mut cover_jpeg = None;
    if let Some(ref href) = opf.cover_href {
        let full = resolve_relative(&opf_path, href);
        if let Some(bytes) = read_zip_bytes_by_name(&mut archive, &full, MAX_ENTRY_BYTES) {
            cover_jpeg = downsample_cover_to_jpeg(&bytes);
        }
    }
    if cover_jpeg.is_none() {
        let mut fallback_cover = None;
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index_raw(i) {
                let lower = entry.name().to_ascii_lowercase();
                if (lower.ends_with(".jpg")
                    || lower.ends_with(".jpeg")
                    || lower.ends_with(".png")
                    || lower.ends_with(".webp"))
                    && (lower.contains("cover") || lower.contains("thumb"))
                {
                    fallback_cover = Some(entry.name().to_string());
                    break;
                }
            }
        }
        if let Some(name) = fallback_cover {
            if let Some(bytes) = read_zip_bytes_by_name(&mut archive, &name, MAX_ENTRY_BYTES) {
                cover_jpeg = downsample_cover_to_jpeg(&bytes);
            }
        }
    }

    let mut toc = Vec::new();
    if let Some(ref nav_href) = opf.nav_href {
        let nav_path = resolve_relative(&opf_path, nav_href);
        if let Some(nav_xml) = read_zip_text_by_name(&mut archive, &nav_path) {
            toc = parse_nav_toc(&nav_xml, &nav_path);
        }
    }
    if toc.is_empty() {
        if let Some(ref ncx_href) = opf.ncx_href {
            let ncx_path = resolve_relative(&opf_path, ncx_href);
            if let Some(ncx_xml) = read_zip_text_by_name(&mut archive, &ncx_path) {
                toc = parse_ncx_toc(&ncx_xml, &ncx_path);
            }
        }
    }

    Ok(EpubMetadata {
        title,
        author,
        description: opf.description,
        publisher: opf.publisher,
        published_date: opf.published_date,
        language: opf.language,
        isbn: opf.isbn,
        series: opf.series,
        series_index: opf.series_index,
        cover_jpeg,
        toc,
    })
}

pub fn prefetch_epub_zip(path: &Path) -> CoreResult<ZipPrefetch> {
    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| CoreError::InvalidPath(format!("Invalid EPUB ZIP: {e}")))?;

    let encryption = read_zip_text_by_name(&mut archive, "META-INF/encryption.xml");
    if let Some(ref enc) = encryption {
        if has_blocking_drm(enc) {
            return Err(CoreError::InvalidPath(
                "DRM-encrypted EPUB files are not supported".to_string(),
            ));
        }
    }

    let mut sizes: HashMap<String, u64> = HashMap::with_capacity(archive.len());
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index_raw(i) {
            sizes.insert(entry.name().to_string(), entry.size());
        }
    }

    let container = read_zip_text_by_name(&mut archive, "META-INF/container.xml");
    let opf_path = find_opf_path(&mut archive);
    let opf_text = opf_path
        .as_deref()
        .and_then(|p| read_zip_text_by_name(&mut archive, p));

    let mut nav_path = None;
    let mut nav = None;
    let mut ncx_path = None;
    let mut ncx = None;
    let mut sections: HashMap<String, String> = HashMap::new();
    let mut toc: Option<Vec<TocItemDto>> = None;

    if let (Some(opf_p), Some(opf_xml)) = (&opf_path, &opf_text) {
        let parsed = parse_opf_xml(opf_xml);

        if let Some(ref href) = parsed.nav_href {
            let resolved = resolve_relative(opf_p, href);
            nav = read_zip_text_by_name(&mut archive, &resolved);
            nav_path = Some(resolved);
        }
        if let Some(ref href) = parsed.ncx_href {
            let resolved = resolve_relative(opf_p, href);
            ncx = read_zip_text_by_name(&mut archive, &resolved);
            ncx_path = Some(resolved);
        }

        for css_href in &parsed.css_hrefs {
            let full = resolve_relative(opf_p, css_href);
            if let Some(text) = read_zip_text_by_name(&mut archive, &full) {
                sections.insert(full, text);
            }
        }
        for spine_href in parsed.spine_hrefs.iter().take(5) {
            let full = resolve_relative(opf_p, spine_href);
            if let Some(text) = read_zip_text_by_name(&mut archive, &full) {
                sections.insert(full, text);
            }
        }

        if let (Some(nav_xml), Some(np)) = (&nav, &nav_path) {
            let items = parse_nav_toc(nav_xml, np);
            if !items.is_empty() {
                toc = Some(items);
            }
        }
        if toc.is_none() {
            if let (Some(ncx_xml), Some(np)) = (&ncx, &ncx_path) {
                let items = parse_ncx_toc(ncx_xml, np);
                if !items.is_empty() {
                    toc = Some(items);
                }
            }
        }
    }

    Ok(ZipPrefetch {
        container,
        opf_path,
        opf: opf_text,
        nav_path,
        nav,
        ncx_path,
        ncx,
        encryption,
        sizes,
        sections,
        toc,
    })
}

pub fn read_epub_entry_bytes(path: &Path, entry_path: &str) -> CoreResult<Vec<u8>> {
    let trimmed = entry_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(CoreError::InvalidPath("Invalid EPUB entry path".to_string()));
    }
    if trimmed
        .replace('\\', "/")
        .split('/')
        .any(|seg| seg == "..")
    {
        return Err(CoreError::PathTraversal(
            "Path traversal not permitted in EPUB entry".to_string(),
        ));
    }

    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| CoreError::InvalidPath(format!("Invalid EPUB ZIP: {e}")))?;

    read_zip_bytes_by_name(&mut archive, trimmed, MAX_ENTRY_BYTES)
        .ok_or_else(|| CoreError::NotFound(format!("EPUB entry not found: {trimmed}")))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubSearchMatch {
    pub spine_index: usize,
    pub href: String,
    pub chapter_title: Option<String>,
    pub pre: String,
    pub match_text: String,
    pub post: String,
    pub char_offset: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubMarkdownDocument {
    pub title: String,
    pub author: String,
    pub chapter_count: usize,
    pub markdown: String,
}

fn flatten_toc_titles(items: &[TocItemDto], map: &mut HashMap<String, String>) {
    for item in items {
        let base = item.href.split('#').next().unwrap_or(&item.href).trim();
        let norm = normalize_zip_segments(base);
        if !norm.is_empty() && !item.label.is_empty() {
            map.entry(norm).or_insert_with(|| item.label.clone());
        }
        if let Some(ref subs) = item.subitems {
            flatten_toc_titles(subs, map);
        }
    }
}

fn html_to_plain_text(html: &str) -> String {
    let mut reader = Reader::from_str(html);
    reader.config_mut().trim_text(false);
    let mut out = String::with_capacity(html.len() / 2);
    let mut skip_depth: usize = 0;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qn = e.name();
                let name = local_name(qn.as_ref()).to_ascii_lowercase();
                if matches!(name.as_slice(), b"script" | b"style" | b"head") {
                    skip_depth += 1;
                } else if skip_depth == 0
                    && matches!(
                        name.as_slice(),
                        b"p" | b"div" | b"br" | b"li" | b"h1" | b"h2" | b"h3" | b"h4" | b"h5" | b"h6" | b"blockquote" | b"tr"
                    )
                {
                    if !out.ends_with('\n') && !out.is_empty() {
                        out.push('\n');
                    }
                }
            }
            Ok(Event::Empty(ref e)) => {
                let qn = e.name();
                if skip_depth == 0 && local_name(qn.as_ref()).eq_ignore_ascii_case(b"br") {
                    out.push('\n');
                }
            }
            Ok(Event::End(ref e)) => {
                let qn = e.name();
                let name = local_name(qn.as_ref()).to_ascii_lowercase();
                if matches!(name.as_slice(), b"script" | b"style" | b"head") {
                    skip_depth = skip_depth.saturating_sub(1);
                } else if skip_depth == 0
                    && matches!(
                        name.as_slice(),
                        b"p" | b"div" | b"li" | b"h1" | b"h2" | b"h3" | b"h4" | b"h5" | b"h6" | b"blockquote" | b"tr"
                    )
                {
                    if !out.ends_with('\n') {
                        out.push('\n');
                    }
                }
            }
            Ok(Event::Text(ref e)) => {
                if skip_depth == 0 {
                    if let Ok(t) = e.unescape() {
                        out.push_str(&t);
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    // Collapse excess inline spaces while keeping paragraph breaks.
    let mut cleaned = String::with_capacity(out.len());
    for line in out.lines() {
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            if !cleaned.is_empty() {
                cleaned.push('\n');
            }
            cleaned.push_str(&collapsed);
        }
    }
    cleaned
}

fn html_to_markdown_blocks(html: &str) -> String {
    let mut reader = Reader::from_str(html);
    reader.config_mut().trim_text(false);
    let mut out = String::with_capacity(html.len() / 2);
    let mut skip_depth: usize = 0;
    let mut in_blockquote = false;
    let mut in_pre = false;
    let mut block_buf = String::new();
    let mut block_prefix = String::new();
    let mut buf = Vec::new();

    let flush_block = |out: &mut String, block_buf: &mut String, block_prefix: &mut String, in_pre: bool| {
        if in_pre {
            let trimmed = block_buf.trim_matches('\n');
            if !trimmed.is_empty() {
                out.push_str("```\n");
                out.push_str(trimmed);
                out.push_str("\n```\n\n");
            }
        } else {
            let text = block_buf.split_whitespace().collect::<Vec<_>>().join(" ");
            if !text.is_empty() {
                out.push_str(block_prefix);
                out.push_str(&text);
                out.push_str("\n\n");
            }
        }
        block_buf.clear();
        block_prefix.clear();
    };

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let qn = e.name();
                let name = local_name(qn.as_ref()).to_ascii_lowercase();
                if matches!(name.as_slice(), b"script" | b"style" | b"head") {
                    skip_depth += 1;
                    continue;
                }
                if skip_depth > 0 {
                    continue;
                }
                match name.as_slice() {
                    b"h1" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        block_prefix = "## ".into();
                    }
                    b"h2" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        block_prefix = "### ".into();
                    }
                    b"h3" | b"h4" | b"h5" | b"h6" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        block_prefix = "#### ".into();
                    }
                    b"blockquote" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        in_blockquote = true;
                        block_prefix = "> ".into();
                    }
                    b"li" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        block_prefix = "- ".into();
                    }
                    b"pre" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        in_pre = true;
                    }
                    b"p" | b"div" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        if in_blockquote {
                            block_prefix = "> ".into();
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => {
                let qn = e.name();
                let name = local_name(qn.as_ref()).to_ascii_lowercase();
                if matches!(name.as_slice(), b"script" | b"style" | b"head") {
                    skip_depth = skip_depth.saturating_sub(1);
                    continue;
                }
                if skip_depth > 0 {
                    continue;
                }
                match name.as_slice() {
                    b"h1" | b"h2" | b"h3" | b"h4" | b"h5" | b"h6" | b"p" | b"li" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                    }
                    b"blockquote" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
                        in_blockquote = false;
                    }
                    b"pre" => {
                        flush_block(&mut out, &mut block_buf, &mut block_prefix, true);
                        in_pre = false;
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(ref e)) => {
                if skip_depth == 0 {
                    if let Ok(t) = e.unescape() {
                        block_buf.push_str(&t);
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    flush_block(&mut out, &mut block_buf, &mut block_prefix, in_pre);
    out.trim().to_string()
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Search across all spine chapters of an EPUB natively in Rust (adapted from Theorem's `book_search.rs`).
pub fn search_epub_content(
    path: &Path,
    query: &str,
    match_case: bool,
    whole_word: bool,
    limit: usize,
) -> CoreResult<Vec<EpubSearchMatch>> {
    let needle_raw = query.trim();
    if needle_raw.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.clamp(1, 300);

    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| CoreError::InvalidPath(format!("Invalid EPUB ZIP: {e}")))?;

    let opf_path = find_opf_path(&mut archive)
        .ok_or_else(|| CoreError::InvalidPath("OPF rootfile not found in EPUB".to_string()))?;
    let opf_xml = read_zip_text_by_name(&mut archive, &opf_path)
        .ok_or_else(|| CoreError::InvalidPath(format!("Failed to read OPF '{opf_path}'")))?;
    let parsed = parse_opf_xml(&opf_xml);

    let mut toc_titles = HashMap::new();
    if let Some(ref nav_href) = parsed.nav_href {
        let nav_path = resolve_relative(&opf_path, nav_href);
        if let Some(nav_xml) = read_zip_text_by_name(&mut archive, &nav_path) {
            flatten_toc_titles(&parse_nav_toc(&nav_xml, &nav_path), &mut toc_titles);
        }
    }
    if toc_titles.is_empty() {
        if let Some(ref ncx_href) = parsed.ncx_href {
            let ncx_path = resolve_relative(&opf_path, ncx_href);
            if let Some(ncx_xml) = read_zip_text_by_name(&mut archive, &ncx_path) {
                flatten_toc_titles(&parse_ncx_toc(&ncx_xml, &ncx_path), &mut toc_titles);
            }
        }
    }

    let needle = if match_case {
        needle_raw.to_string()
    } else {
        needle_raw.to_lowercase()
    };

    let mut matches = Vec::new();
    for (spine_index, spine_href) in parsed.spine_hrefs.iter().enumerate() {
        if matches.len() >= cap {
            break;
        }
        let full_href = resolve_relative(&opf_path, spine_href);
        let Some(xhtml) = read_zip_text_by_name(&mut archive, &full_href) else {
            continue;
        };
        let plain = html_to_plain_text(&xhtml);
        if plain.is_empty() {
            continue;
        }
        let chapter_title = toc_titles.get(&full_href).cloned();

        // Build character-indexed lowercase haystack safely for Unicode slicing.
        let orig_chars: Vec<char> = plain.chars().collect();
        let hay_chars: Vec<char> = if match_case {
            orig_chars.clone()
        } else {
            orig_chars
                .iter()
                .map(|c| c.to_lowercase().next().unwrap_or(*c))
                .collect()
        };
        let needle_chars: Vec<char> = needle.chars().collect();
        if needle_chars.is_empty() || needle_chars.len() > hay_chars.len() {
            continue;
        }

        let mut i = 0;
        let max_start = hay_chars.len() - needle_chars.len();
        while i <= max_start && matches.len() < cap {
            if hay_chars[i..i + needle_chars.len()] == needle_chars[..] {
                let left_ok = !whole_word || i == 0 || !is_word_char(orig_chars[i - 1]);
                let end_i = i + needle_chars.len();
                let right_ok =
                    !whole_word || end_i >= orig_chars.len() || !is_word_char(orig_chars[end_i]);
                if left_ok && right_ok {
                    let pre_start = i.saturating_sub(60);
                    let post_end = (end_i + 60).min(orig_chars.len());
                    let pre: String = orig_chars[pre_start..i].iter().collect();
                    let match_text: String = orig_chars[i..end_i].iter().collect();
                    let post: String = orig_chars[end_i..post_end].iter().collect();
                    matches.push(EpubSearchMatch {
                        spine_index,
                        href: full_href.clone(),
                        chapter_title: chapter_title.clone(),
                        pre: pre.replace('\n', " "),
                        match_text,
                        post: post.replace('\n', " "),
                        char_offset: i,
                    });
                    i = end_i;
                    continue;
                }
            }
            i += 1;
        }
    }

    Ok(matches)
}

/// Extract a full EPUB into a clean, chaptered Markdown document with YAML frontmatter.
pub fn extract_epub_markdown(path: &Path) -> CoreResult<EpubMarkdownDocument> {
    let meta = parse_epub_metadata(path)?;
    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| CoreError::InvalidPath(format!("Invalid EPUB ZIP: {e}")))?;

    let opf_path = find_opf_path(&mut archive)
        .ok_or_else(|| CoreError::InvalidPath("OPF rootfile not found in EPUB".to_string()))?;
    let opf_xml = read_zip_text_by_name(&mut archive, &opf_path)
        .ok_or_else(|| CoreError::InvalidPath(format!("Failed to read OPF '{opf_path}'")))?;
    let parsed = parse_opf_xml(&opf_xml);

    let mut toc_titles = HashMap::new();
    flatten_toc_titles(&meta.toc, &mut toc_titles);

    let yaml_esc = |s: &str| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""));

    let mut md = String::new();
    md.push_str("---\n");
    md.push_str(&format!("title: {}\n", yaml_esc(&meta.title)));
    if !meta.author.trim().is_empty() {
        md.push_str(&format!("author: {}\n", yaml_esc(&meta.author)));
    }
    md.push_str("source_type: epub\n");
    if let Some(ref lang) = meta.language {
        md.push_str(&format!("language: {}\n", yaml_esc(lang)));
    }
    if let Some(ref publisher) = meta.publisher {
        md.push_str(&format!("publisher: {}\n", yaml_esc(publisher)));
    }
    md.push_str("---\n\n");
    md.push_str(&format!("# {}\n\n", meta.title));
    if !meta.author.trim().is_empty() {
        md.push_str(&format!("*By {}*\n\n", meta.author));
    }

    let mut chapter_count = 0usize;
    for spine_href in &parsed.spine_hrefs {
        let full_href = resolve_relative(&opf_path, spine_href);
        let Some(xhtml) = read_zip_text_by_name(&mut archive, &full_href) else {
            continue;
        };
        let body = html_to_markdown_blocks(&xhtml);
        if body.is_empty() {
            continue;
        }
        chapter_count += 1;
        if let Some(ch_title) = toc_titles.get(&full_href) {
            if !body.starts_with("## ") {
                md.push_str(&format!("## {ch_title}\n\n"));
            }
        }
        md.push_str(&body);
        md.push_str("\n\n");
    }

    Ok(EpubMarkdownDocument {
        title: meta.title,
        author: meta.author,
        chapter_count,
        markdown: md.trim_end().to_string() + "\n",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::NamedTempFile;
    use zip::write::SimpleFileOptions;

    fn build_sample_epub(with_drm: bool) -> NamedTempFile {
        let tmp = NamedTempFile::new().unwrap();
        let mut zw = zip::ZipWriter::new(tmp.reopen().unwrap());
        let opts = SimpleFileOptions::default();

        zw.start_file("mimetype", opts).unwrap();
        zw.write_all(b"application/epub+zip").unwrap();

        zw.start_file("META-INF/container.xml", opts).unwrap();
        zw.write_all(
            br#"<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .unwrap();

        if with_drm {
            zw.start_file("META-INF/encryption.xml", opts).unwrap();
            zw.write_all(
                br#"<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <EncryptedData><CipherData><CipherReference URI="OEBPS/ch1.xhtml"/></CipherData></EncryptedData>
</encryption>"#,
            )
            .unwrap();
        }

        zw.start_file("OEBPS/content.opf", opts).unwrap();
        zw.write_all(
            br#"<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Meditations</dc:title>
    <dc:creator>Marcus Aurelius</dc:creator>
    <dc:language>en</dc:language>
    <meta property="belongs-to-collection">Stoic Classics</meta>
    <meta property="group-position">1</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>"#,
        )
        .unwrap();

        zw.start_file("OEBPS/nav.xhtml", opts).unwrap();
        zw.write_all(
            br#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Book I</a></li></ol></nav></body>
</html>"#,
        )
        .unwrap();

        zw.start_file("OEBPS/style.css", opts).unwrap();
        zw.write_all(b"body { line-height: 1.6; }").unwrap();

        zw.start_file("OEBPS/ch1.xhtml", opts).unwrap();
        zw.write_all(b"<html><body><h1>Book I</h1><p>From my grandfather Verus...</p></body></html>")
            .unwrap();

        zw.finish().unwrap();
        tmp
    }

    #[test]
    fn parses_epub_metadata_and_prefetch() {
        let epub = build_sample_epub(false);
        let meta = parse_epub_metadata(epub.path()).unwrap();
        assert_eq!(meta.title, "Meditations");
        assert_eq!(meta.author, "Marcus Aurelius");
        assert_eq!(meta.series.as_deref(), Some("Stoic Classics"));
        assert_eq!(meta.series_index, Some(1.0));
        assert_eq!(meta.toc.len(), 1);
        assert_eq!(meta.toc[0].label, "Book I");
        assert_eq!(meta.toc[0].href, "OEBPS/ch1.xhtml");

        let pre = prefetch_epub_zip(epub.path()).unwrap();
        assert_eq!(pre.opf_path.as_deref(), Some("OEBPS/content.opf"));
        assert!(pre.sections.contains_key("OEBPS/style.css"));
        assert!(pre.sections.contains_key("OEBPS/ch1.xhtml"));
        assert!(pre.sizes.contains_key("OEBPS/ch1.xhtml"));

        let ch1 = read_epub_entry_bytes(epub.path(), "OEBPS/ch1.xhtml").unwrap();
        assert!(String::from_utf8_lossy(&ch1).contains("grandfather Verus"));
    }

    #[test]
    fn rejects_drm_and_traversal() {
        let drm = build_sample_epub(true);
        assert!(parse_epub_metadata(drm.path()).is_err());
        assert!(prefetch_epub_zip(drm.path()).is_err());

        let clean = build_sample_epub(false);
        let err = read_epub_entry_bytes(clean.path(), "../secret.txt").unwrap_err();
        assert!(matches!(err, CoreError::PathTraversal(_)));
    }

    #[test]
    fn searches_epub_spine_and_extracts_markdown() {
        let epub = build_sample_epub(false);
        let hits = search_epub_content(epub.path(), "verus", false, true, 20).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].chapter_title.as_deref(), Some("Book I"));
        assert_eq!(hits[0].match_text, "Verus");

        let miss = search_epub_content(epub.path(), "verus", true, true, 20).unwrap();
        assert!(miss.is_empty());

        let doc = extract_epub_markdown(epub.path()).unwrap();
        assert_eq!(doc.title, "Meditations");
        assert_eq!(doc.chapter_count, 1);
        assert!(doc.markdown.contains("source_type: epub"));
        assert!(doc.markdown.contains("From my grandfather Verus..."));
    }
}
