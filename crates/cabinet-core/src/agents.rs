use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::CoreResult;
use crate::markdown::split_frontmatter;
use crate::path_policy::{in_room, is_hidden_entry, room_of};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PersonaSummary {
    pub slug: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub department: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cabinet: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cabinet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    pub turn_count: usize,
}

pub fn list_personas(
    data_dir: &Path,
    cabinet: Option<&str>,
    include_other_rooms: bool,
) -> CoreResult<Vec<PersonaSummary>> {
    let mut files = Vec::new();
    find_persona_files(data_dir, &mut files);

    let mut out = Vec::new();
    for fs_path in files {
        let cab = room_of(data_dir, &fs_path);
        if !in_room(cab.as_deref(), cabinet, include_other_rooms) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&fs_path) else {
            continue;
        };
        let (fm, _) = split_frontmatter(&raw);
        let fallback_slug = fs_path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .unwrap_or("agent")
            .to_string();
        let slug = fm.slug.filter(|s| !s.is_empty()).unwrap_or(fallback_slug);
        let title = fm
            .display_name
            .filter(|s| !s.is_empty())
            .or(fm.title.filter(|s| !s.is_empty()))
            .unwrap_or_else(|| slug.clone());

        out.push(PersonaSummary {
            slug,
            title,
            role: fm.role,
            department: fm.department,
            provider: fm.provider,
            tags: fm.tags,
            cabinet: cab,
        });
    }

    out.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
    Ok(out)
}

fn find_persona_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".agents" {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if name == ".agents" {
            if let Ok(subs) = fs::read_dir(&path) {
                for sub in subs.flatten() {
                    let persona = sub.path().join("persona.md");
                    if persona.is_file() {
                        out.push(persona);
                    }
                }
            }
        } else if !is_hidden_entry(&name) {
            find_persona_files(&path, out);
        }
    }
}

pub fn list_conversations(
    data_dir: &Path,
    cabinet: Option<&str>,
    include_other_rooms: bool,
    limit: usize,
) -> CoreResult<Vec<ConversationSummary>> {
    let mut dirs = Vec::new();
    find_conversation_dirs(data_dir, &mut dirs);

    let mut out = Vec::new();
    for conv_dir in dirs {
        let meta_path = conv_dir.join("meta.json");
        let Ok(raw) = fs::read_to_string(&meta_path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let get_s = |k: &str| val.get(k).and_then(serde_json::Value::as_str).map(String::from);

        let cab = get_s("cabinetPath")
            .or_else(|| get_s("cabinet"))
            .or_else(|| room_of(data_dir, &conv_dir));
        if !in_room(cab.as_deref(), cabinet, include_other_rooms) {
            continue;
        }

        let id = get_s("id").unwrap_or_else(|| {
            conv_dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("unknown")
                .to_string()
        });
        let turns_dir = conv_dir.join("turns");
        let turn_count = fs::read_dir(&turns_dir)
            .ok()
            .map(|it| {
                it.flatten()
                    .filter(|e| {
                        e.path()
                            .extension()
                            .and_then(|ext| ext.to_str())
                            == Some("md")
                    })
                    .count()
            })
            .unwrap_or(0);

        out.push(ConversationSummary {
            id,
            title: get_s("title"),
            agent: get_s("agentSlug").or_else(|| get_s("agent")),
            status: get_s("status"),
            cabinet: cab,
            created_at: get_s("createdAt"),
            updated_at: get_s("updatedAt"),
            turn_count,
        });
    }

    // Newest first by updatedAt (falling back to createdAt).
    out.sort_by(|a, b| {
        let tb = b.updated_at.as_deref().or(b.created_at.as_deref()).unwrap_or("");
        let ta = a.updated_at.as_deref().or(a.created_at.as_deref()).unwrap_or("");
        tb.cmp(ta)
    });
    out.truncate(limit.clamp(1, 500));
    Ok(out)
}

fn find_conversation_dirs(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".agents" {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if name == ".agents" {
            let conv_root = path.join(".conversations");
            if let Ok(convs) = fs::read_dir(&conv_root) {
                for conv in convs.flatten() {
                    let cp = conv.path();
                    if cp.is_dir() && cp.join("meta.json").is_file() {
                        out.push(cp);
                    }
                }
            }
        } else if !is_hidden_entry(&name) {
            find_conversation_dirs(&path, out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn lists_room_scoped_personas_and_conversations() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();

        fs::create_dir_all(root.join("work/.agents/researcher")).unwrap();
        fs::write(
            root.join("work/.agents/researcher/persona.md"),
            "---\nslug: researcher\ndisplayName: Lead Researcher\nrole: Research\n---\nBody\n",
        )
        .unwrap();

        fs::create_dir_all(root.join("work/.agents/.conversations/conv-1/turns")).unwrap();
        fs::write(
            root.join("work/.agents/.conversations/conv-1/meta.json"),
            r#"{"id":"conv-1","title":"Rust Core Review","agentSlug":"researcher","status":"completed","updatedAt":"2026-12-04T20:00:00Z"}"#,
        )
        .unwrap();
        fs::write(
            root.join("work/.agents/.conversations/conv-1/turns/001-user.md"),
            "hello",
        )
        .unwrap();

        // Fail-closed when room omitted
        assert!(list_personas(root, None, false).unwrap().is_empty());
        assert!(list_conversations(root, None, false, 20).unwrap().is_empty());

        let personas = list_personas(root, Some("work"), false).unwrap();
        assert_eq!(personas.len(), 1);
        assert_eq!(personas[0].title, "Lead Researcher");

        let convs = list_conversations(root, Some("work"), false, 20).unwrap();
        assert_eq!(convs.len(), 1);
        assert_eq!(convs[0].turn_count, 1);
        assert_eq!(convs[0].title.as_deref(), Some("Rust Core Review"));
    }
}
