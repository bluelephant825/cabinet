use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_yaml_ng::{Mapping, Value as YamlValue};
use tempfile::NamedTempFile;
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};
use crate::path_policy::resolve_content_path;

const CABINET_MANIFEST_FILE: &str = ".cabinet";

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoomMeta {
    pub path: String,
    pub name: String,
    pub icon: Option<String>,
    pub theme: Option<String>,
    pub color: Option<String>,
    pub is_root: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HomeConfig {
    pub default_room: Option<String>,
    pub last_active_room: Option<String>,
    pub last_active_path: Option<String>,
    pub active_cabinet: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoomsListResponse {
    pub rooms: Vec<RoomMeta>,
    pub default_room: Option<String>,
    pub home: HomeConfig,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomRequest {
    pub slug: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub theme: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
}

fn deserialize_double_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRoomRequest {
    pub path: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub theme: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub color: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteRoomResponse {
    pub ok: bool,
    pub path: String,
    pub trashed_to: String,
}

fn humanize(slug: &str) -> String {
    let words: Vec<String> = slug
        .split(['-', '_'])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect();
    if words.is_empty() {
        "Untitled".to_string()
    } else {
        words.join(" ")
    }
}

fn validate_room_slug(slug: &str) -> CoreResult<String> {
    let trimmed = slug.trim().trim_matches('/');
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.starts_with('.')
        || trimmed.contains("..")
    {
        return Err(CoreError::InvalidPath(format!("invalid room slug: {slug}")));
    }
    Ok(trimmed.to_string())
}

fn read_manifest_mapping(dir: &Path) -> Option<Mapping> {
    let raw = fs::read_to_string(dir.join(CABINET_MANIFEST_FILE)).ok()?;
    let val: YamlValue = serde_yaml_ng::from_str(&raw).ok()?;
    val.as_mapping().cloned()
}

fn write_manifest_atomic(dir: &Path, mapping: &Mapping) -> CoreResult<()> {
    fs::create_dir_all(dir)?;
    let yaml_text = serde_yaml_ng::to_string(&YamlValue::Mapping(mapping.clone()))
        .map_err(|e| CoreError::Internal(format!("yaml serialize failed: {e}")))?;
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(yaml_text.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(dir.join(CABINET_MANIFEST_FILE))
        .map_err(|e| CoreError::Io(e.error))?;
    Ok(())
}

fn room_from_manifest(cabinet_path: &str, dir_name: &str, manifest: &Mapping) -> RoomMeta {
    let name = manifest
        .get(YamlValue::String("name".into()))
        .and_then(YamlValue::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| humanize(dir_name));

    let room_map = manifest
        .get(YamlValue::String("room".into()))
        .and_then(YamlValue::as_mapping);
    let get_room_str = |k: &str| -> Option<String> {
        room_map
            .and_then(|m| m.get(YamlValue::String(k.into())))
            .and_then(YamlValue::as_str)
            .map(String::from)
    };

    RoomMeta {
        path: cabinet_path.to_string(),
        name,
        icon: get_room_str("icon"),
        theme: get_room_str("theme"),
        color: get_room_str("color"),
        is_root: false,
    }
}

pub fn get_home_config(data_parent_dir: &Path) -> HomeConfig {
    let path = data_parent_dir.join(".home").join("home.json");
    let Ok(raw) = fs::read_to_string(path) else {
        return HomeConfig::default();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return HomeConfig::default();
    };
    let get_s = |k: &str| val.get(k).and_then(serde_json::Value::as_str).map(String::from);
    HomeConfig {
        default_room: get_s("defaultRoom"),
        last_active_room: get_s("lastActiveRoom"),
        last_active_path: get_s("lastActivePath"),
        active_cabinet: get_s("activeCabinet").or_else(|| get_s("activeVault")),
    }
}

pub fn patch_home_config(
    data_parent_dir: &Path,
    last_active_room: Option<&str>,
    last_active_path: Option<Option<&str>>,
    default_room: Option<&str>,
) -> CoreResult<HomeConfig> {
    let home_dir = data_parent_dir.join(".home");
    fs::create_dir_all(&home_dir)?;
    let path = home_dir.join("home.json");
    let mut obj = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    if let Some(room) = last_active_room {
        obj.insert("lastActiveRoom".into(), serde_json::Value::String(room.to_string()));
    }
    if let Some(p) = last_active_path {
        match p {
            Some(v) => {
                obj.insert("lastActivePath".into(), serde_json::Value::String(v.to_string()));
            }
            None => {
                obj.insert("lastActivePath".into(), serde_json::Value::Null);
            }
        }
    }
    if let Some(def) = default_room {
        obj.insert("defaultRoom".into(), serde_json::Value::String(def.to_string()));
    }

    let serialized = serde_json::to_string_pretty(&serde_json::Value::Object(obj))
        .map_err(|e| CoreError::Internal(format!("home.json serialize failed: {e}")))?;
    let mut tmp = NamedTempFile::new_in(&home_dir)?;
    tmp.write_all(serialized.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(&path).map_err(|e| CoreError::Io(e.error))?;
    Ok(get_home_config(data_parent_dir))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RootCabinetMeta {
    pub name: String,
    pub active: bool,
}

const SHARED_TOP_LEVEL: &[&str] = &[".home", ".cabinet-state", "cabinet-backups", "bookmarks.json"];

fn is_root_cabinet_dir(data_parent_dir: &Path, name: &str) -> bool {
    if name.starts_with('.') || SHARED_TOP_LEVEL.contains(&name) {
        return false;
    }
    let dir = data_parent_dir.join(name);
    if !dir.is_dir() {
        return false;
    }
    if dir.join(CABINET_MANIFEST_FILE).is_file() {
        return true;
    }
    dir.join(".home").join("home.json").is_file()
        && dir.join("Cabinet").join(CABINET_MANIFEST_FILE).is_file()
}

pub fn list_root_cabinets(
    data_parent_dir: &Path,
    active_data_dir: &Path,
) -> (Vec<RootCabinetMeta>, String) {
    let home = get_home_config(data_parent_dir);
    let active_name = home
        .active_cabinet
        .or_else(|| {
            active_data_dir
                .file_name()
                .and_then(|s| s.to_str())
                .map(String::from)
        })
        .unwrap_or_else(|| "Cabinet".to_string());

    let mut names = Vec::new();
    if let Ok(entries) = fs::read_dir(data_parent_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if is_root_cabinet_dir(data_parent_dir, &name) {
                names.push(name);
            }
        }
    }
    names.sort_by_key(|a| a.to_ascii_lowercase());
    let cabinets = names
        .into_iter()
        .map(|name| RootCabinetMeta {
            active: name == active_name,
            name,
        })
        .collect();
    (cabinets, active_name)
}

pub fn set_active_cabinet(data_parent_dir: &Path, raw_name: &str) -> CoreResult<String> {
    let name = raw_name.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || !is_root_cabinet_dir(data_parent_dir, name)
    {
        return Err(CoreError::InvalidPath(format!("unknown cabinet: {raw_name}")));
    }
    let home_dir = data_parent_dir.join(".home");
    fs::create_dir_all(&home_dir)?;
    let path = home_dir.join("home.json");
    let mut obj = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    obj.insert("activeCabinet".into(), serde_json::Value::String(name.to_string()));
    let serialized = serde_json::to_string_pretty(&serde_json::Value::Object(obj))
        .map_err(|e| CoreError::Internal(format!("home.json serialize failed: {e}")))?;
    let mut tmp = NamedTempFile::new_in(&home_dir)?;
    tmp.write_all(serialized.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(&path).map_err(|e| CoreError::Io(e.error))?;
    Ok(name.to_string())
}

pub fn read_cabinet_manifest_json(dir: &Path) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(dir.join(CABINET_MANIFEST_FILE)).ok()?;
    serde_yaml_ng::from_str::<serde_json::Value>(&raw).ok()
}

pub fn list_rooms(data_dir: &Path, data_parent_dir: &Path) -> CoreResult<RoomsListResponse> {
    let mut rooms = Vec::new();
    if let Ok(entries) = fs::read_dir(data_dir) {
        let mut dir_names: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    return None;
                }
                if fs::metadata(e.path()).ok()?.is_dir() {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        dir_names.sort();

        for name in dir_names {
            let Some(manifest) = read_manifest_mapping(&data_dir.join(&name)) else {
                continue;
            };
            if manifest
                .get(YamlValue::String("kind".into()))
                .and_then(YamlValue::as_str)
                == Some("home")
            {
                continue;
            }
            rooms.push(room_from_manifest(&name, &name, &manifest));
        }
    }

    if rooms.is_empty() {
        if let Some(manifest) = read_manifest_mapping(data_dir) {
            if manifest
                .get(YamlValue::String("kind".into()))
                .and_then(YamlValue::as_str)
                != Some("home")
            {
                let base = data_dir
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Cabinet");
                let mut meta = room_from_manifest(".", base, &manifest);
                meta.is_root = true;
                rooms.push(meta);
            }
        }
    }

    let home = get_home_config(data_parent_dir);
    let default_room = home
        .default_room
        .as_deref()
        .filter(|d| rooms.iter().any(|r| r.path == *d))
        .map(String::from)
        .or_else(|| rooms.first().map(|r| r.path.clone()));

    Ok(RoomsListResponse {
        rooms,
        default_room,
        home,
    })
}

pub fn create_room(data_dir: &Path, req: CreateRoomRequest) -> CoreResult<RoomMeta> {
    let slug = validate_room_slug(&req.slug)?;
    let room_dir = resolve_content_path(data_dir, &slug)?;
    if room_dir.join(CABINET_MANIFEST_FILE).exists() {
        return Err(CoreError::InvalidPath(format!("room already exists: {slug}")));
    }

    let display_name = req
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| humanize(&slug));

    let mut manifest = Mapping::new();
    manifest.insert(YamlValue::String("name".into()), YamlValue::String(display_name));

    let mut room_sub = Mapping::new();
    if let Some(icon) = req.icon {
        room_sub.insert(YamlValue::String("icon".into()), YamlValue::String(icon));
    }
    if let Some(theme) = req.theme {
        room_sub.insert(YamlValue::String("theme".into()), YamlValue::String(theme));
    }
    if let Some(color) = req.color {
        room_sub.insert(YamlValue::String("color".into()), YamlValue::String(color));
    }
    if !room_sub.is_empty() {
        manifest.insert(YamlValue::String("room".into()), YamlValue::Mapping(room_sub));
    }

    write_manifest_atomic(&room_dir, &manifest)?;
    Ok(room_from_manifest(&slug, &slug, &manifest))
}

pub fn update_room_meta(data_dir: &Path, req: UpdateRoomRequest) -> CoreResult<RoomMeta> {
    let slug = validate_room_slug(&req.path)?;
    let room_dir = resolve_content_path(data_dir, &slug)?;
    if !room_dir.is_dir() {
        return Err(CoreError::NotFound(slug));
    }

    let mut manifest = read_manifest_mapping(&room_dir).unwrap_or_default();
    if let Some(name) = req.name {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            manifest.insert(
                YamlValue::String("name".into()),
                YamlValue::String(trimmed.to_string()),
            );
        }
    }

    let mut room_sub = manifest
        .get(YamlValue::String("room".into()))
        .and_then(YamlValue::as_mapping)
        .cloned()
        .unwrap_or_default();

    for (key, patch) in [
        ("icon", req.icon),
        ("theme", req.theme),
        ("color", req.color),
    ] {
        if let Some(opt_val) = patch {
            match opt_val {
                Some(v) => {
                    room_sub.insert(YamlValue::String(key.into()), YamlValue::String(v));
                }
                None => {
                    room_sub.remove(YamlValue::String(key.into()));
                }
            }
        }
    }

    if room_sub.is_empty() {
        manifest.remove(YamlValue::String("room".into()));
    } else {
        manifest.insert(
            YamlValue::String("room".into()),
            YamlValue::Mapping(room_sub),
        );
    }

    write_manifest_atomic(&room_dir, &manifest)?;
    Ok(room_from_manifest(&slug, &slug, &manifest))
}

/// Reversible room soft-delete: moves `<data_dir>/<slug>` to `<data_dir>/.trash/<slug>-<ts>`.
pub fn delete_room(data_dir: &Path, room_path: &str) -> CoreResult<DeleteRoomResponse> {
    let slug = validate_room_slug(room_path)?;
    let room_dir = resolve_content_path(data_dir, &slug)?;
    if !room_dir.is_dir() {
        return Err(CoreError::NotFound(slug));
    }

    let trash_root = data_dir.join(".trash");
    fs::create_dir_all(&trash_root)?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let trashed_name = format!("{slug}-{ts}");
    let trashed_dir = trash_root.join(&trashed_name);
    fs::rename(&room_dir, &trashed_dir)?;

    Ok(DeleteRoomResponse {
        ok: true,
        path: slug,
        trashed_to: format!(".trash/{trashed_name}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn room_create_list_update_and_soft_delete_roundtrip() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();

        let created = create_room(
            root,
            CreateRoomRequest {
                slug: "engineering".into(),
                name: Some("Engineering".into()),
                icon: Some("code".into()),
                theme: None,
                color: Some("#2563eb".into()),
            },
        )
        .unwrap();
        assert_eq!(created.path, "engineering");
        assert_eq!(created.icon.as_deref(), Some("code"));

        let listed = list_rooms(root, root).unwrap();
        assert_eq!(listed.rooms.len(), 1);
        assert_eq!(listed.default_room.as_deref(), Some("engineering"));

        let patch: UpdateRoomRequest = serde_json::from_str(
            r#"{"path":"engineering","name":"Core Eng","icon":null,"theme":"paper"}"#,
        )
        .unwrap();
        let updated = update_room_meta(root, patch).unwrap();
        assert_eq!(updated.name, "Core Eng");
        assert_eq!(updated.icon, None);
        assert_eq!(updated.theme.as_deref(), Some("paper"));
        assert_eq!(updated.color.as_deref(), Some("#2563eb"));

        let deleted = delete_room(root, "engineering").unwrap();
        assert!(deleted.ok);
        assert!(root.join(&deleted.trashed_to).is_dir());
        assert!(list_rooms(root, root).unwrap().rooms.is_empty());
    }
}
