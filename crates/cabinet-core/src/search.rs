use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Instant, UNIX_EPOCH};

use chrono::DateTime;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::CoreResult;
use crate::markdown::{parse_markdown, split_frontmatter};
use crate::path_policy::{in_room, is_hidden_entry, room_of, to_virtual_page_path, virtual_path_for_index};

const MAX_MATCHES_PER_PAGE: usize = 8;
const MAX_AGENTS: usize = 20;
const MAX_TASKS: usize = 20;
const SNIPPET_RADIUS: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum SearchScope {
    All,
    Pages,
    Agents,
    Tasks,
}

impl SearchScope {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.unwrap_or("all") {
            "pages" => Self::Pages,
            "agents" => Self::Agents,
            "tasks" => Self::Tasks,
            _ => Self::All,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub line: usize,
    pub column: usize,
    pub length: usize,
    pub context: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PageHit {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<String>,
    pub match_count: usize,
    pub matches: Vec<SearchMatch>,
    pub matched_fields: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentHit {
    pub kind: String,
    pub id: String,
    pub slug: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub department: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    pub matches: Vec<SearchMatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskHit {
    pub kind: String,
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub matches: Vec<SearchMatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub query: String,
    pub scope: SearchScope,
    pub pages: Vec<PageHit>,
    pub agents: Vec<AgentHit>,
    pub tasks: Vec<TaskHit>,
    pub took_ms: u64,
    pub index_ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReindexStats {
    pub indexed_pages: usize,
    pub updated_pages: usize,
    pub removed_pages: usize,
    pub took_ms: u64,
}

#[derive(Debug, Clone)]
struct StoredPage {
    id: String,
    path: String,
    title: String,
    headings: String,
    tags_json: String,
    tags_text: String,
    body: String,
    icon: Option<String>,
    modified: Option<String>,
}

#[derive(Debug, Clone)]
struct AgentDoc {
    slug: String,
    title: String,
    role: Option<String>,
    department: Option<String>,
    provider: Option<String>,
    tags: Option<Vec<String>>,
    cabinet: Option<String>,
    search_text: String,
}

#[derive(Debug, Clone)]
struct TaskDoc {
    id: String,
    title: String,
    agent: Option<String>,
    status: Option<String>,
    trigger: Option<String>,
    created_at: Option<String>,
    cabinet: Option<String>,
    search_text: String,
}

#[derive(Clone)]
pub struct SearchEngine {
    data_dir: PathBuf,
    conn: Arc<Mutex<Connection>>,
    ready: Arc<std::sync::atomic::AtomicBool>,
}

impl SearchEngine {
    pub fn open(data_dir: PathBuf, db_path: &Path) -> CoreResult<Self> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let data_dir = fs::canonicalize(&data_dir).unwrap_or(data_dir);
        let conn = Connection::open(db_path)?;
        init_schema(&conn)?;
        Ok(Self {
            data_dir,
            conn: Arc::new(Mutex::new(conn)),
            ready: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        })
    }

    pub fn open_in_memory(data_dir: PathBuf) -> CoreResult<Self> {
        let data_dir = fs::canonicalize(&data_dir).unwrap_or(data_dir);
        let conn = Connection::open_in_memory()?;
        init_schema(&conn)?;
        Ok(Self {
            data_dir,
            conn: Arc::new(Mutex::new(conn)),
            ready: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn is_ready(&self) -> bool {
        self.ready.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn indexed_page_count(&self) -> CoreResult<usize> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))?;
        Ok(count.max(0) as usize)
    }

    /// Incrementally rebuild the SQLite FTS5 index from disk, skipping files whose
    /// `(mtime_ms, size)` fingerprint has not changed.
    pub fn rebuild_index(&self) -> CoreResult<ReindexStats> {
        let t0 = Instant::now();
        let discovered = walk_data_dir(&self.data_dir);
        let mut seen_ids: HashSet<String> = HashSet::with_capacity(discovered.len());

        let existing: HashMap<String, (i64, i64)> = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT id, mtime_ms, file_size FROM pages")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, (row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)))
            })?;
            let mut map = HashMap::new();
            for row in rows {
                if let Ok((id, fp)) = row {
                    map.insert(id, fp);
                }
            }
            map
        };

        let mut updated_pages = 0usize;
        for (fs_path, vpath) in &discovered {
            seen_ids.insert(vpath.clone());
            let Ok(meta) = fs::metadata(fs_path) else {
                continue;
            };
            let mtime_ms = meta_mtime_ms(&meta);
            let file_size = meta.len() as i64;
            if existing.get(vpath) == Some(&(mtime_ms, file_size)) {
                continue;
            }
            if self.upsert_file_internal(fs_path, vpath, mtime_ms, file_size)? {
                updated_pages += 1;
            }
        }

        let mut removed_pages = 0usize;
        {
            let mut conn = self.conn.lock().unwrap();
            let tx = conn.transaction()?;
            for id in existing.keys() {
                if !seen_ids.contains(id) {
                    tx.execute("DELETE FROM pages_fts WHERE id = ?1", params![id])?;
                    tx.execute("DELETE FROM pages WHERE id = ?1", params![id])?;
                    removed_pages += 1;
                }
            }
            tx.commit()?;
        }

        self.ready.store(true, std::sync::atomic::Ordering::Relaxed);
        let indexed_pages = self.indexed_page_count()?;
        Ok(ReindexStats {
            indexed_pages,
            updated_pages,
            removed_pages,
            took_ms: t0.elapsed().as_millis() as u64,
        })
    }

    /// Incrementally index or remove a single filesystem path (called by the native watcher
    /// and after atomic writes).
    pub fn sync_fs_path(&self, fs_path: &Path) -> CoreResult<bool> {
        let Some(vpath) = virtual_path_for_index(&self.data_dir, fs_path) else {
            return Ok(false);
        };
        if !fs_path.is_file() {
            self.remove_page(&vpath)?;
            return Ok(true);
        }
        let meta = fs::metadata(fs_path)?;
        let mtime_ms = meta_mtime_ms(&meta);
        let file_size = meta.len() as i64;
        self.upsert_file_internal(fs_path, &vpath, mtime_ms, file_size)
    }

    pub fn remove_page(&self, virtual_path: &str) -> CoreResult<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM pages_fts WHERE id = ?1", params![virtual_path])?;
        tx.execute("DELETE FROM pages WHERE id = ?1", params![virtual_path])?;
        tx.commit()?;
        Ok(())
    }

