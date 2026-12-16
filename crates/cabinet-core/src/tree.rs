use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::CoreResult;
use crate::markdown::split_frontmatter;
use crate::path_policy::{is_hidden_entry, is_markdown_file};

const ORDER_SIDECAR: &str = ".cabinet-order.yaml";
const CABINET_MANIFEST_FILE: &str = ".cabinet";
const CABINET_LINK_META_CANDIDATES: &[&str] = &[".cabinet-meta.yaml", ".cabinet-meta"];

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TreeGoogleFrontmatter {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embed_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TreeFrontmatter {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub google: Option<TreeGoogleFrontmatter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_sibling_page: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub node_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_repo: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_linked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frontmatter: Option<TreeFrontmatter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(no_recursion)]
    pub children: Option<Vec<TreeNode>>,
}

/// In-process tree cache invalidated immediately by the FSEvents watcher and API mutations.
#[derive(Clone)]
pub struct TreeCache {
    data_dir: PathBuf,
    entries: Arc<RwLock<HashMap<bool, Vec<TreeNode>>>>,
}

impl TreeCache {
    pub fn new(data_dir: PathBuf) -> Self {
        let data_dir = fs::canonicalize(&data_dir).unwrap_or(data_dir);
        Self {
            data_dir,
            entries: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn invalidate(&self) {
        if let Ok(mut map) = self.entries.write() {
            map.clear();
        }
    }

    pub fn get_tree(&self, show_hidden: bool, fresh: bool) -> CoreResult<Vec<TreeNode>> {
        if !fresh {
            if let Ok(map) = self.entries.read() {
                if let Some(cached) = map.get(&show_hidden) {
                    return Ok(cached.clone());
                }
            }
        }
        let tree = build_tree(&self.data_dir, show_hidden)?;
        if let Ok(mut map) = self.entries.write() {
            map.insert(show_hidden, tree.clone());
        }
        Ok(tree)
    }
}

pub fn build_tree(data_dir: &Path, show_hidden: bool) -> CoreResult<Vec<TreeNode>> {
    let root = fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let children = build_tree_recursive(&root, &root, &HashSet::new(), show_hidden)?;

    let root_manifest = read_yaml_map(&root.join(CABINET_MANIFEST_FILE));
    if root_manifest.is_empty() {
        return Ok(children);
    }

    let manifest_name = root_manifest
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Cabinet")
        .to_string();

    let root_index = root.join("index.md");
    let root_fm = if root_index.is_file() {
        read_frontmatter_for_tree(&root_index)
    } else {
        TreeFrontmatter::default()
    };

    Ok(vec![TreeNode {
        name: manifest_name.clone(),
        path: ".".to_string(),
        node_type: "cabinet".to_string(),
        has_repo: None,
        is_linked: None,
        frontmatter: Some(TreeFrontmatter {
            title: root_fm.title.or(Some(manifest_name)),
            icon: root_fm.icon,
            order: root_fm.order,
            google: root_fm.google,
            public: None,
            has_sibling_page: None,
        }),
        children: Some(children),
    }])
}

fn build_tree_recursive(
    root: &Path,
    dir: &Path,
    ancestors: &HashSet<PathBuf>,
    show_hidden: bool,
) -> CoreResult<Vec<TreeNode>> {
    let real_dir = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    if ancestors.contains(&real_dir) {
        return Ok(Vec::new());
    }
    let mut next_ancestors = ancestors.clone();
    next_ancestors.insert(real_dir);

    let Ok(read_dir) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };

    struct DirItem {
        name: String,
        path: PathBuf,
        is_dir: bool,
        is_symlink: bool,
    }

    let mut items = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let sym_meta = fs::symlink_metadata(&path);
        let is_symlink = sym_meta
            .as_ref()
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        items.push(DirItem {
            name,
            path,
            is_dir: meta.is_dir(),
            is_symlink,
        });
    }

