use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use utoipa::ToSchema;

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FrontmatterData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub department: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedMarkdown {
    pub frontmatter: FrontmatterData,
    pub content: String,
    pub headings: Vec<String>,
    pub plaintext: String,
    pub lines: Vec<String>,
}

static LIST_MARKER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\s]*(?:[-*+]|\d+\.)\s+").unwrap());
static TASK_MARKER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[[ xX]\]\s+").unwrap());
static ATX_HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#{1,6}\s+").unwrap());
static ATX_HEADING_CAPTURE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^#{1,6}\s+(.+?)\s*$").unwrap());
static SETEXT_UNDERLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[=-]+\s*$").unwrap());
static BLOCKQUOTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^>\s?").unwrap());
static BOLD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*(.+?)\*\*|__(.+?)__").unwrap());
static INLINE_CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`([^`]+)`").unwrap());
static MD_LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"!?\[([^\]]*)\]\(([^)]+)\)").unwrap());
static WIKI_LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\[([^\]]+?)(?:\|([^\]]+))?\]\]").unwrap());
static HTML_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());

/// Split YAML frontmatter (`---\n...\n---`) from markdown body.
pub fn split_frontmatter(raw: &str) -> (FrontmatterData, String) {
    let normalized = raw.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (FrontmatterData::default(), normalized);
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
        return (FrontmatterData::default(), normalized);
    };

    let yaml_block = &rest[..yaml_end];
    let body = rest[body_start..].to_string();

    let fm = parse_yaml_frontmatter(yaml_block).unwrap_or_default();
    (fm, body)
}

fn parse_yaml_frontmatter(yaml_block: &str) -> Option<FrontmatterData> {
    let value: serde_yaml_ng::Value = serde_yaml_ng::from_str(yaml_block).ok()?;
    let map = value.as_mapping()?;

    let get_str = |key: &str| -> Option<String> {
        map.get(serde_yaml_ng::Value::String(key.to_string()))
            .and_then(|v| match v {
                serde_yaml_ng::Value::String(s) => Some(s.clone()),
                serde_yaml_ng::Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
    };

    let tags = map
        .get(serde_yaml_ng::Value::String("tags".to_string()))
        .and_then(|v| v.as_sequence())
        .map(|seq| {
            seq.iter()
                .filter_map(|item| item.as_str().map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let public = map
        .get(serde_yaml_ng::Value::String("public".to_string()))
        .and_then(|v| v.as_bool());

    let order = map
        .get(serde_yaml_ng::Value::String("order".to_string()))
        .and_then(|v| v.as_f64());

    Some(FrontmatterData {
        title: get_str("title"),
        tags,
        icon: get_str("icon"),
        order,
        modified: get_str("modified"),
        public,
        slug: get_str("slug"),
        display_name: get_str("displayName"),
        role: get_str("role"),
        department: get_str("department"),
        provider: get_str("provider"),
    })
}

pub fn extract_headings(markdown: &str) -> Vec<String> {
    let normalized = markdown.replace("\r\n", "\n");
    let mut headings = Vec::new();
    let mut in_fence = false;
    for line in normalized.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(caps) = ATX_HEADING_CAPTURE.captures(line) {
            if let Some(m) = caps.get(1) {
                headings.push(m.as_str().trim().to_string());
            }
        }
    }
    headings
}

pub fn markdown_to_plaintext(markdown: &str) -> (String, Vec<String>) {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let mut in_code_fence = false;
    let mut out: Vec<String> = Vec::new();

    for raw in normalized.split('\n') {
        if raw.trim_start().starts_with("```") {
            in_code_fence = !in_code_fence;
            out.push(String::new());
            continue;
        }
        if in_code_fence {
            out.push(raw.to_string());
            continue;
        }
        if SETEXT_UNDERLINE.is_match(raw)
            && out.last().is_some_and(|prev| !prev.trim().is_empty())
        {
            out.push(String::new());
            continue;
        }

        let mut line = ATX_HEADING.replace(raw, "").into_owned();
        line = BLOCKQUOTE.replace(&line, "").into_owned();
        line = LIST_MARKER.replace(&line, "").into_owned();
        line = TASK_MARKER.replace(&line, "").into_owned();
        line = MD_LINK.replace_all(&line, "$1").into_owned();
        line = WIKI_LINK
            .replace_all(&line, |caps: &regex::Captures<'_>| {
                caps.get(2)
                    .or_else(|| caps.get(1))
                    .map(|m| m.as_str())
                    .unwrap_or("")
                    .to_string()
            })
            .into_owned();
        line = BOLD
            .replace_all(&line, |caps: &regex::Captures<'_>| {
                caps.get(1)
                    .or_else(|| caps.get(2))
                    .map(|m| m.as_str())
                    .unwrap_or("")
                    .to_string()
            })
            .into_owned();
        line = INLINE_CODE.replace_all(&line, "$1").into_owned();
        line = HTML_TAG.replace_all(&line, "").into_owned();

        out.push(line);
    }

    let text = out.join("\n");
    (text, out)
}

pub fn parse_markdown(raw: &str) -> ParsedMarkdown {
    let (frontmatter, content) = split_frontmatter(raw);
    let headings = extract_headings(&content);
    let (plaintext, lines) = markdown_to_plaintext(&content);
    ParsedMarkdown {
        frontmatter,
        content,
        headings,
        plaintext,
        lines,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_frontmatter_headings_and_plaintext() {
        let doc = "---\ntitle: Quarterly Plan\ntags:\n  - strategy\n  - q4\nicon: rocket\n---\n# Overview\nSee [[Roadmap|Q4 Roadmap]] and **bold** `code`.\n";
        let parsed = parse_markdown(doc);
        assert_eq!(parsed.frontmatter.title.as_deref(), Some("Quarterly Plan"));
        assert_eq!(parsed.frontmatter.tags, vec!["strategy", "q4"]);
        assert_eq!(parsed.frontmatter.icon.as_deref(), Some("rocket"));
        assert_eq!(parsed.headings, vec!["Overview"]);
        assert!(parsed.plaintext.contains("See Q4 Roadmap and bold code."));
    }
}
