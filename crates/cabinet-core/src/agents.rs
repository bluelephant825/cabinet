use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use tempfile::NamedTempFile;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult};
use crate::markdown::split_frontmatter;
use crate::path_policy::{in_room, is_hidden_entry, resolve_content_path, room_of};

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
pub struct PersonaDetail {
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
    pub content: String,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WritePersonaRequest {
    #[serde(default)]
    pub cabinet: Option<String>,
    pub content: String,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
    pub turn_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationTurn {
    pub id: String,
    pub turn: usize,
    pub role: String,
    pub ts: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub awaiting_input: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDetail {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cabinet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub awaiting_input: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_hint: Option<String>,
    pub turn_count: usize,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript: Option<String>,
    pub turns: Vec<ConversationTurn>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversationRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub cabinet: Option<String>,
    pub agent: String,
    #[serde(default)]
    pub title: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AppendTurnRequest {
    #[serde(default)]
    pub cabinet: Option<String>,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub turn: Option<usize>,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub awaiting_input: Option<bool>,
    #[serde(default)]
    pub pending: Option<bool>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationRequest {
    #[serde(default)]
    pub cabinet: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub awaiting_input: Option<bool>,
    #[serde(default)]
    pub error_kind: Option<String>,
    #[serde(default)]
    pub error_hint: Option<String>,
    #[serde(default)]
    pub clear_error: bool,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(default)]
    pub done_at: Option<String>,
    #[serde(default)]
    pub clear_done_at: bool,
    #[serde(default)]
    pub archived_at: Option<String>,
    #[serde(default)]
    pub clear_archived_at: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentOkResponse {
    pub ok: bool,
    pub id: String,
}

fn validate_identifier(raw: &str, label: &str) -> CoreResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.starts_with('.')
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(CoreError::InvalidPath(format!("invalid {label}: {raw}")));
    }
    Ok(trimmed.to_string())
}

fn resolve_agents_root(data_dir: &Path, cabinet: Option<&str>) -> CoreResult<(PathBuf, Option<String>)> {
    let trimmed = cabinet.map(str::trim).filter(|s| !s.is_empty() && *s != ".");
    match trimmed {
        Some(cab) => {
            let room_dir = resolve_content_path(data_dir, cab)?;
            Ok((room_dir.join(".agents"), Some(cab.trim_matches('/').to_string())))
        }
        None => Ok((data_dir.join(".agents"), None)),
    }
}

fn write_text_atomic(target: &Path, content: &str) -> CoreResult<()> {
    let parent = target
        .parent()
        .ok_or_else(|| CoreError::Internal("missing parent directory".into()))?;
    fs::create_dir_all(parent)?;
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(content.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(target).map_err(|e| CoreError::Io(e.error))?;
    Ok(())
}

fn parse_persona_file(data_dir: &Path, fs_path: &Path) -> CoreResult<PersonaDetail> {
    let raw = fs::read_to_string(fs_path)?;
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
    let cab = room_of(data_dir, fs_path);

    Ok(PersonaDetail {
        slug,
        title,
        role: fm.role,
        department: fm.department,
        provider: fm.provider,
        tags: fm.tags,
        cabinet: cab,
        content: raw,
    })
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
        let Ok(detail) = parse_persona_file(data_dir, &fs_path) else {
            continue;
        };
        out.push(PersonaSummary {
            slug: detail.slug,
            title: detail.title,
            role: detail.role,
            department: detail.department,
            provider: detail.provider,
            tags: detail.tags,
            cabinet: detail.cabinet,
        });
    }

    out.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
    Ok(out)
}

pub fn read_persona(
    data_dir: &Path,
    slug: &str,
    cabinet: Option<&str>,
) -> CoreResult<PersonaDetail> {
    let clean_slug = validate_identifier(slug, "persona slug")?;
    let (agents_root, _) = resolve_agents_root(data_dir, cabinet)?;
    let persona_path = agents_root.join(&clean_slug).join("persona.md");
    if !persona_path.is_file() {
        return Err(CoreError::NotFound(clean_slug));
    }
    parse_persona_file(data_dir, &persona_path)
}

pub fn write_persona_atomic(
    data_dir: &Path,
    slug: &str,
    req: WritePersonaRequest,
) -> CoreResult<PersonaDetail> {
    let clean_slug = validate_identifier(slug, "persona slug")?;
    let (agents_root, _) = resolve_agents_root(data_dir, req.cabinet.as_deref())?;
    let persona_path = agents_root.join(&clean_slug).join("persona.md");
    write_text_atomic(&persona_path, &req.content)?;
    parse_persona_file(data_dir, &persona_path)
}

pub fn delete_persona(
    data_dir: &Path,
    slug: &str,
    cabinet: Option<&str>,
) -> CoreResult<AgentOkResponse> {
    let clean_slug = validate_identifier(slug, "persona slug")?;
    let (agents_root, _) = resolve_agents_root(data_dir, cabinet)?;
    let persona_dir = agents_root.join(&clean_slug);
    let persona_path = persona_dir.join("persona.md");
    if !persona_path.is_file() {
        return Err(CoreError::NotFound(clean_slug));
    }
    fs::remove_file(&persona_path)?;
    let _ = fs::remove_dir(&persona_dir);
    Ok(AgentOkResponse {
        ok: true,
        id: clean_slug,
    })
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
        let Ok(val) = serde_json::from_str::<JsonValue>(&raw) else {
            continue;
        };
        let get_s = |k: &str| val.get(k).and_then(JsonValue::as_str).map(String::from);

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
        let turn_count = count_conversation_turns(&conv_dir, &val);

        out.push(ConversationSummary {
            id,
            title: get_s("title"),
            agent: get_s("agentSlug").or_else(|| get_s("agent")),
            status: get_s("status"),
            cabinet: cab,
            created_at: get_s("createdAt").or_else(|| get_s("startedAt")),
            updated_at: get_s("updatedAt"),
            done_at: get_s("doneAt"),
            archived_at: get_s("archivedAt"),
            turn_count,
        });
    }

    // Newest first by updatedAt (falling back to createdAt).
    out.sort_by(|a, b| {
        let tb = b
            .updated_at
            .as_deref()
            .or(b.created_at.as_deref())
            .unwrap_or("");
        let ta = a
            .updated_at
            .as_deref()
            .or(a.created_at.as_deref())
            .unwrap_or("");
        tb.cmp(ta)
    });
    out.truncate(limit.clamp(1, 500));
    Ok(out)
}

fn count_conversation_turns(conv_dir: &Path, meta: &JsonValue) -> usize {
    let turns_dir = conv_dir.join("turns");
    let file_count = fs::read_dir(&turns_dir)
        .ok()
        .map(|it| {
            it.flatten()
                .filter(|e| e.path().extension().and_then(|ext| ext.to_str()) == Some("md"))
                .count()
        })
        .unwrap_or(0);
    if file_count > 0 {
        return file_count;
    }
    if let Some(n) = meta.get("turnCount").and_then(JsonValue::as_u64) {
        return n as usize;
    }
    if conv_dir.join("prompt.md").is_file() {
        1
    } else {
        0
    }
}

fn locate_conversation_dir(
    data_dir: &Path,
    id: &str,
    cabinet_hint: Option<&str>,
) -> CoreResult<PathBuf> {
    let clean_id = validate_identifier(id, "conversation id")?;

    if let Some(cab) = cabinet_hint.map(str::trim).filter(|s| !s.is_empty()) {
        let (agents_root, _) = resolve_agents_root(data_dir, Some(cab))?;
        let candidate = agents_root.join(".conversations").join(&clean_id);
        if candidate.is_dir() && candidate.join("meta.json").is_file() {
            return Ok(candidate);
        }
    }

    let root_candidate = data_dir
        .join(".agents")
        .join(".conversations")
        .join(&clean_id);
    if root_candidate.is_dir() && root_candidate.join("meta.json").is_file() {
        return Ok(root_candidate);
    }

    let mut dirs = Vec::new();
    find_conversation_dirs(data_dir, &mut dirs);
    for dir in dirs {
        if dir.file_name().and_then(|n| n.to_str()) == Some(clean_id.as_str()) {
            return Ok(dir);
        }
    }

    Err(CoreError::NotFound(clean_id))
}

fn parse_turn_filename(name: &str) -> Option<(usize, String)> {
    let stem = name.strip_suffix(".md")?;
    let (num_str, role) = stem.split_once('-')?;
    if num_str.len() != 3 || !num_str.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if role != "user" && role != "agent" {
        return None;
    }
    let turn = num_str.parse::<usize>().ok()?;
    Some((turn, role.to_string()))
}

fn deserialize_turn_file(raw: &str, fallback_turn: usize, fallback_role: &str) -> ConversationTurn {
    let (fm_map, body) = split_raw_frontmatter(raw);
    let get_s = |k: &str| {
        fm_map
            .as_ref()
            .and_then(|m| m.get(serde_yaml_ng::Value::String(k.into())))
            .and_then(serde_yaml_ng::Value::as_str)
            .map(String::from)
    };
    let get_u = |k: &str| {
        fm_map
            .as_ref()
            .and_then(|m| m.get(serde_yaml_ng::Value::String(k.into())))
            .and_then(serde_yaml_ng::Value::as_u64)
            .map(|v| v as usize)
    };
    let get_i = |k: &str| {
        fm_map
            .as_ref()
            .and_then(|m| m.get(serde_yaml_ng::Value::String(k.into())))
            .and_then(serde_yaml_ng::Value::as_i64)
            .map(|v| v as i32)
    };
    let get_b = |k: &str| {
        fm_map
            .as_ref()
            .and_then(|m| m.get(serde_yaml_ng::Value::String(k.into())))
            .and_then(serde_yaml_ng::Value::as_bool)
    };

    ConversationTurn {
        id: get_s("id").unwrap_or_else(|| format!("t-{fallback_turn}-{fallback_role}")),
        turn: get_u("turn").unwrap_or(fallback_turn),
        role: get_s("role").unwrap_or_else(|| fallback_role.to_string()),
        ts: get_s("ts").unwrap_or_else(|| Utc::now().to_rfc3339()),
        content: body.trim().to_string(),
        exit_code: get_i("exitCode"),
        error: get_s("error"),
        awaiting_input: get_b("awaitingInput"),
        pending: get_b("pending"),
    }
}

fn split_raw_frontmatter(raw: &str) -> (Option<serde_yaml_ng::Mapping>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let Some(rest) = normalized.strip_prefix("---\n") else {
        return (None, normalized);
    };
    let Some(end_idx) = rest.find("\n---\n").or_else(|| rest.find("\n---")) else {
        return (None, normalized);
    };
    let yaml_block = &rest[..end_idx];
    let body_start = end_idx + 4;
    let body = rest
        .get(body_start..)
        .unwrap_or("")
        .strip_prefix('\n')
        .unwrap_or_else(|| rest.get(body_start..).unwrap_or(""))
        .to_string();
    let parsed = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(yaml_block)
        .ok()
        .and_then(|v| v.as_mapping().cloned());
    (parsed, body)
}

fn serialize_turn_file(turn: &ConversationTurn) -> CoreResult<String> {
    let mut map = serde_yaml_ng::Mapping::new();
    map.insert(
        serde_yaml_ng::Value::String("id".into()),
        serde_yaml_ng::Value::String(turn.id.clone()),
    );
    map.insert(
        serde_yaml_ng::Value::String("turn".into()),
        serde_yaml_ng::Value::Number((turn.turn as u64).into()),
    );
    map.insert(
        serde_yaml_ng::Value::String("role".into()),
        serde_yaml_ng::Value::String(turn.role.clone()),
    );
    map.insert(
        serde_yaml_ng::Value::String("ts".into()),
        serde_yaml_ng::Value::String(turn.ts.clone()),
    );
    if let Some(code) = turn.exit_code {
        map.insert(
            serde_yaml_ng::Value::String("exitCode".into()),
            serde_yaml_ng::Value::Number((code as i64).into()),
        );
    }
    if let Some(ref err) = turn.error {
        map.insert(
            serde_yaml_ng::Value::String("error".into()),
            serde_yaml_ng::Value::String(err.clone()),
        );
    }
    if turn.awaiting_input == Some(true) {
        map.insert(
            serde_yaml_ng::Value::String("awaitingInput".into()),
            serde_yaml_ng::Value::Bool(true),
        );
    }
    if turn.pending == Some(true) {
        map.insert(
            serde_yaml_ng::Value::String("pending".into()),
            serde_yaml_ng::Value::Bool(true),
        );
    }
    let yaml = serde_yaml_ng::to_string(&serde_yaml_ng::Value::Mapping(map))
        .map_err(|e| CoreError::Internal(format!("yaml serialize failed: {e}")))?;
    Ok(format!("---\n{yaml}---\n{}\n", turn.content))
}

fn build_conversation_detail(data_dir: &Path, conv_dir: &Path) -> CoreResult<ConversationDetail> {
    let raw_meta = fs::read_to_string(conv_dir.join("meta.json"))?;
    let val: JsonValue = serde_json::from_str(&raw_meta)
        .map_err(|e| CoreError::Internal(format!("invalid conversation meta.json: {e}")))?;
    let get_s = |k: &str| val.get(k).and_then(JsonValue::as_str).map(String::from);
    let get_b = |k: &str| val.get(k).and_then(JsonValue::as_bool);

    let id = get_s("id").unwrap_or_else(|| {
        conv_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("unknown")
            .to_string()
    });
    let cab = room_of(data_dir, conv_dir)
        .or_else(|| get_s("cabinetPath"))
        .or_else(|| get_s("cabinet"));
    let created_at = get_s("createdAt").or_else(|| get_s("startedAt"));
    let updated_at = get_s("updatedAt");
    let completed_at = get_s("completedAt");

    let prompt = fs::read_to_string(conv_dir.join("prompt.md")).unwrap_or_default();
    let transcript = fs::read_to_string(conv_dir.join("transcript.txt"))
        .ok()
        .filter(|s| !s.is_empty());

    let mut turns = Vec::new();
    let base_ts = created_at
        .clone()
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    if !prompt.is_empty() {
        turns.push(ConversationTurn {
            id: format!("{id}-t1-user"),
            turn: 1,
            role: "user".into(),
            ts: base_ts.clone(),
            content: prompt.trim().to_string(),
            exit_code: None,
            error: None,
            awaiting_input: None,
            pending: None,
        });
    }
    if let Some(ref tr) = transcript {
        turns.push(ConversationTurn {
            id: format!("{id}-t1-agent"),
            turn: 1,
            role: "agent".into(),
            ts: updated_at.clone().unwrap_or(base_ts),
            content: tr.trim().to_string(),
            exit_code: val
                .get("exitCode")
                .and_then(JsonValue::as_i64)
                .map(|v| v as i32),
            error: None,
            awaiting_input: get_b("awaitingInput"),
            pending: None,
        });
    }

    let turns_dir = conv_dir.join("turns");
    if let Ok(entries) = fs::read_dir(&turns_dir) {
        let mut parsed_files: Vec<(usize, u8, PathBuf, String)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some((turn_num, role)) = parse_turn_filename(&name) {
                let role_ord = if role == "user" { 0 } else { 1 };
                parsed_files.push((turn_num, role_ord, entry.path(), role));
            }
        }
        parsed_files.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
        for (turn_num, _, path, role) in parsed_files {
            if let Ok(raw) = fs::read_to_string(&path) {
                turns.push(deserialize_turn_file(&raw, turn_num, &role));
            }
        }
    }

    let max_turn = turns.iter().map(|t| t.turn).max().unwrap_or(0);
    let turn_count = max_turn.max(count_conversation_turns(conv_dir, &val));

    Ok(ConversationDetail {
        id,
        title: get_s("title"),
        agent: get_s("agentSlug").or_else(|| get_s("agent")),
        status: get_s("status"),
        trigger: get_s("trigger"),
        cabinet: cab,
        summary: get_s("summary"),
        awaiting_input: get_b("awaitingInput"),
        created_at,
        updated_at,
        completed_at,
        done_at: get_s("doneAt"),
        archived_at: get_s("archivedAt"),
        error_kind: get_s("errorKind"),
        error_hint: get_s("errorHint"),
        turn_count,
        prompt,
        transcript,
        turns,
    })
}

pub fn create_conversation(
    data_dir: &Path,
    req: CreateConversationRequest,
) -> CoreResult<ConversationDetail> {
    let agent = validate_identifier(&req.agent, "agent slug")?;
    let id = match req.id.as_deref() {
        Some(raw) if !raw.trim().is_empty() => validate_identifier(raw, "conversation id")?,
        _ => format!("conv-{}", &Uuid::new_v4().simple().to_string()[..12]),
    };
    let (agents_root, clean_cab) = resolve_agents_root(data_dir, req.cabinet.as_deref())?;
    let conv_dir = agents_root.join(".conversations").join(&id);
    if conv_dir.join("meta.json").is_file() {
        return Err(CoreError::InvalidPath(format!(
            "conversation already exists: {id}"
        )));
    }

    let now = Utc::now().to_rfc3339();
    let status = req
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("running")
        .to_string();
    let trigger = req
        .trigger
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("manual")
        .to_string();
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let first_line = req.prompt.lines().next().unwrap_or("Conversation").trim();
            first_line.chars().take(80).collect()
        });

    let mut meta = JsonMap::new();
    meta.insert("id".into(), JsonValue::String(id.clone()));
    meta.insert("title".into(), JsonValue::String(title));
    meta.insert("agentSlug".into(), JsonValue::String(agent));
    meta.insert("status".into(), JsonValue::String(status));
    meta.insert("trigger".into(), JsonValue::String(trigger));
    if let Some(cab) = clean_cab {
        meta.insert("cabinetPath".into(), JsonValue::String(cab));
    }
    meta.insert("startedAt".into(), JsonValue::String(now.clone()));
    meta.insert("createdAt".into(), JsonValue::String(now.clone()));
    meta.insert("updatedAt".into(), JsonValue::String(now));
    meta.insert("turnCount".into(), JsonValue::from(1));

    let meta_json = serde_json::to_string_pretty(&JsonValue::Object(meta))
        .map_err(|e| CoreError::Internal(format!("json serialize failed: {e}")))?;
    write_text_atomic(&conv_dir.join("meta.json"), &meta_json)?;
    write_text_atomic(&conv_dir.join("prompt.md"), &req.prompt)?;

    build_conversation_detail(data_dir, &conv_dir)
}