    let dir_names: HashSet<String> = items
        .iter()
        .filter(|e| e.is_dir && (show_hidden || !is_hidden_entry(&e.name)))
        .map(|e| e.name.clone())
        .collect();

    let md_base_names: HashSet<String> = items
        .iter()
        .filter(|e| {
            !e.is_dir
                && (show_hidden || !is_hidden_entry(&e.name))
                && is_markdown_file(&e.name)
                && !is_index_markdown(&e.name)
        })
        .map(|e| strip_md_ext(&e.name).to_string())
        .collect();

    let sidecar_orders = read_order_sidecar(&dir.join(ORDER_SIDECAR));
    let mut nodes: Vec<TreeNode> = Vec::new();

    for entry in items {
        if !show_hidden && is_hidden_entry(&entry.name) {
            continue;
        }
        if entry.name == "CLAUDE.md"
            || entry.name == ORDER_SIDECAR
            || entry.name == "canvas.json"
        {
            continue;
        }

        let vpath = virtual_path_relative(root, &entry.path);

        if entry.is_dir {
            // Sibling Pattern: paired `<name>/` merges into `<name>.md`.
            if md_base_names.contains(&entry.name) {
                continue;
            }

            let index_md = entry.path.join("index.md");
            let index_html = entry.path.join("index.html");
            let has_index_md = index_md.is_file();
            let has_index_html = index_html.is_file();
            let has_cabinet = entry.path.join(CABINET_MANIFEST_FILE).is_file();
            let has_repo = entry.path.join(".repo.yaml").is_file();
            let is_linked = if entry.is_symlink { Some(true) } else { None };

            if has_index_html && !has_index_md {
                let is_app = entry.path.join(".app").exists();
                nodes.push(TreeNode {
                    name: entry.name.clone(),
                    path: vpath,
                    node_type: if is_app { "app" } else { "website" }.to_string(),
                    has_repo: if has_repo { Some(true) } else { None },
                    is_linked,
                    frontmatter: Some(TreeFrontmatter {
                        title: Some(entry.name.clone()),
                        order: sidecar_orders.get(&entry.name).copied(),
                        ..Default::default()
                    }),
                    children: None,
                });
                continue;
            }

            let fm = if has_index_md {
                read_frontmatter_for_tree(&index_md)
            } else if entry.is_symlink {
                read_linked_meta(&entry.path)
            } else {
                TreeFrontmatter::default()
            };

            let children =
                build_tree_recursive(root, &entry.path, &next_ancestors, show_hidden)?;

            nodes.push(TreeNode {
                name: entry.name.clone(),
                path: vpath,
                node_type: if has_cabinet { "cabinet" } else { "directory" }.to_string(),
                has_repo: if has_repo { Some(true) } else { None },
                is_linked,
                frontmatter: Some(TreeFrontmatter {
                    title: fm.title.or_else(|| Some(entry.name.clone())),
                    icon: fm.icon,
                    order: fm.order.or_else(|| sidecar_orders.get(&entry.name).copied()),
                    google: fm.google,
                    public: Some(false),
                    has_sibling_page: Some(false),
                }),
                children: Some(children),
            });
            continue;
        }

        // File entries
        let lower = entry.name.to_lowercase();
        let is_public = get_public_status(dir, &entry.name);

        if lower.ends_with(".pdf") {
            nodes.push(make_leaf_node(
                &entry.name,
                vpath,
                "pdf",
                strip_suffix_ci(&entry.name, ".pdf"),
                sidecar_orders.get(&entry.name).copied(),
                is_public,
            ));
            continue;
        }
        if lower.ends_with(".csv") {
            nodes.push(make_leaf_node(
                &entry.name,
                vpath,
                "csv",
                strip_suffix_ci(&entry.name, ".csv"),
                sidecar_orders.get(&entry.name).copied(),
                is_public,
            ));
            continue;
        }
        if lower.ends_with(".drawio.svg") || lower.ends_with(".drawio") || lower.ends_with(".dio") {
            let title = if lower.ends_with(".drawio.svg") {
                strip_suffix_ci(&entry.name, ".drawio.svg")
            } else if lower.ends_with(".drawio") {
                strip_suffix_ci(&entry.name, ".drawio")
            } else {
                strip_suffix_ci(&entry.name, ".dio")
            };
            nodes.push(make_leaf_node(
                &entry.name,
                vpath,
                "drawio",
                title,
                sidecar_orders.get(&entry.name).copied(),
                is_public,
            ));
            continue;
        }
        if lower.ends_with(".excalidraw.svg") || lower.ends_with(".excalidraw") {
            let title = if lower.ends_with(".excalidraw.svg") {
                strip_suffix_ci(&entry.name, ".excalidraw.svg")
            } else {
                strip_suffix_ci(&entry.name, ".excalidraw")
            };
            nodes.push(make_leaf_node(
                &entry.name,
                vpath,
                "excalidraw",
                title,
                sidecar_orders.get(&entry.name).copied(),
                is_public,
            ));
            continue;
        }

        if is_markdown_file(&entry.name) && !is_index_markdown(&entry.name) {
            let base_name = strip_md_ext(&entry.name);
            let has_sibling_dir = dir_names.contains(base_name);
            let fm = read_frontmatter_for_tree(&entry.path);
            let (children, node_type) = if has_sibling_dir {
                let kids = build_tree_recursive(
                    root,
                    &dir.join(base_name),
                    &next_ancestors,
                    show_hidden,
                )?;
                let kind = if kids.is_empty() { "file" } else { "directory" };
                (Some(kids), kind.to_string())
            } else {
                (None, "file".to_string())
            };

            let md_vpath = strip_md_ext(&vpath).to_string();
            nodes.push(TreeNode {
                name: entry.name.clone(),
                path: md_vpath,
                node_type,
                has_repo: None,
                is_linked: None,
                frontmatter: Some(TreeFrontmatter {
                    title: fm.title.or_else(|| Some(base_name.to_string())),
                    icon: fm.icon,
                    order: fm.order,
                    google: fm.google,
                    public: Some(fm.public.unwrap_or(false)),
                    has_sibling_page: Some(has_sibling_dir),
                }),
                children,
            });
            continue;
        }

        if let Some(ext) = entry.path.extension().and_then(|e| e.to_str()) {
            let dot_ext = format!(".{}", ext.to_lowercase());
            if let Some(file_type) = classify_file(&dot_ext) {
                let title = strip_suffix_ci(&entry.name, &dot_ext);
                nodes.push(make_leaf_node(
                    &entry.name,
                    vpath,
                    file_type,
                    title,
                    sidecar_orders.get(&entry.name).copied(),
                    is_public,
                ));
            }
        }
    }

