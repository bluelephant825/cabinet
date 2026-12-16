//! AI-powered cover resolution for ebooks lacking embedded covers.
//!
//! Uses the user's configured default AI CLI agent (from `<data_dir>/.agents/.config/providers.json`)
//! inside an isolated temporary directory to:
//!   1. Search the web for an authentic cover image matching the ebook, or
//!   2. Generate a bespoke 2:3 book cover image based on the ebook's title.

use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;

use regex::Regex;
use serde::{Deserialize, Serialize};
use tempfile::TempDir;

use crate::db::CabinetDb;
use crate::epub::downsample_cover_to_jpeg;
use crate::error::{CoreError, CoreResult};
use crate::library::{LibraryItemDto, get_library_item, set_library_item_cover};
use crate::opds::resolve_relative_url;
use crate::runner::{find_cli_provider_candidates, run_headless_agent_task};
use crate::ssrf::resolve_and_validate_public_url;

const COVER_FETCH_USER_AGENT: &str = "Cabinet-Library/1.0 (+https://runcabinet.com)";
const MAX_COVER_DOWNLOAD_BYTES: usize = 10 * 1024 * 1024;
const MAX_SVG_BYTES: usize = 512 * 1024;
const MIN_COVER_WIDTH: u32 = 60;
const MIN_COVER_HEIGHT: u32 = 80;
const MAX_REDIRECT_HOPS: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverResolutionOutcome {
    pub item: LibraryItemDto,
    /// `"existing" | "web" | "generated" | "skipped" | "unavailable"`
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ParsedAgentCover {
    pub mode: Option<String>,
    pub image_url: Option<String>,
    pub file: Option<String>,
    pub svg: Option<String>,
}

/// Convert hyphen/underscore-heavy filename stems (e.g.
/// `Shaping-the-Future-of-Mathematics-in-the-Age-of-AI`) into a natural title
/// for web search queries and cover typography.
pub fn normalize_cover_query_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "Untitled Book".to_string();
    }
    let space_count = trimmed.chars().filter(|c| *c == ' ').count();
    let sep_count = trimmed.chars().filter(|c| *c == '-' || *c == '_').count();
    let candidate = if sep_count >= 2 && space_count <= 1 {
        trimmed.replace(['-', '_'], " ")
    } else {
        trimmed.replace('_', " ")
    };
    candidate.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn build_cover_search_prompt(
    clean_title: &str,
    raw_title: &str,
    author: &str,
    isbn: Option<&str>,
    publisher: Option<&str>,
    kind: &str,
    workdir: &Path,
) -> String {
    let mut meta = vec![format!("- Title: {clean_title}")];
    if raw_title.trim() != clean_title {
        meta.push(format!("- Filename title: {}", raw_title.trim()));
    }
    if !author.trim().is_empty() {
        meta.push(format!("- Author: {}", author.trim()));
    }
    if let Some(v) = isbn.map(str::trim).filter(|s| !s.is_empty()) {
        meta.push(format!("- ISBN: {v}"));
    }
    if let Some(v) = publisher.map(str::trim).filter(|s| !s.is_empty()) {
        meta.push(format!("- Publisher: {v}"));
    }
    meta.push(format!("- Format: {}", kind.to_uppercase()));

    format!(
        "You are finding or creating a cover image for an ebook in the user's Cabinet Library.\n\n\
Ebook metadata:\n{}\n\n\
Working directory (the ONLY directory you may write to): {}\n\n\
Follow these two steps in order:\n\
1. WEB SEARCH FIRST: Search the web for an authentic, high-resolution book or document cover image matching this exact title (e.g. Open Library, Google Books, publisher page, Goodreads, arXiv/GitHub/author site).\n\
   - If you find a verified direct image URL (JPEG, PNG, or WebP, not an HTML page), return:\n\
     {{\"mode\":\"web\",\"imageUrl\":\"https://...\"}}\n\
   - Or if you download the verified image to cover.jpg or cover.png in the working directory, return:\n\
     {{\"mode\":\"web\",\"file\":\"cover.jpg\"}}\n\
2. GENERATE COVER IF NOT FOUND: If no authentic cover image can be found on the web, generate a tasteful, publication-grade 2:3 portrait book cover based on the title (and author if known):\n\
   - If you have an image generation tool (e.g. Nano Banana / image-generator), generate a 2:3 portrait book cover image and save/copy it to cover.png (or cover.jpg) in the working directory, then return:\n\
     {{\"mode\":\"generated\",\"file\":\"cover.png\"}}\n\
   - Otherwise, craft an original, visually striking SVG book cover (viewBox=\"0 0 400 600\") with bespoke thematic editorial artwork, layered gradients/geometry inspired by the subject, and clean readable typography displaying the title (wrapped inside safe margins) and author, and write it to cover.svg in the working directory (no <script>, no event handlers, no <foreignObject>, no external image URLs), then return:\n\
     {{\"mode\":\"generated\",\"file\":\"cover.svg\"}}\n\n\
End your response with ONLY the single JSON object on the final line.",
        meta.join("\n"),
        workdir.display()
    )
}