    fn upsert_file_internal(
        &self,
        fs_path: &Path,
        vpath: &str,
        mtime_ms: i64,
        file_size: i64,
    ) -> CoreResult<bool> {
        let Ok(raw) = fs::read_to_string(fs_path) else {
            return Ok(false);
        };
        let parsed = parse_markdown(&raw);
        let fallback_title = vpath.rsplit('/').next().unwrap_or(vpath).to_string();
        let title = parsed
            .frontmatter
            .title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or(fallback_title);
        let headings = parsed.headings.join(" \n ");
        let tags_text = parsed.frontmatter.tags.join(" ");
        let tags_json = serde_json::to_string(&parsed.frontmatter.tags).unwrap_or_else(|_| "[]".into());
        let icon = parsed.frontmatter.icon;
        let modified = parsed.frontmatter.modified;
        let body = parsed.plaintext;

        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO pages (id, path, title, headings, tags_json, tags_text, body, icon, modified, mtime_ms, file_size)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                vpath,
                vpath,
                title,
                headings,
                tags_json,
                tags_text,
                body,
                icon,
                modified,
                mtime_ms,
                file_size
            ],
        )?;
        tx.execute("DELETE FROM pages_fts WHERE id = ?1", params![vpath])?;
        tx.execute(
            "INSERT INTO pages_fts (id, title, headings, tags, body)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![vpath, title, headings, tags_text, body],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn search(
        &self,
        query: &str,
        scope: SearchScope,
        limit: usize,
        cabinet: Option<&str>,
        include_other_rooms: bool,
    ) -> CoreResult<SearchResponse> {
        let t0 = Instant::now();
        let trimmed = query.trim();
        let limit = limit.clamp(1, 200);
        let tokens = tokenize(trimmed);
        let full_lower = trimmed.to_lowercase();

        let mut resp = SearchResponse {
            query: trimmed.to_string(),
            scope,
            pages: Vec::new(),
            agents: Vec::new(),
            tasks: Vec::new(),
            took_ms: 0,
            index_ready: self.is_ready(),
        };

        if trimmed.is_empty() {
            resp.took_ms = t0.elapsed().as_millis() as u64;
            return Ok(resp);
        }

        if matches!(scope, SearchScope::All | SearchScope::Pages) {
            resp.pages =
                self.search_pages(&tokens, &full_lower, limit, cabinet, include_other_rooms)?;
        }

        if matches!(scope, SearchScope::All | SearchScope::Agents) {
            resp.agents =
                search_agents(&self.data_dir, &tokens, &full_lower, cabinet, include_other_rooms);
        }

        if matches!(scope, SearchScope::All | SearchScope::Tasks) {
            resp.tasks =
                search_tasks(&self.data_dir, &tokens, &full_lower, cabinet, include_other_rooms);
        }

        resp.took_ms = t0.elapsed().as_millis() as u64;
        Ok(resp)
    }