    nodes.sort_by(|a, b| {
        let oa = a
            .frontmatter
            .as_ref()
            .and_then(|f| f.order)
            .unwrap_or(f64::INFINITY);
        let ob = b
            .frontmatter
            .as_ref()
            .and_then(|f| f.order)
            .unwrap_or(f64::INFINITY);
        oa.total_cmp(&ob).then_with(|| {
            let na = a
                .frontmatter
                .as_ref()
                .and_then(|f| f.title.as_deref())
                .unwrap_or(&a.name)
                .to_lowercase();
            let nb = b
                .frontmatter
                .as_ref()
                .and_then(|f| f.title.as_deref())
                .unwrap_or(&b.name)
                .to_lowercase();
            na.cmp(&nb)
        })
    });

    Ok(nodes)
}

fn make_leaf_node(
    name: &str,
    path: String,
    node_type: &str,
    title: String,
    order: Option<f64>,
    is_public: bool,
) -> TreeNode {
    TreeNode {
        name: name.to_string(),
        path,
        node_type: node_type.to_string(),
        has_repo: None,
        is_linked: None,
        frontmatter: Some(TreeFrontmatter {
            title: Some(title),
            order,
            public: Some(is_public),
            ..Default::default()
        }),
        children: None,
    }
}

fn classify_file(ext: &str) -> Option<&'static str> {
    match ext {
        ".ipynb" => Some("notebook"),
        ".txt" | ".text" | ".log" | ".rst" | ".js" | ".cjs" | ".mjs" | ".ts" | ".tsx" | ".jsx"
        | ".css" | ".scss" | ".html" | ".swift" | ".kt" | ".kts" | ".java" | ".go" | ".rs"
        | ".c" | ".cpp" | ".h" | ".py" | ".rb" | ".php" | ".sh" | ".bash" | ".zsh" | ".ps1"
        | ".json" | ".jsonc" | ".yaml" | ".yml" | ".toml" | ".ini" | ".env" | ".xml" | ".sql"
        | ".graphql" | ".gql" | ".prisma" => Some("code"),
        ".png" | ".jpg" | ".jpeg" | ".gif" | ".webp" | ".svg" | ".avif" | ".ico" => Some("image"),
        ".mp4" | ".webm" | ".mov" | ".m4v" | ".mkv" | ".avi" | ".ogv" => Some("video"),
        ".mp3" | ".wav" | ".ogg" | ".m4a" | ".aac" => Some("audio"),
        ".mermaid" | ".mmd" => Some("mermaid"),
        ".drawio" | ".dio" => Some("drawio"),
        ".excalidraw" => Some("excalidraw"),
        ".tex" | ".latex" => Some("latex"),
        ".typ" => Some("typst"),
        ".glb" | ".gltf" => Some("model3d"),
        ".docx" => Some("docx"),
        ".xlsx" | ".xlsm" => Some("xlsx"),
        ".pptx" => Some("pptx"),
        ".epub" => Some("epub"),
        ".doc" | ".ppt" | ".xls" | ".pages" | ".numbers" | ".key" | ".odt" | ".ods" | ".odp"
        | ".zip" | ".tar" | ".tgz" | ".gz" | ".rar" | ".7z" | ".dmg" | ".pkg" | ".apk" | ".ipa"
        | ".msi" | ".deb" | ".rpm" | ".fig" | ".sketch" | ".psd" | ".ai" | ".xd"
        | ".mobi" | ".rtf" => Some("unknown"),
        _ => None,
    }
}