pub fn build_cover_generate_only_prompt(
    clean_title: &str,
    author: &str,
    kind: &str,
    workdir: &Path,
) -> String {
    let author_line = if author.trim().is_empty() {
        String::new()
    } else {
        format!("\n- Author: {}", author.trim())
    };
    format!(
        "Generate a bespoke 2:3 portrait book cover image for this ebook:\n\
- Title: {clean_title}{author_line}\n\
- Format: {}\n\n\
Working directory (the ONLY directory you may write to): {}\n\n\
- If you have an image generation tool, generate a 2:3 portrait book cover and save it to cover.png (or cover.jpg) in the working directory, then return:\n\
  {{\"mode\":\"generated\",\"file\":\"cover.png\"}}\n\
- Otherwise, create an original, visually striking SVG book cover (viewBox=\"0 0 400 600\") with bespoke thematic editorial artwork and clean wrapped typography for the title and author, save it to cover.svg in the working directory (no <script>, no event handlers, no <foreignObject>, no external URLs), and return:\n\
  {{\"mode\":\"generated\",\"file\":\"cover.svg\"}}\n\n\
End your response with ONLY the single JSON object on the final line.",
        kind.to_uppercase(),
        workdir.display()
    )
}

fn extract_json_candidates(output: &str) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    let trimmed = output.trim();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if v.is_object() {
            out.push(v);
        }
    }
    // Fenced code blocks (```json ... ``` or ``` ... ```)
    let fence_re = Regex::new(r"(?s)```(?:json)?\s*(\{.*?\})\s*```").expect("valid regex");
    for cap in fence_re.captures_iter(output) {
        if let Some(m) = cap.get(1) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(m.as_str()) {
                if v.is_object() {
                    out.push(v);
                }
            }
        }
    }
    // Line-by-line JSON objects (search from end)
    for line in output.lines().rev() {
        let l = line.trim();
        if l.starts_with('{') && l.ends_with('}') {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(l) {
                if v.is_object() {
                    out.push(v);
                }
            }
        }
    }
    // Fallback: last `{` .. `}` slice
    if out.is_empty() {
        if let (Some(start), Some(end)) = (output.rfind('{'), output.rfind('}')) {
            if start < end {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&output[start..=end]) {
                    if v.is_object() {
                        out.push(v);
                    }
                }
            }
        }
    }
    out
}