    fn search_pages(
        &self,
        tokens: &[String],
        full_lower: &str,
        limit: usize,
        cabinet: Option<&str>,
        include_other_rooms: bool,
    ) -> CoreResult<Vec<PageHit>> {
        // Fail closed before querying SQLite when no room is set and cross-room isn't opted in.
        if !include_other_rooms {
            match cabinet {
                Some(c) if !c.is_empty() && c != "." => {}
                _ => return Ok(Vec::new()),
            }
        }

        let candidates = self.query_fts_candidates(tokens, full_lower, (limit * 4).max(80), if include_other_rooms { None } else { cabinet })?;
        let mut scored: Vec<(f64, PageHit)> = Vec::new();

        for page in candidates {
            if !in_room(Some(&page.path), cabinet, include_other_rooms) {
                continue;
            }
            let matched_fields = compute_matched_fields(&page, tokens);
            let lines: Vec<&str> = page.body.split('\n').collect();
            let matches = find_line_matches(&lines, tokens, full_lower);

            let has_non_body = matched_fields
                .iter()
                .any(|f| f == "title" || f == "tags" || f == "headings");
            if matches.is_empty() && !has_non_body {
                continue;
            }

            let score = score_page(&page, &matched_fields, tokens);
            let tags: Vec<String> = serde_json::from_str(&page.tags_json).unwrap_or_default();
            scored.push((
                score,
                PageHit {
                    kind: "page".to_string(),
                    id: page.id,
                    title: page.title,
                    path: page.path,
                    icon: page.icon,
                    tags,
                    modified: page.modified,
                    match_count: matches.len(),
                    matches,
                    matched_fields,
                },
            ));
        }

        scored.sort_by(|a, b| b.0.total_cmp(&a.0));
        Ok(scored.into_iter().take(limit).map(|(_, hit)| hit).collect())
    }