fn is_index_markdown(name: &str) -> bool {
    name == "index.md" || name == "index.mdx"
}

fn strip_md_ext(name: &str) -> &str {
    name.strip_suffix(".mdx")
        .or_else(|| name.strip_suffix(".md"))
        .unwrap_or(name)
}

fn strip_suffix_ci(s: &str, suffix: &str) -> String {
    if s.len() >= suffix.len() && s[s.len() - suffix.len()..].eq_ignore_ascii_case(suffix) {
        s[..s.len() - suffix.len()].to_string()
    } else {
        s.to_string()
    }
}

fn virtual_path_relative(root: &Path, full: &Path) -> String {
    let rel = full.strip_prefix(root).unwrap_or(full);
    rel.to_string_lossy()
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_string()
}

fn parse_google_frontmatter(raw: &str) -> Option<TreeGoogleFrontmatter> {
    let normalized = raw.replace("\r\n", "\n");
    let rest = normalized.strip_prefix("---\n")?;
    let end_idx = rest.find("\n---\n").or_else(|| rest.find("\n---"))?;
    let yaml_block = &rest[..end_idx];
    let val: serde_yaml_ng::Value = serde_yaml_ng::from_str(yaml_block).ok()?;
    let google = val.as_mapping()?.get(serde_yaml_ng::Value::String("google".into()))?.as_mapping()?;
    let get_str = |k: &str| -> Option<String> {
        google
            .get(serde_yaml_ng::Value::String(k.into()))
            .and_then(|v| v.as_str())
            .map(String::from)
    };
    let url = get_str("url").unwrap_or_default();
    let kind = get_str("kind");
    let embed_url = get_str("embedUrl");
    if kind.is_none() && url.is_empty() && embed_url.is_none() {
        return None;
    }
    Some(TreeGoogleFrontmatter {
        kind,
        url,
        embed_url,
    })
}