pub fn parse_agent_cover_response(output: &str) -> ParsedAgentCover {
    let mut parsed = ParsedAgentCover::default();
    for val in extract_json_candidates(output).into_iter().rev() {
        let Some(obj) = val.as_object() else { continue };
        let has_cover_field = obj.contains_key("imageUrl")
            || obj.contains_key("image_url")
            || obj.contains_key("url")
            || obj.contains_key("file")
            || obj.contains_key("path")
            || obj.contains_key("svg")
            || obj.contains_key("mode");
        if !has_cover_field {
            continue;
        }
        parsed.mode = obj
            .get("mode")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());
        parsed.image_url = obj
            .get("imageUrl")
            .or_else(|| obj.get("image_url"))
            .or_else(|| obj.get("url"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
            .map(String::from);
        parsed.file = obj
            .get("file")
            .or_else(|| obj.get("path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        parsed.svg = obj
            .get("svg")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| s.contains("<svg"))
            .map(String::from);
        break;
    }

    if parsed.svg.is_none() {
        if let Some(start) = output.find("<svg") {
            if let Some(end_rel) = output[start..].rfind("</svg>") {
                let slice = &output[start..start + end_rel + "</svg>".len()];
                parsed.svg = Some(slice.to_string());
            }
        }
    }

    parsed
}

/// Strictly sanitize an AI-generated SVG cover so it cannot execute scripts,
/// embed active HTML (`foreignObject`, `iframe`, `object`, `embed`), or make
/// external network requests when served by Cabinet.
pub fn sanitize_svg_cover(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim();
    let start = trimmed.find("<svg")?;
    let end_rel = trimmed[start..].rfind("</svg>")?;
    let mut svg = trimmed[start..start + end_rel + "</svg>".len()].to_string();
    if svg.len() < 80 || svg.len() > MAX_SVG_BYTES {
        return None;
    }

    // Strip dangerous container elements completely
    for tag in ["script", "foreignObject", "iframe", "object", "embed", "audio", "video"] {
        let pair = Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}\s*>")).expect("valid regex");
        svg = pair.replace_all(&svg, "").into_owned();
        let single = Regex::new(&format!(r"(?is)<{tag}\b[^>]*/?>")).expect("valid regex");
        svg = single.replace_all(&svg, "").into_owned();
    }

    // Strip inline event handlers (onload=, onclick=, onerror=, ...)
    let event_attr =
        Regex::new(r#"(?i)\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#).expect("valid regex");
    svg = event_attr.replace_all(&svg, "").into_owned();

    // Strip javascript:/vbscript:/data:text/html and external http(s) hrefs
    let dangerous_href = Regex::new(
        r#"(?i)\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:\s*text/html|https?:|//)[^"]*"|'\s*(?:javascript:|vbscript:|data:\s*text/html|https?:|//)[^']*')"#,
    )
    .expect("valid regex");
    svg = dangerous_href.replace_all(&svg, "").into_owned();

    // Strip external url(http...) in CSS/style attributes
    let css_ext_url =
        Regex::new(r#"(?i)url\(\s*['"]?\s*(?:https?:|//|javascript:|data:\s*text/html)[^)]*\)"#)
            .expect("valid regex");
    svg = css_ext_url.replace_all(&svg, "none").into_owned();

    // Ensure xmlns is present on the root <svg> element so browsers render it as an image
    if let Some(gt) = svg.find('>') {
        let open_tag = &svg[..gt];
        if !open_tag.contains("xmlns=") {
            svg.insert_str(4, " xmlns=\"http://www.w3.org/2000/svg\"");
        }
    } else {
        return None;
    }

    if !svg.starts_with("<svg") || !svg.ends_with("</svg>") {
        return None;
    }

    Some(svg.into_bytes())
}

fn validate_and_encode_raster_cover(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.is_empty() || bytes.len() > MAX_COVER_DOWNLOAD_BYTES {
        return None;
    }
    let mut reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let (w, h) = reader.into_dimensions().ok()?;
    if w < MIN_COVER_WIDTH || h < MIN_COVER_HEIGHT {
        return None;
    }
    downsample_cover_to_jpeg(bytes)
}

/// Fetch a public HTTP(S) cover image URL with per-hop SSRF validation (never
/// following unvalidated redirects), then verify and downsample it to JPEG.
pub fn fetch_ssrf_safe_cover_image(raw_url: &str) -> CoreResult<Vec<u8>> {
    let mut current_url = raw_url.trim().to_string();
    for _hop in 0..=MAX_REDIRECT_HOPS {
        resolve_and_validate_public_url(&current_url)?;
        let tmp_dir = TempDir::new()?;
        let body_path = tmp_dir.path().join("body.bin");
        let headers_path = tmp_dir.path().join("headers.txt");

        let output = Command::new("/usr/bin/curl")
            .args([
                "-sS",
                "--max-time",
                "15",
                "--connect-timeout",
                "8",
                "--max-filesize",
                &MAX_COVER_DOWNLOAD_BYTES.to_string(),
                "-A",
                COVER_FETCH_USER_AGENT,
                "-H",
                "Accept: image/jpeg, image/png, image/webp, image/*;q=0.8",
                "-D",
                &headers_path.to_string_lossy(),
                "-o",
                &body_path.to_string_lossy(),
                "-w",
                "%{http_code}",
                &current_url,
            ])
            .output()
            .map_err(CoreError::Io)?;

        if !output.status.success() {
            return Err(CoreError::Internal("Cover download failed".into()));
        }
        let code: u16 = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .unwrap_or(0);

        if matches!(code, 301 | 302 | 303 | 307 | 308) {
            let headers = fs::read_to_string(&headers_path).unwrap_or_default();
            let next_loc = headers.lines().find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.trim()
                    .eq_ignore_ascii_case("location")
                    .then(|| v.trim().to_string())
            });
            let Some(loc) = next_loc else {
                return Err(CoreError::Internal("Redirect missing Location header".into()));
            };
            let Some(resolved) = resolve_relative_url(&current_url, &loc) else {
                return Err(CoreError::InvalidPath("Invalid redirect URL".into()));
            };
            current_url = resolved;
            continue;
        }

        if !(200..300).contains(&code) {
            return Err(CoreError::Internal(format!(
                "Cover image server returned HTTP {code}"
            )));
        }

        let bytes = fs::read(&body_path)?;
        return validate_and_encode_raster_cover(&bytes)
            .ok_or_else(|| CoreError::Internal("Downloaded URL was not a valid cover image".into()));
    }

    Err(CoreError::Internal("Too many redirects while downloading cover".into()))
}

fn resolve_confined_workdir_file(workdir: &Path, candidate: &str) -> Option<PathBuf> {
    let trimmed = candidate.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let canonical_dir = fs::canonicalize(workdir).ok()?;
    let joined = if Path::new(trimmed).is_absolute() {
        PathBuf::from(trimmed)
    } else {
        workdir.join(trimmed)
    };
    let canonical = fs::canonicalize(&joined).ok()?;
    if !canonical.starts_with(&canonical_dir) || !canonical.is_file() {
        return None;
    }
    Some(canonical)
}

fn read_agent_saved_cover(workdir: &Path, hinted_file: Option<&str>) -> Option<(Vec<u8>, &'static str)> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(hint) = hinted_file {
        if let Some(p) = resolve_confined_workdir_file(workdir, hint) {
            candidates.push(p);
        }
    }
    for name in ["cover.png", "cover.jpg", "cover.jpeg", "cover.webp", "cover.svg"] {
        if let Some(p) = resolve_confined_workdir_file(workdir, name) {
            if !candidates.contains(&p) {
                candidates.push(p);
            }
        }
    }
    if let Ok(entries) = fs::read_dir(workdir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "svg") {
                if let Ok(canon) = fs::canonicalize(&p) {
                    if !candidates.contains(&canon) {
                        candidates.push(canon);
                    }
                }
            }
        }
    }

    for path in candidates {
        let Ok(bytes) = fs::read(&path) else { continue };
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if ext == "svg" {
            if let Ok(text) = std::str::from_utf8(&bytes) {
                if let Some(sanitized) = sanitize_svg_cover(text) {
                    return Some((sanitized, "image/svg+xml"));
                }
            }
            continue;
        }
        if let Some(jpeg) = validate_and_encode_raster_cover(&bytes) {
            return Some((jpeg, "image/jpeg"));
        }
    }
    None
}