    fn query_fts_candidates(
        &self,
        tokens: &[String],
        full_lower: &str,
        fetch_limit: usize,
        cabinet: Option<&str>,
    ) -> CoreResult<Vec<StoredPage>> {
        let conn = self.conn.lock().unwrap();
        let mut results = Vec::new();

        if let Some(fts_query) = build_fts_query(tokens) {
            let mut stmt = conn.prepare(
                "SELECT p.id, p.path, p.title, p.headings, p.tags_json, p.tags_text, p.body, p.icon, p.modified
                 FROM pages_fts f
                 JOIN pages p ON p.id = f.id
                 WHERE pages_fts MATCH ?1
                   AND (?3 IS NULL OR p.path = ?3 COLLATE BINARY
                        OR substr(p.path, 1, length(?3) + 1) = (?3 || '/') COLLATE BINARY)
                 ORDER BY bm25(pages_fts, 0.0, 10.0, 5.0, 3.0, 1.0)
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![fts_query, fetch_limit as i64, cabinet], map_stored_page)?;
            for row in rows {
                if let Ok(page) = row {
                    results.push(page);
                }
            }
        }

        // Fallback LIKE scan for punctuation/CJK/substring queries where FTS5 unicode61 might miss.
        if results.is_empty() && !full_lower.is_empty() {
            let like = format!("%{}%", escape_like(full_lower));
            let mut stmt = conn.prepare(
                "SELECT id, path, title, headings, tags_json, tags_text, body, icon, modified
                 FROM pages
                 WHERE (lower(title) LIKE ?1 ESCAPE '\\'
                    OR lower(headings) LIKE ?1 ESCAPE '\\'
                    OR lower(tags_text) LIKE ?1 ESCAPE '\\'
                    OR lower(body) LIKE ?1 ESCAPE '\\')
                   AND (?3 IS NULL OR path = ?3 COLLATE BINARY
                        OR substr(path, 1, length(?3) + 1) = (?3 || '/') COLLATE BINARY)
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![like, fetch_limit as i64, cabinet], map_stored_page)?;
            for row in rows {
                if let Ok(page) = row {
                    results.push(page);
                }
            }
        }

        Ok(results)
    }

    pub fn get_page_exists(&self, virtual_path: &str) -> CoreResult<bool> {
        let conn = self.conn.lock().unwrap();
        let found: Option<String> = conn
            .query_row(
                "SELECT id FROM pages WHERE id = ?1",
                params![virtual_path],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }
}

fn init_schema(conn: &Connection) -> CoreResult<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         CREATE TABLE IF NOT EXISTS pages (
             id TEXT PRIMARY KEY,
             path TEXT NOT NULL,
             title TEXT NOT NULL,
             headings TEXT NOT NULL,
             tags_json TEXT NOT NULL,
             tags_text TEXT NOT NULL,
             body TEXT NOT NULL,
             icon TEXT,
             modified TEXT,
             mtime_ms INTEGER NOT NULL,
             file_size INTEGER NOT NULL
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
             id UNINDEXED,
             title,
             headings,
             tags,
             body,
             tokenize = 'unicode61 remove_diacritics 2'
         );",
    )?;
    Ok(())
}