fn read_frontmatter_for_tree(path: &Path) -> TreeFrontmatter {
    let Ok(raw) = fs::read_to_string(path) else {
        return TreeFrontmatter::default();
    };
    let (fm, _) = split_frontmatter(&raw);
    let google = parse_google_frontmatter(&raw);
    TreeFrontmatter {
        title: fm.title,
        icon: fm.icon,
        order: fm.order,
        google,
        public: fm.public,
        has_sibling_page: None,
    }
}

fn get_public_status(dir: &Path, entry_name: &str) -> bool {
    let lower = entry_name.to_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".mdx") {
        read_frontmatter_for_tree(&dir.join(entry_name)).public == Some(true)
    } else {
        let sibling = dir.join(format!(".{entry_name}.md"));
        sibling.is_file() && read_frontmatter_for_tree(&sibling).public == Some(true)
    }
}

fn read_order_sidecar(path: &Path) -> HashMap<String, f64> {
    let map = read_yaml_map(path);
    let mut out = HashMap::new();
    for (k, v) in map {
        if let Some(n) = v.as_f64() {
            out.insert(k, n);
        }
    }
    out
}

fn read_linked_meta(dir: &Path) -> TreeFrontmatter {
    for name in CABINET_LINK_META_CANDIDATES {
        let map = read_yaml_map(&dir.join(name));
        if !map.is_empty() {
            return TreeFrontmatter {
                title: map.get("title").and_then(|v| v.as_str()).map(String::from),
                icon: map.get("icon").and_then(|v| v.as_str()).map(String::from),
                order: map.get("order").and_then(|v| v.as_f64()),
                ..Default::default()
            };
        }
    }
    TreeFrontmatter::default()
}

fn read_yaml_map(path: &Path) -> HashMap<String, serde_yaml_ng::Value> {
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let Ok(val) = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(&raw) else {
        return HashMap::new();
    };
    let Some(mapping) = val.as_mapping() else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for (k, v) in mapping {
        if let Some(key) = k.as_str() {
            out.insert(key.to_string(), v.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn builds_tree_with_sibling_pattern_order_and_file_types() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();

        fs::create_dir_all(root.join("work/guide")).unwrap();
        fs::write(root.join("work/.cabinet"), "name: Work\n").unwrap();
        fs::write(
            root.join("work/guide.md"),
            "---\ntitle: User Guide\norder: 1\n---\nTop guide\n",
        )
        .unwrap();
        fs::write(
            root.join("work/guide/chapter1.md"),
            "---\ntitle: Chapter 1\n---\nHello\n",
        )
        .unwrap();
        fs::write(root.join("work/report.pdf"), b"%PDF-1.4").unwrap();
        fs::write(root.join("work/diagram.drawio.svg"), "<svg/>").unwrap();
        fs::write(root.join("work/.cabinet-order.yaml"), "report.pdf: 2\n").unwrap();

        let tree = build_tree(root, false).unwrap();
        assert_eq!(tree.len(), 1);
        assert_eq!(tree[0].node_type, "cabinet");
        assert_eq!(tree[0].path, "work");

        let children = tree[0].children.as_ref().unwrap();
        assert_eq!(children.len(), 3);
        // Order: guide.md (order 1), report.pdf (sidecar order 2), diagram.drawio.svg (un-ordered)
        assert_eq!(children[0].path, "work/guide");
        assert_eq!(children[0].node_type, "directory");
        assert_eq!(children[0].frontmatter.as_ref().unwrap().has_sibling_page, Some(true));
        assert_eq!(children[0].children.as_ref().unwrap().len(), 1);
        assert_eq!(children[1].node_type, "pdf");
        assert_eq!(children[2].node_type, "drawio");
    }
}