/// Resolve a missing cover for a library ebook (`epub` or `pdf`) using the user's
/// default configured AI CLI agent (with automatic failover to remaining enabled
/// providers if the default CLI fails to start or authenticate).
pub fn resolve_library_item_cover(
    data_dir: &Path,
    db: &CabinetDb,
    item_id: &str,
) -> CoreResult<CoverResolutionOutcome> {
    let item = get_library_item(db, item_id)?
        .ok_or_else(|| CoreError::NotFound(format!("Library item not found: {item_id}")))?;

    if item.cover_url.is_some() {
        return Ok(CoverResolutionOutcome {
            item,
            source: "existing".into(),
            provider: None,
        });
    }
    if item.kind == "rss_article" {
        return Ok(CoverResolutionOutcome {
            item,
            source: "skipped".into(),
            provider: None,
        });
    }

    let candidates = find_cli_provider_candidates(data_dir);
    if candidates.is_empty() {
        return Ok(CoverResolutionOutcome {
            item,
            source: "unavailable".into(),
            provider: None,
        });
    }

    let clean_title = normalize_cover_query_title(&item.title);

    for (provider, model) in candidates.into_iter().take(3) {
        let Ok(workdir) = TempDir::new() else {
            continue;
        };
        let prompt = build_cover_search_prompt(
            &clean_title,
            &item.title,
            &item.author,
            item.isbn.as_deref(),
            item.publisher.as_deref(),
            &item.kind,
            workdir.path(),
        );

        let Ok(output) =
            run_headless_agent_task(&provider, model.as_deref(), &prompt, workdir.path(), 90)
        else {
            continue;
        };

        let parsed = parse_agent_cover_response(&output);
        let mut resolved_cover: Option<(Vec<u8>, &'static str, &'static str)> = None;

        // 1. Prefer verified web cover URL if provided
        if let Some(ref url) = parsed.image_url {
            if let Ok(jpeg) = fetch_ssrf_safe_cover_image(url) {
                resolved_cover = Some((jpeg, "image/jpeg", "web"));
            }
        }

        // 2. Otherwise inspect any cover image file the agent saved in the isolated temp dir
        if resolved_cover.is_none() {
            if let Some((bytes, mime)) =
                read_agent_saved_cover(workdir.path(), parsed.file.as_deref())
            {
                let src = if parsed.mode.as_deref() == Some("web") {
                    "web"
                } else {
                    "generated"
                };
                resolved_cover = Some((bytes, mime, src));
            }
        }

        // 3. Otherwise inspect inline SVG returned by the agent
        if resolved_cover.is_none() {
            if let Some(ref svg_raw) = parsed.svg {
                if let Some(sanitized) = sanitize_svg_cover(svg_raw) {
                    resolved_cover = Some((sanitized, "image/svg+xml", "generated"));
                }
            }
        }

        // 4. If the agent returned a web URL that failed to fetch/decode, ask the same
        //    default AI agent directly to generate a bespoke cover based on the title.
        if resolved_cover.is_none() {
            let gen_prompt = build_cover_generate_only_prompt(
                &clean_title,
                &item.author,
                &item.kind,
                workdir.path(),
            );
            if let Ok(gen_out) = run_headless_agent_task(
                &provider,
                model.as_deref(),
                &gen_prompt,
                workdir.path(),
                60,
            ) {
                let gen_parsed = parse_agent_cover_response(&gen_out);
                if let Some((bytes, mime)) =
                    read_agent_saved_cover(workdir.path(), gen_parsed.file.as_deref())
                {
                    resolved_cover = Some((bytes, mime, "generated"));
                } else if let Some(ref svg_raw) = gen_parsed.svg {
                    if let Some(sanitized) = sanitize_svg_cover(svg_raw) {
                        resolved_cover = Some((sanitized, "image/svg+xml", "generated"));
                    }
                }
            }
        }

        if let Some((bytes, mime, source)) = resolved_cover {
            let updated = set_library_item_cover(data_dir, db, item_id, &bytes, mime)?;
            return Ok(CoverResolutionOutcome {
                item: updated,
                source: source.to_string(),
                provider: Some(provider),
            });
        }
    }

    Ok(CoverResolutionOutcome {
        item,
        source: "unavailable".into(),
        provider: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_hyphenated_pdf_titles() {
        assert_eq!(
            normalize_cover_query_title("Shaping-the-Future-of-Mathematics-in-the-Age-of-AI"),
            "Shaping the Future of Mathematics in the Age of AI"
        );
        assert_eq!(
            normalize_cover_query_title("Agentic-AI-Complete-Learning-Guide"),
            "Agentic AI Complete Learning Guide"
        );
        assert_eq!(
            normalize_cover_query_title("How to Live a Meaningful Life"),
            "How to Live a Meaningful Life"
        );
    }

    #[test]
    fn parses_agent_json_and_inline_svg_responses() {
        let web_out = "I found the cover on Open Library.\n```json\n{\"mode\":\"web\",\"imageUrl\":\"https://covers.openlibrary.org/b/id/12345-L.jpg\"}\n```";
        let parsed = parse_agent_cover_response(web_out);
        assert_eq!(parsed.mode.as_deref(), Some("web"));
        assert_eq!(
            parsed.image_url.as_deref(),
            Some("https://covers.openlibrary.org/b/id/12345-L.jpg")
        );

        let file_out = "Saved bespoke cover.\n{\"mode\":\"generated\",\"file\":\"cover.svg\"}";
        let parsed2 = parse_agent_cover_response(file_out);
        assert_eq!(parsed2.mode.as_deref(), Some("generated"));
        assert_eq!(parsed2.file.as_deref(), Some("cover.svg"));

        let bare_svg = "<svg viewBox=\"0 0 400 600\"><rect width=\"400\" height=\"600\" fill=\"#112233\"/><text x=\"40\" y=\"200\">Book</text></svg>";
        let parsed3 = parse_agent_cover_response(bare_svg);
        assert!(parsed3.svg.as_deref().unwrap().starts_with("<svg"));
    }

    #[test]
    fn sanitizes_svg_covers_strictly() {
        let dirty = r##"<svg viewBox="0 0 400 600" onload="alert(1)"><script>evil()</script><rect width="400" height="600" fill="#123456"/><image href="https://evil.test/track.png" width="10" height="10"/><a xlink:href="javascript:alert(2)"><text x="20" y="100" onclick="x()">Title</text></a></svg>"##;
        let cleaned_bytes = sanitize_svg_cover(dirty).expect("sanitized svg");
        let cleaned = String::from_utf8(cleaned_bytes).unwrap();
        assert!(cleaned.contains("xmlns=\"http://www.w3.org/2000/svg\""));
        assert!(!cleaned.contains("<script"));
        assert!(!cleaned.contains("onload"));
        assert!(!cleaned.contains("onclick"));
        assert!(!cleaned.contains("javascript:"));
        assert!(!cleaned.contains("https://evil.test"));
        assert!(cleaned.contains("<rect"));
    }

    #[test]
    fn confines_agent_saved_cover_paths_to_workdir() {
        let dir = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let secret = outside.path().join("cover.svg");
        fs::write(
            &secret,
            "<svg viewBox=\"0 0 400 600\"><rect width=\"400\" height=\"600\" fill=\"#000\"/><text x=\"10\" y=\"50\">Outside</text></svg>",
        )
        .unwrap();
        assert!(resolve_confined_workdir_file(dir.path(), &secret.to_string_lossy()).is_none());
        assert!(resolve_confined_workdir_file(dir.path(), "../escape.svg").is_none());

        let inside = dir.path().join("cover.svg");
        fs::write(
            &inside,
            "<svg viewBox=\"0 0 400 600\"><rect width=\"400\" height=\"600\" fill=\"#223344\"/><text x=\"20\" y=\"80\">Inside</text></svg>",
        )
        .unwrap();
        let (bytes, mime) = read_agent_saved_cover(dir.path(), Some("cover.svg")).unwrap();
        assert_eq!(mime, "image/svg+xml");
        assert!(String::from_utf8(bytes).unwrap().contains("Inside"));
    }
}
