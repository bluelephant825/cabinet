use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

use chrono::Utc;
use serde_json::{Map, Value};

use crate::error::{CoreError, CoreResult};
use crate::files::write_page_with_frontmatter;
use crate::path_policy::resolve_content_path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipUriRequest {
    pub file: String,
    pub content: Option<String>,
    pub clipboard: bool,
    pub silent: bool,
    pub vault: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedClip {
    pub path: String,
    pub title: String,
}

/// Normalize a virtual page path: trim, strip leading/trailing slashes,
/// collapse repeated slashes, drop a trailing `.md`/`.mdx` extension.
/// Rejects empty results and any `.`/`..`/backslash segments.
pub fn normalize_clip_path(raw: &str) -> CoreResult<String> {
    let trimmed = raw.trim();
    if trimmed.contains('\\') || trimmed.contains('\0') {
        return Err(CoreError::InvalidPath("Invalid page path".into()));
    }

    let mut collapsed = String::with_capacity(trimmed.len());
    let mut prev_slash = false;
    for ch in trimmed.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push('/');
                prev_slash = true;
            }
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }

    let mut s = collapsed.trim_matches('/');
    let lower = s.to_ascii_lowercase();
    if lower.ends_with(".mdx") {
        s = &s[..s.len() - 4];
    } else if lower.ends_with(".md") {
        s = &s[..s.len() - 3];
    }
    let s = s.trim_end_matches('/');

    if s.is_empty() {
        return Err(CoreError::InvalidPath("Missing page path".into()));
    }

    for segment in s.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(CoreError::InvalidPath("Invalid page path".into()));
        }
    }

    Ok(s.to_string())
}

fn percent_decode_form(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut params = HashMap::new();
    if query.is_empty() {
        return params;
    }
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (percent_decode_form(k), percent_decode_form(v)),
            None => (percent_decode_form(pair), String::new()),
        };
        params.entry(k).or_insert(v);
    }
    params
}

pub fn parse_clip_uri(uri: &str) -> CoreResult<ClipUriRequest> {
    let Some((scheme, rest)) = uri.split_once("://") else {
        return Err(CoreError::InvalidPath("Not a valid URI".into()));
    };
    if !scheme.eq_ignore_ascii_case("cabinet") {
        return Err(CoreError::InvalidPath("Not a cabinet:// URI".into()));
    }

    let without_fragment = rest.split('#').next().unwrap_or("");
    let (authority_and_path, query) = match without_fragment.split_once('?') {
        Some((a, q)) => (a, q),
        None => (without_fragment, ""),
    };
    let host = authority_and_path.split('/').next().unwrap_or("");
    if !host.eq_ignore_ascii_case("new") {
        return Err(CoreError::InvalidPath("Unsupported cabinet:// action".into()));
    }

    let params = parse_query_params(query);
    let raw_file = match params.get("file") {
        Some(f) => f.clone(),
        None => format!(
            "{}/{}",
            params.get("path").map(String::as_str).unwrap_or(""),
            params.get("name").map(String::as_str).unwrap_or("")
        ),
    };
    let file = normalize_clip_path(&raw_file)?;
    let content = params.get("content").filter(|s| !s.is_empty()).cloned();

    Ok(ClipUriRequest {
        file,
        content,
        clipboard: params.get("clipboard").map(String::as_str) == Some("true"),
        silent: params.get("silent").map(String::as_str) == Some("true"),
        vault: params.get("vault").cloned(),
    })
}

/// Read system clipboard with pinned UTF-8 locale (so LaunchServices-spawned apps don't
/// receive MacRoman bytes from `pbpaste`).
pub fn read_system_clipboard() -> Result<String, String> {
    let candidates: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbpaste", &[])]
    } else if cfg!(target_os = "windows") {
        &[(
            "powershell",
            &[
                "-NoProfile",
                "-Command",
                "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
            ],
        )]
    } else {
        &[
            ("wl-paste", &["--no-newline"]),
            ("xclip", &["-selection", "clipboard", "-o"]),
        ]
    };

    for (program, args) in candidates {
        let mut cmd = Command::new(program);
        cmd.args(*args)
            .env("LC_ALL", "en_US.UTF-8")
            .env("LANG", "en_US.UTF-8")
            .env("LC_CTYPE", "UTF-8");
        if let Ok(output) = cmd.output() {
            if output.status.success() {
                return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
            }
        }
    }

    Err("Clipboard is empty or unreadable.".into())
}

/// Split YAML frontmatter preserving all arbitrary keys (e.g. `source`, `author`, `published`,
/// `tags`, `description`) as a JSON object map.
pub fn split_raw_frontmatter(raw: &str) -> (Map<String, Value>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (Map::new(), normalized);
    };

    let mut end_idx = None;
    let mut offset = 0usize;
    for line in rest.split_inclusive('\n') {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            end_idx = Some((offset, offset + line.len()));
            break;
        }
        offset += line.len();
    }

    let Some((yaml_end, body_start)) = end_idx else {
        return (Map::new(), normalized);
    };

    let yaml_block = &rest[..yaml_end];
    let body = rest[body_start..].to_string();

    if yaml_block.trim().is_empty() {
        return (Map::new(), body);
    }

    match serde_yaml_ng::from_str::<serde_yaml_ng::Value>(yaml_block)
        .ok()
        .and_then(|v| serde_json::to_value(v).ok())
    {
        Some(Value::Object(map)) => (map, body),
        Some(Value::Null) => (Map::new(), body),
        _ => (Map::new(), normalized),
    }
}