fn map_stored_page(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredPage> {
    Ok(StoredPage {
        id: row.get(0)?,
        path: row.get(1)?,
        title: row.get(2)?,
        headings: row.get(3)?,
        tags_json: row.get(4)?,
        tags_text: row.get(5)?,
        body: row.get(6)?,
        icon: row.get(7)?,
        modified: row.get(8)?,
    })
}

fn meta_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn tokenize(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split_whitespace()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn build_fts_query(tokens: &[String]) -> Option<String> {
    let mut clauses = Vec::new();
    for t in tokens {
        let cleaned: String = t
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if cleaned.is_empty() {
            continue;
        }
        // Prefix search matches FlexSearch `tokenize: "forward"` behavior.
        clauses.push(format!("\"{}\"*", cleaned.replace('"', "")));
    }
    if clauses.is_empty() {
        None
    } else {
        Some(clauses.join(" AND "))
    }
}

fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn compute_matched_fields(page: &StoredPage, tokens: &[String]) -> Vec<String> {
    let title_l = page.title.to_lowercase();
    let headings_l = page.headings.to_lowercase();
    let tags_l = page.tags_text.to_lowercase();
    let body_l = page.body.to_lowercase();
    let path_l = page.path.to_lowercase();

    let mut fields = Vec::new();
    if tokens.iter().any(|t| title_l.contains(t)) {
        fields.push("title".to_string());
    }
    if tokens.iter().any(|t| headings_l.contains(t)) {
        fields.push("headings".to_string());
    }
    if tokens.iter().any(|t| tags_l.contains(t)) {
        fields.push("tags".to_string());
    }
    if tokens.iter().any(|t| body_l.contains(t)) {
        fields.push("body".to_string());
    }
    if tokens.iter().any(|t| path_l.contains(t)) {
        fields.push("path".to_string());
    }
    fields
}

fn find_line_matches(lines: &[&str], tokens: &[String], full_lower: &str) -> Vec<SearchMatch> {
    let mut matches = Vec::new();
    let mut primary: Vec<&str> = Vec::new();
    if !full_lower.is_empty() {
        primary.push(full_lower);
    }
    for t in tokens {
        if t != full_lower && !primary.contains(&t.as_str()) {
            primary.push(t.as_str());
        }
    }

    for (idx, line_text) in lines.iter().enumerate() {
        if matches.len() >= MAX_MATCHES_PER_PAGE {
            break;
        }
        if line_text.is_empty() {
            continue;
        }
        let line_lower = line_text.to_lowercase();
        for needle in &primary {
            if let Some(byte_col) = line_lower.find(needle) {
                let char_col = line_lower[..byte_col].chars().count();
                let needle_chars = needle.chars().count();
                let chars: Vec<char> = line_text.chars().collect();
                let start = char_col.saturating_sub(SNIPPET_RADIUS);
                let end = (char_col + needle_chars + SNIPPET_RADIUS).min(chars.len());
                let mut context: String = chars[start..end].iter().collect();
                if start > 0 {
                    context = format!("…{context}");
                }
                if end < chars.len() {
                    context.push('…');
                }
                matches.push(SearchMatch {
                    line: idx + 1,
                    column: char_col,
                    length: needle_chars,
                    context,
                });
                break;
            }
        }
    }
    matches
}

fn score_page(page: &StoredPage, fields: &[String], tokens: &[String]) -> f64 {
    let mut score = 0.0;
    for f in fields {
        score += match f.as_str() {
            "title" => 100.0,
            "headings" => 50.0,
            "tags" => 30.0,
            "body" => 10.0,
            "path" => 5.0,
            _ => 0.0,
        };
    }

    let title_lower = page.title.to_lowercase();
    let path_lower = page.path.to_lowercase();
    for t in tokens {
        if title_lower == *t {
            score += 200.0;
        } else if title_lower.starts_with(t) {
            score += 120.0;
        } else if title_lower.contains(t) {
            score += 60.0;
        }
        if path_lower.contains(t) {
            score += 5.0;
        }
    }

    if let Some(ref modified) = page.modified {
        if let Ok(dt) = DateTime::parse_from_rfc3339(modified) {
            let now = chrono::Utc::now();
            let age_secs = (now - dt.with_timezone(&chrono::Utc)).num_seconds();
            if age_secs >= 0 {
                let days = age_secs as f64 / 86_400.0;
                score += (20.0 - (1.0 + days).log2() * 4.0).max(0.0);
            }
        }
    }

    score
}

pub fn walk_data_dir(data_dir: &Path) -> Vec<(PathBuf, String)> {
    let mut out = Vec::new();
    let mut visited = HashSet::new();
    walk_dir_recursive(data_dir, data_dir, &mut visited, &mut out);
    out
}

fn walk_dir_recursive(
    root: &Path,
    dir: &Path,
    visited: &mut HashSet<PathBuf>,
    out: &mut Vec<(PathBuf, String)>,
) {
    let Ok(real) = fs::canonicalize(dir) else {
        return;
    };
    if !visited.insert(real) {
        return;
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };

    let index_md = dir.join("index.md");
    let index_html = dir.join("index.html");
    let has_index_md = index_md.is_file();
    let has_index_html = index_html.is_file();

    if dir != root && has_index_html && !has_index_md {
        return;
    }
    if has_index_md {
        if let Some(vpath) = to_virtual_page_path(root, &index_md) {
            out.push((index_md, vpath));
        }
    }

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_hidden_entry(&name) || name == "CLAUDE.md" {
            continue;
        }
        let child = entry.path();
        let Ok(meta) = fs::metadata(&child) else {
            continue;
        };
        if meta.is_dir() {
            walk_dir_recursive(root, &child, visited, out);
        } else if name.ends_with(".md") && name != "index.md" {
            if let Some(vpath) = to_virtual_page_path(root, &child) {
                out.push((child, vpath));
            }
        }
    }
}

fn load_agent_docs(data_dir: &Path) -> Vec<AgentDoc> {
    let mut persona_files = Vec::new();
    find_agent_persona_files(data_dir, &mut persona_files);

    let mut docs = Vec::new();
    for fs_path in persona_files {
        let Ok(raw) = fs::read_to_string(&fs_path) else {
            continue;
        };
        let (fm, content) = split_frontmatter(&raw);
        let fallback_slug = fs_path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .unwrap_or("agent")
            .to_string();
        let slug = fm.slug.filter(|s| !s.is_empty()).unwrap_or(fallback_slug);
        let title = fm
            .display_name
            .filter(|s| !s.is_empty())
            .or(fm.title.filter(|s| !s.is_empty()))
            .unwrap_or_else(|| slug.clone());
        let tags = if fm.tags.is_empty() { None } else { Some(fm.tags) };
        let body_snippet: String = content.chars().take(400).collect();

        let mut parts = vec![title.clone(), slug.clone()];
        if let Some(ref r) = fm.role {
            parts.push(r.clone());
        }
        if let Some(ref d) = fm.department {
            parts.push(d.clone());
        }
        if let Some(ref p) = fm.provider {
            parts.push(p.clone());
        }
        if let Some(ref t) = tags {
            parts.extend(t.iter().cloned());
        }
        if !body_snippet.is_empty() {
            parts.push(body_snippet);
        }

        docs.push(AgentDoc {
            slug,
            title,
            role: fm.role,
            department: fm.department,
            provider: fm.provider,
            tags,
            cabinet: room_of(data_dir, &fs_path),
            search_text: parts.join(" "),
        });
    }
    docs
}

fn find_agent_persona_files(dir: &Path, out: &mut Vec<PathBuf>) {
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
            find_agent_persona_files(&path, out);
        }
    }
}