pub fn get_conversation(
    data_dir: &Path,
    id: &str,
    cabinet_hint: Option<&str>,
) -> CoreResult<ConversationDetail> {
    let conv_dir = locate_conversation_dir(data_dir, id, cabinet_hint)?;
    build_conversation_detail(data_dir, &conv_dir)
}

pub fn append_conversation_turn(
    data_dir: &Path,
    id: &str,
    req: AppendTurnRequest,
) -> CoreResult<ConversationTurn> {
    let role = req.role.trim();
    if role != "user" && role != "agent" {
        return Err(CoreError::InvalidPath(format!(
            "invalid turn role (expected user or agent): {role}"
        )));
    }
    let conv_dir = locate_conversation_dir(data_dir, id, req.cabinet.as_deref())?;
    let existing = build_conversation_detail(data_dir, &conv_dir)?;

    let turn_num = req.turn.unwrap_or_else(|| {
        if role == "agent" && existing.transcript.is_none() && existing.turn_count <= 1 {
            1
        } else {
            let max_turn = existing.turns.iter().map(|t| t.turn).max().unwrap_or(1);
            if role == "user" {
                max_turn + 1
            } else {
                // Reply to latest user turn if it has no agent response yet.
                let has_agent_on_max = existing
                    .turns
                    .iter()
                    .any(|t| t.turn == max_turn && t.role == "agent");
                if has_agent_on_max {
                    max_turn + 1
                } else {
                    max_turn.max(2)
                }
            }
        }
    });

    let now = Utc::now().to_rfc3339();
    let turn = ConversationTurn {
        id: format!("t-{}", &Uuid::new_v4().simple().to_string()[..10]),
        turn: turn_num,
        role: role.to_string(),
        ts: now.clone(),
        content: req.content.clone(),
        exit_code: req.exit_code,
        error: req.error.clone(),
        awaiting_input: req.awaiting_input,
        pending: req.pending,
    };

    if turn_num == 1 && role == "agent" {
        write_text_atomic(&conv_dir.join("transcript.txt"), &req.content)?;
    } else {
        let filename = format!("{turn_num:03}-{role}.md");
        let serialized = serialize_turn_file(&turn)?;
        write_text_atomic(&conv_dir.join("turns").join(filename), &serialized)?;
    }

    // Patch meta.json atomically while preserving all existing fields.
    let meta_path = conv_dir.join("meta.json");
    let raw_meta = fs::read_to_string(&meta_path)?;
    let mut meta_obj = serde_json::from_str::<JsonValue>(&raw_meta)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    meta_obj.insert("updatedAt".into(), JsonValue::String(now.clone()));
    let next_count = existing.turn_count.max(turn_num);
    meta_obj.insert("turnCount".into(), JsonValue::from(next_count as u64));
    if let Some(status) = req.status {
        if status == "completed" || status == "failed" || status == "cancelled" {
            meta_obj.insert("completedAt".into(), JsonValue::String(now));
            meta_obj.insert("awaitingInput".into(), JsonValue::Bool(false));
        }
        if status == "running" {
            meta_obj.remove("doneAt");
            meta_obj.remove("errorKind");
            meta_obj.remove("errorHint");
        } else if status != "failed" {
            meta_obj.remove("errorKind");
            meta_obj.remove("errorHint");
        }
        meta_obj.insert("status".into(), JsonValue::String(status));
    }
    if let Some(summary) = req.summary {
        meta_obj.insert("summary".into(), JsonValue::String(summary));
    }
    if let Some(awaiting) = req.awaiting_input {
        meta_obj.insert("awaitingInput".into(), JsonValue::Bool(awaiting));
    }
    if let Some(code) = req.exit_code {
        meta_obj.insert("exitCode".into(), JsonValue::from(code));
    }

    let meta_json = serde_json::to_string_pretty(&JsonValue::Object(meta_obj))
        .map_err(|e| CoreError::Internal(format!("json serialize failed: {e}")))?;
    write_text_atomic(&meta_path, &meta_json)?;

    Ok(turn)
}