fn page_exists(data_dir: &Path, virtual_path: &str) -> CoreResult<bool> {
    let direct_md = resolve_content_path(data_dir, &format!("{virtual_path}.md"))?;
    if direct_md.exists() {
        return Ok(true);
    }
    let direct_mdx = resolve_content_path(data_dir, &format!("{virtual_path}.mdx"))?;
    if direct_mdx.exists() {
        return Ok(true);
    }
    let index_md = resolve_content_path(data_dir, &format!("{virtual_path}/index.md"))?;
    Ok(index_md.exists())
}

/// Return `virtual_path`, else `virtual_path 1`, `virtual_path 2`, ... until unoccupied.
pub fn unique_page_path(data_dir: &Path, virtual_path: &str) -> CoreResult<String> {
    if !page_exists(data_dir, virtual_path)? {
        return Ok(virtual_path.to_string());
    }
    for i in 1u64.. {
        let candidate = format!("{virtual_path} {i}");
        if !page_exists(data_dir, &candidate)? {
            return Ok(candidate);
        }
    }
    Err(CoreError::Internal("unable to allocate unique clip path".into()))
}

pub fn save_clip(data_dir: &Path, file: &str, markdown: &str) -> CoreResult<SavedClip> {
    let normalized = normalize_clip_path(file)?;
    let (mut frontmatter, body) = split_raw_frontmatter(markdown);

    let title = frontmatter
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            normalized
                .rsplit('/')
                .next()
                .unwrap_or(&normalized)
                .to_string()
        });

    frontmatter.insert("title".into(), Value::String(title.clone()));
    if !frontmatter.contains_key("created")
        || frontmatter.get("created").is_some_and(Value::is_null)
    {
        frontmatter.insert("created".into(), Value::String(Utc::now().to_rfc3339()));
    }

    let target = unique_page_path(data_dir, &normalized)?;
    write_page_with_frontmatter(data_dir, &target, &body, Some(&frontmatter))?;

    Ok(SavedClip {
        path: target,
        title,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn normalizes_and_validates_clip_paths() {
        assert_eq!(normalize_clip_path("/Inbox//My Article.md/").unwrap(), "Inbox/My Article");
        assert_eq!(normalize_clip_path("Clips/Note.MDX").unwrap(), "Clips/Note");
        assert!(normalize_clip_path("").is_err());
        assert!(normalize_clip_path("Inbox/../etc/passwd").is_err());
        assert!(normalize_clip_path("Inbox/./bad").is_err());
        assert!(normalize_clip_path(r"Inbox\bad").is_err());
    }

    #[test]
    fn parses_cabinet_new_uris() {
        let req = parse_clip_uri(
            "cabinet://new?file=Inbox%2FHello+World.md&content=---%0Atitle%3A+Hi%0A---%0ABody&silent=true",
        )
        .unwrap();
        assert_eq!(req.file, "Inbox/Hello World");
        assert_eq!(req.content.as_deref(), Some("---\ntitle: Hi\n---\nBody"));
        assert!(req.silent);
        assert!(!req.clipboard);

        let req2 = parse_clip_uri("cabinet://new?path=Clips&name=Clipped&clipboard=true").unwrap();
        assert_eq!(req2.file, "Clips/Clipped");
        assert!(req2.clipboard);
        assert!(req2.content.is_none());

        assert!(parse_clip_uri("obsidian://new?file=Clips/Nope&content=x").is_err());
        assert!(parse_clip_uri("cabinet://other?file=Clips/Nope").is_err());
    }

    #[test]
    fn saves_clip_preserving_frontmatter_and_uniquifying_collisions() {
        let tmp = TempDir::new().unwrap();
        let md = "---\ntitle: \"Green IT\"\nsource: \"https://example.com/green-it\"\ntags:\n  - clippings\n---\n# Green IT\n\nArticle body.\n";

        let first = save_clip(tmp.path(), "Inbox/Green IT", md).unwrap();
        assert_eq!(first.path, "Inbox/Green IT");
        assert_eq!(first.title, "Green IT");

        let disk = fs::read_to_string(tmp.path().join("Inbox/Green IT.md")).unwrap();
        assert!(disk.contains("source: https://example.com/green-it"));
        assert!(disk.contains("title: Green IT"));
        assert!(disk.contains("Article body."));

        let second = save_clip(tmp.path(), "Inbox/Green IT", md).unwrap();
        assert_eq!(second.path, "Inbox/Green IT 1");
        assert!(tmp.path().join("Inbox/Green IT 1.md").is_file());
    }
}