fn search_agents(
    data_dir: &Path,
    tokens: &[String],
    full_lower: &str,
    cabinet: Option<&str>,
    include_other_rooms: bool,
) -> Vec<AgentHit> {
    let agents = load_agent_docs(data_dir);
    let mut hits: Vec<(i32, AgentHit)> = Vec::new();
    for a in agents {
        if !in_room(a.cabinet.as_deref(), cabinet, include_other_rooms) {
            continue;
        }
        let text = a.search_text.to_lowercase();
        let title_lower = a.title.to_lowercase();
        let mut score = 0;
        for t in tokens {
            if title_lower == *t {
                score += 200;
            } else if title_lower.starts_with(t) {
                score += 100;
            } else if text.contains(t) {
                score += 20;
            }
        }
        if !full_lower.is_empty() && text.contains(full_lower) {
            score += 10;
        }
        if score == 0 {
            continue;
        }
        let needle = if !full_lower.is_empty() {
            full_lower
        } else {
            tokens.first().map(|s| s.as_str()).unwrap_or("")
        };
        let (col, context) = snippet_around(&a.search_text, &text, needle, 120);
        hits.push((
            score,
            AgentHit {
                kind: "agent".to_string(),
                id: a.slug.clone(),
                slug: a.slug,
                title: a.title,
                role: a.role,
                department: a.department,
                provider: a.provider,
                tags: a.tags,
                matches: vec![SearchMatch {
                    line: 1,
                    column: col,
                    length: needle.chars().count(),
                    context,
                }],
            },
        ));
    }
    hits.sort_by(|a, b| b.0.cmp(&a.0));
    hits.into_iter().take(MAX_AGENTS).map(|(_, h)| h).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTask {
    id: String,
    title: Option<String>,
    description: Option<String>,
    from_agent: Option<String>,
    to_agent: Option<String>,
    status: Option<String>,
    trigger: Option<String>,
    created_at: Option<String>,
    prompt: Option<String>,
}

fn load_task_docs(data_dir: &Path) -> Vec<TaskDoc> {
    let mut task_files = Vec::new();
    find_task_files(data_dir, &mut task_files);

    let mut docs = Vec::new();
    for fs_path in task_files {
        let Ok(raw) = fs::read_to_string(&fs_path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<RawTask>(&raw) else {
            continue;
        };
        let title = parsed
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(|| {
                parsed
                    .description
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(80).collect())
            })
            .or_else(|| {
                parsed
                    .prompt
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(80).collect())
            })
            .unwrap_or_else(|| parsed.id.clone());

        let mut parts = vec![title.clone()];
        for opt in [
            &parsed.description,
            &parsed.prompt,
            &parsed.from_agent,
            &parsed.to_agent,
            &parsed.status,
            &parsed.trigger,
        ] {
            if let Some(val) = opt.as_deref().filter(|s| !s.is_empty()) {
                parts.push(val.to_string());
            }
        }

        docs.push(TaskDoc {
            id: parsed.id,
            title,
            agent: parsed.to_agent.or(parsed.from_agent),
            status: parsed.status,
            trigger: parsed.trigger,
            created_at: parsed.created_at,
            cabinet: room_of(data_dir, &fs_path),
            search_text: parts.join(" "),
        });
    }
    docs
}