pub fn update_conversation_meta(
    data_dir: &Path,
    id: &str,
    req: UpdateConversationRequest,
) -> CoreResult<ConversationDetail> {
    let conv_dir = locate_conversation_dir(data_dir, id, req.cabinet.as_deref())?;
    let meta_path = conv_dir.join("meta.json");
    let raw_meta = fs::read_to_string(&meta_path)?;
    let mut meta_obj = serde_json::from_str::<JsonValue>(&raw_meta)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let now = Utc::now().to_rfc3339();
    meta_obj.insert("updatedAt".into(), JsonValue::String(now.clone()));

    if let Some(title) = req.title {
        meta_obj.insert("title".into(), JsonValue::String(title));
    }
    if let Some(status) = req.status {
        if (status == "completed" || status == "failed" || status == "cancelled")
            && req.completed_at.is_none()
            && !meta_obj.contains_key("completedAt")
        {
            meta_obj.insert("completedAt".into(), JsonValue::String(now));
        }
        // Clear any previous error badge when transitioning out of failed state.
        if status != "failed" && req.error_kind.is_none() {
            meta_obj.remove("errorKind");
            meta_obj.remove("errorHint");
        }
        meta_obj.insert("status".into(), JsonValue::String(status));
    }
    if let Some(summary) = req.summary {
        meta_obj.insert("summary".into(), JsonValue::String(summary));
    }
    if let Some(awaiting) = req.awaiting_input {
        meta_obj.insert("awaitingInput".into(), JsonValue::Bool(awaiting));
    }
    if req.clear_error {
        meta_obj.remove("errorKind");
        meta_obj.remove("errorHint");
    }
    if let Some(kind) = req.error_kind {
        meta_obj.insert("errorKind".into(), JsonValue::String(kind));
    }
    if let Some(hint) = req.error_hint {
        meta_obj.insert("errorHint".into(), JsonValue::String(hint));
    }
    if let Some(completed) = req.completed_at {
        meta_obj.insert("completedAt".into(), JsonValue::String(completed));
    }
    if req.clear_done_at {
        meta_obj.remove("doneAt");
    } else if let Some(done) = req.done_at {
        meta_obj.insert("doneAt".into(), JsonValue::String(done));
    }
    if req.clear_archived_at {
        meta_obj.remove("archivedAt");
    } else if let Some(archived) = req.archived_at {
        meta_obj.insert("archivedAt".into(), JsonValue::String(archived));
    }

    let meta_json = serde_json::to_string_pretty(&JsonValue::Object(meta_obj))
        .map_err(|e| CoreError::Internal(format!("json serialize failed: {e}")))?;
    write_text_atomic(&meta_path, &meta_json)?;

    build_conversation_detail(data_dir, &conv_dir)
}

pub fn delete_conversation(
    data_dir: &Path,
    id: &str,
    cabinet_hint: Option<&str>,
) -> CoreResult<AgentOkResponse> {
    let clean_id = validate_identifier(id, "conversation id")?;
    let conv_dir = locate_conversation_dir(data_dir, &clean_id, cabinet_hint)?;
    fs::remove_dir_all(&conv_dir)?;
    Ok(AgentOkResponse {
        ok: true,
        id: clean_id,
    })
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

    #[test]
    fn persona_and_conversation_full_crud_and_multiturn_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("work")).unwrap();

        // Persona write/read/delete
        let p = write_persona_atomic(
            root,
            "architect",
            WritePersonaRequest {
                cabinet: Some("work".into()),
                content: "---\nslug: architect\ndisplayName: Systems Architect\nprovider: claude\n---\nDesign specs.\n".into(),
            },
        )
        .unwrap();
        assert_eq!(p.title, "Systems Architect");
        assert_eq!(p.cabinet.as_deref(), Some("work"));
        assert_eq!(
            read_persona(root, "architect", Some("work")).unwrap().slug,
            "architect"
        );

        // Conversation create -> turn 1 agent -> turn 2 user/agent -> patch -> delete
        let created = create_conversation(
            root,
            CreateConversationRequest {
                id: Some("conv-phase5".into()),
                cabinet: Some("work".into()),
                agent: "architect".into(),
                title: Some("Phase 5A Plan".into()),
                prompt: "Design the Rust conversation store.".into(),
                trigger: Some("manual".into()),
                status: None,
            },
        )
        .unwrap();
        assert_eq!(created.id, "conv-phase5");
        assert_eq!(created.turns.len(), 1);
        assert_eq!(created.turns[0].role, "user");

        // Turn 1 agent response writes transcript.txt
        let t1_agent = append_conversation_turn(
            root,
            "conv-phase5",
            AppendTurnRequest {
                cabinet: Some("work".into()),
                role: "agent".into(),
                content: "Here is the Rust store plan.".into(),
                turn: None,
                exit_code: Some(0),
                error: None,
                awaiting_input: Some(true),
                pending: None,
                status: None,
                summary: None,
            },
        )
        .unwrap();
        assert_eq!(t1_agent.turn, 1);
        assert!(root.join("work/.agents/.conversations/conv-phase5/transcript.txt").is_file());

        // Turn 2 follow-up writes turns/002-user.md and turns/002-agent.md
        let t2_user = append_conversation_turn(
            root,
            "conv-phase5",
            AppendTurnRequest {
                cabinet: Some("work".into()),
                role: "user".into(),
                content: "Add atomic writes.".into(),
                turn: None,
                exit_code: None,
                error: None,
                awaiting_input: None,
                pending: None,
                status: None,
                summary: None,
            },
        )
        .unwrap();
        assert_eq!(t2_user.turn, 2);

        let t2_agent = append_conversation_turn(
            root,
            "conv-phase5",
            AppendTurnRequest {
                cabinet: Some("work".into()),
                role: "agent".into(),
                content: "Done with NamedTempFile.".into(),
                turn: None,
                exit_code: Some(0),
                error: None,
                awaiting_input: Some(false),
                pending: None,
                status: Some("completed".into()),
                summary: Some("Implemented atomic conversation store".into()),
            },
        )
        .unwrap();
        assert_eq!(t2_agent.turn, 2);

        let detail = get_conversation(root, "conv-phase5", None).unwrap();
        assert_eq!(detail.turns.len(), 4);
        assert_eq!(detail.status.as_deref(), Some("completed"));
        assert_eq!(
            detail.summary.as_deref(),
            Some("Implemented atomic conversation store")
        );

        let patched = update_conversation_meta(
            root,
            "conv-phase5",
            UpdateConversationRequest {
                cabinet: None,
                title: Some("Phase 5A Plan (Done)".into()),
                awaiting_input: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(patched.title.as_deref(), Some("Phase 5A Plan (Done)"));

        assert!(delete_conversation(root, "conv-phase5", Some("work")).unwrap().ok);
        assert!(get_conversation(root, "conv-phase5", None).is_err());

        assert!(delete_persona(root, "architect", Some("work")).unwrap().ok);
        assert!(read_persona(root, "architect", Some("work")).is_err());
    }
}