fn find_task_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".tasks" && name != ".agents" {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if name == ".tasks" {
            if let Ok(subs) = fs::read_dir(&path) {
                for sub in subs.flatten() {
                    let sub_path = sub.path();
                    if sub_path.is_file()
                        && sub_path.extension().and_then(|e| e.to_str()) == Some("json")
                    {
                        out.push(sub_path);
                    }
                }
            }
        } else if !is_hidden_entry(&name) {
            find_task_files(&path, out);
        }
    }
}

fn search_tasks(
    data_dir: &Path,
    tokens: &[String],
    full_lower: &str,
    cabinet: Option<&str>,
    include_other_rooms: bool,
) -> Vec<TaskHit> {
    let tasks = load_task_docs(data_dir);
    let mut hits: Vec<(i32, TaskHit)> = Vec::new();
    for task in tasks {
        if !in_room(task.cabinet.as_deref(), cabinet, include_other_rooms) {
            continue;
        }
        let text = task.search_text.to_lowercase();
        let title_lower = task.title.to_lowercase();
        let mut score = 0;
        for t in tokens {
            if title_lower.contains(t) {
                score += 50;
            } else if text.contains(t) {
                score += 10;
            }
        }
        if !full_lower.is_empty() && text.contains(full_lower) {
            score += 10;
        }
        if score == 0 {
            continue;
        }
        let needle = if !full_lower.is_empty() {
            full_lower
        } else {
            tokens.first().map(|s| s.as_str()).unwrap_or("")
        };
        let (col, context) = snippet_around(&task.search_text, &text, needle, 160);
        hits.push((
            score,
            TaskHit {
                kind: "task".to_string(),
                id: task.id,
                title: task.title,
                agent: task.agent,
                status: task.status,
                trigger: task.trigger,
                created_at: task.created_at,
                matches: vec![SearchMatch {
                    line: 1,
                    column: col,
                    length: needle.chars().count(),
                    context,
                }],
            },
        ));
    }
    hits.sort_by(|a, b| b.0.cmp(&a.0));
    hits.into_iter().take(MAX_TASKS).map(|(_, h)| h).collect()
}

fn snippet_around(raw: &str, lower: &str, needle: &str, max_tail: usize) -> (usize, String) {
    let chars: Vec<char> = raw.chars().collect();
    if let Some(byte_col) = lower.find(needle) {
        let col = lower[..byte_col].chars().count();
        let start = col.saturating_sub(SNIPPET_RADIUS);
        let end = (col + max_tail).min(chars.len());
        let mut ctx: String = chars[start..end].iter().collect();
        if start > 0 {
            ctx = format!("…{ctx}");
        }
        if end < chars.len() {
            ctx.push('…');
        }
        (col, ctx)
    } else {
        (0, chars.iter().take(max_tail).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn room_scope_is_applied_before_the_candidate_limit() {
        let dir = TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("other")).unwrap();
        fs::create_dir_all(dir.path().join("work")).unwrap();
        for i in 0..130 {
            fs::write(dir.path().join(format!("other/{i}.md")), "---\ntitle: needle\n---\nneedle 100%").unwrap();
        }
        fs::write(dir.path().join("work/local.md"), "---\ntitle: Local note\n---\nbody needle 100%").unwrap();
        let engine = SearchEngine::open_in_memory(dir.path().to_path_buf()).unwrap();
        engine.rebuild_index().unwrap();
        for query in ["needle", "%"] {
            let response = engine.search(query, SearchScope::Pages, 30, Some("work"), false).unwrap();
            assert_eq!(response.pages.len(), 1);
            assert_eq!(response.pages[0].path, "work/local");
        }
    }

    #[test]
    fn candidate_scopes_are_literal_case_sensitive_and_slash_delimited() {
        let dir = TempDir::new().unwrap();
        for room in ["work", "workshop", "MiXeD", "work_", "work%", "工作"] {
            fs::create_dir_all(dir.path().join(room)).unwrap();
            fs::write(dir.path().join(format!("{room}/page.md")), "needle 100%").unwrap();
        }
        fs::write(dir.path().join("work.md"), "needle 100%").unwrap();
        let engine = SearchEngine::open_in_memory(dir.path().to_path_buf()).unwrap();
        engine.rebuild_index().unwrap();
        for room in ["work", "workshop", "MiXeD", "work_", "work%", "工作"] {
            // '%' cannot produce an FTS token, so it exercises the fallback ORs.
            for query in ["needle", "%"] {
                let result = engine.search(query, SearchScope::Pages, 30, Some(room), false).unwrap();
                assert_eq!(result.pages.len(), if room == "work" { 2 } else { 1 }, "{room}: {query}");
                assert!(result.pages.iter().all(|page| in_room(Some(&page.path), Some(room), false)));
            }
        }
        assert!(engine.search("needle", SearchScope::Pages, 30, Some("mixed"), false).unwrap().pages.is_empty());
        assert_eq!(engine.search("needle", SearchScope::Pages, 30, None, true).unwrap().pages.len(), 7);
        assert!(engine.search("needle", SearchScope::Pages, 30, None, false).unwrap().pages.is_empty());
    }

    #[test]
    fn fts5_search_room_scoping_and_incremental_updates() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("work/notes")).unwrap();
        fs::create_dir_all(root.join("personal")).unwrap();

        fs::write(
            root.join("work/notes/roadmap.md"),
            "---\ntitle: Rust Core Roadmap\ntags:\n  - architecture\n---\n# Phase 1\nSQLite FTS5 indexing and FSEvents watcher.\n",
        )
        .unwrap();
        fs::write(
            root.join("personal/diary.md"),
            "---\ntitle: Personal Notes\n---\nThinking about Rust Core Roadmap privately.\n",
        )
        .unwrap();

        let engine = SearchEngine::open_in_memory(root.to_path_buf()).unwrap();
        let stats = engine.rebuild_index().unwrap();
        assert_eq!(stats.indexed_pages, 2);
        assert_eq!(stats.updated_pages, 2);

        // Second rebuild skips unchanged files.
        let stats2 = engine.rebuild_index().unwrap();
        assert_eq!(stats2.updated_pages, 0);

        // Fail-closed when room is omitted and include_other_rooms is false.
        let closed = engine.search("Roadmap", SearchScope::All, 20, None, false).unwrap();
        assert!(closed.pages.is_empty());

        // Scoped to "work" returns only work/notes/roadmap.
        let scoped = engine
            .search("Roadmap", SearchScope::Pages, 20, Some("work"), false)
            .unwrap();
        assert_eq!(scoped.pages.len(), 1);
        assert_eq!(scoped.pages[0].path, "work/notes/roadmap");
        assert!(scoped.pages[0].matched_fields.contains(&"title".to_string()));

        // Cross-room search returns both.
        let cross = engine
            .search("Roadmap", SearchScope::Pages, 20, Some("work"), true)
            .unwrap();
        assert_eq!(cross.pages.len(), 2);

        // Incremental deletion removes the page.
        fs::remove_file(root.join("personal/diary.md")).unwrap();
        engine.sync_fs_path(&root.join("personal/diary.md")).unwrap();
        let after_del = engine
            .search("Roadmap", SearchScope::Pages, 20, Some("work"), true)
            .unwrap();
        assert_eq!(after_del.pages.len(), 1);
    }
}
