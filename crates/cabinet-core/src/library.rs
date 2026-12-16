//! Virtual Library, reading progress, highlights/annotations, shelves, vocabulary,
//! and sibling `<book>.notes.md` Markdown synchronization.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use chrono::Utc;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use uuid::Uuid;

use crate::auth::sha256;
use crate::db::CabinetDb;
use crate::epub::{
    TocItemDto, extract_epub_markdown, parse_epub_metadata, parse_title_author_from_filename,
};
use crate::error::{CoreError, CoreResult};
use crate::path_policy::{is_hidden_entry, normalize_virtual_path, resolve_content_path};

const HIGHLIGHTS_START_MARKER: &str = "<!-- cabinet:highlights:start -->";
const HIGHLIGHTS_END_MARKER: &str = "<!-- cabinet:highlights:end -->";

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn sha256_hex(data: &[u8]) -> String {
    hex_encode(&sha256(data))
}

fn now_iso() -> String {
    Utc::now().to_rfc3339()
}

pub fn covers_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(".cache").join("library").join("covers")
}

pub fn sniff_cover_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    let head = std::str::from_utf8(&bytes[..bytes.len().min(512)])
        .unwrap_or("")
        .trim_start();
    if head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg")) {
        return "image/svg+xml";
    }
    "image/jpeg"
}

fn cover_ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        _ => "jpg",
    }
}

pub fn read_cached_cover_with_mime(data_dir: &Path, sha: &str) -> CoreResult<(Vec<u8>, &'static str)> {
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::InvalidPath("Invalid cover hash".to_string()));
    }
    let dir = covers_cache_dir(data_dir);
    for ext in ["jpg", "png", "webp", "svg"] {
        let path = dir.join(format!("{sha}.{ext}"));
        if path.is_file() {
            let bytes = fs::read(path)?;
            let mime = sniff_cover_mime(&bytes);
            return Ok((bytes, mime));
        }
    }
    Err(CoreError::NotFound("Cover not found".to_string()))
}

pub fn read_cached_cover(data_dir: &Path, sha: &str) -> CoreResult<Vec<u8>> {
    read_cached_cover_with_mime(data_dir, sha).map(|(bytes, _)| bytes)
}

pub(crate) fn write_cached_cover_with_mime(
    data_dir: &Path,
    bytes: &[u8],
    mime: &str,
) -> CoreResult<String> {
    let hash = sha256_hex(bytes);
    let dir = covers_cache_dir(data_dir);
    fs::create_dir_all(&dir)?;
    let ext = cover_ext_for_mime(mime);
    let target = dir.join(format!("{hash}.{ext}"));
    if !target.exists() {
        let mut tmp = NamedTempFile::new_in(&dir)?;
        std::io::Write::write_all(&mut tmp, bytes)?;
        tmp.persist(&target).map_err(|e| CoreError::Io(e.error))?;
    }
    Ok(hash)
}

fn write_cached_cover(data_dir: &Path, jpeg: &[u8]) -> CoreResult<String> {
    write_cached_cover_with_mime(data_dir, jpeg, "image/jpeg")
}

fn remove_cached_cover_if_unused(data_dir: &Path, db: &CabinetDb, sha: &str) {
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return;
    }
    let refs: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM library_items WHERE cover_sha256 = ?1",
                params![sha],
                |row| row.get(0),
            )?)
        })
        .unwrap_or(1);
    if refs > 0 {
        return;
    }
    let dir = covers_cache_dir(data_dir);
    for ext in ["jpg", "png", "webp", "svg"] {
        let _ = fs::remove_file(dir.join(format!("{sha}.{ext}")));
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingProgressDto {
    pub item_id: String,
    pub cfi: Option<String>,
    pub fraction: f64,
    pub chapter_href: Option<String>,
    pub chapter_title: Option<String>,
    pub current_page: Option<i64>,
    pub total_pages: Option<i64>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryItemDto {
    pub id: String,
    pub kind: String,
    pub room_path: String,
    pub virtual_path: Option<String>,
    pub rss_article_id: Option<String>,
    pub content_sha256: Option<String>,
    pub file_size: Option<i64>,
    pub title: String,
    pub author: String,
    pub description: Option<String>,
    pub publisher: Option<String>,
    pub published_date: Option<String>,
    pub language: Option<String>,
    pub isbn: Option<String>,
    pub series: Option<String>,
    pub series_index: Option<f64>,
    pub cover_url: Option<String>,
    pub toc: Vec<TocItemDto>,
    pub status: String,
    pub favorite: bool,
    pub rating: Option<i64>,
    pub tags: Vec<String>,
    pub notes_md_path: Option<String>,
    pub added_at: String,
    pub last_opened_at: Option<String>,
    pub updated_at: String,
    pub progress: Option<ReadingProgressDto>,
    pub shelf_ids: Vec<String>,
    pub annotation_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingAnnotationDto {
    pub id: String,
    pub item_id: String,
    pub item_title: Option<String>,
    pub item_author: Option<String>,
    pub item_virtual_path: Option<String>,
    pub item_kind: Option<String>,
    pub kind: String,
    pub cfi: String,
    pub chapter_href: Option<String>,
    pub chapter_title: Option<String>,
    pub quote: String,
    pub note: Option<String>,
    pub color: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryShelfDto {
    pub id: String,
    pub room_path: String,
    pub name: String,
    pub sort_order: i64,
    pub item_ids: Vec<String>,
    pub cover_urls: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VocabularyEntryDto {
    pub id: String,
    pub item_id: Option<String>,
    pub item_title: Option<String>,
    pub item_virtual_path: Option<String>,
    pub room_path: String,
    pub word: String,
    pub phonetic: Option<String>,
    pub definition: Option<String>,
    pub context_quote: Option<String>,
    pub cfi: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryListQuery {
    pub room: Option<String>,
    pub kind: Option<String>,
    pub status: Option<String>,
    pub favorite: Option<bool>,
    pub shelf_id: Option<String>,
    pub q: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateLibraryItemPatch {
    pub title: Option<String>,
    pub author: Option<String>,
    pub status: Option<String>,
    pub favorite: Option<bool>,
    pub rating: Option<Option<i64>>,
    pub series: Option<Option<String>>,
    pub series_index: Option<Option<f64>>,
    pub tags: Option<Vec<String>>,
    pub last_opened_at: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertProgressRequest {
    pub cfi: Option<String>,
    pub fraction: f64,
    pub chapter_href: Option<String>,
    pub chapter_title: Option<String>,
    pub current_page: Option<i64>,
    pub total_pages: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertAnnotationRequest {
    pub id: Option<String>,
    pub kind: String,
    pub cfi: String,
    pub chapter_href: Option<String>,
    pub chapter_title: Option<String>,
    #[serde(default)]
    pub quote: String,
    pub note: Option<String>,
    pub color: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateVocabularyRequest {
    pub item_id: Option<String>,
    pub room_path: String,
    pub word: String,
    pub phonetic: Option<String>,
    pub definition: Option<String>,
    pub context_quote: Option<String>,
    pub cfi: Option<String>,
}

fn infer_room_from_virtual_path(virtual_path: &str) -> String {
    let norm = normalize_virtual_path(virtual_path);
    norm.split('/').next().unwrap_or("").to_string()
}

pub fn sibling_notes_virtual_path(epub_virtual_path: &str) -> String {
    let norm = normalize_virtual_path(epub_virtual_path);
    if let Some(stem) = norm.strip_suffix(".epub").or_else(|| norm.strip_suffix(".EPUB")) {
        format!("{stem}.notes.md")
    } else if let Some(stem) = norm.strip_suffix(".pdf").or_else(|| norm.strip_suffix(".PDF")) {
        format!("{stem}.notes.md")
    } else {
        format!("{norm}.notes.md")
    }
}

fn file_stat_meta(path: &Path) -> Option<(i64, i64)> {
    let meta = fs::metadata(path).ok()?;
    let size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    Some((size, mtime))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanError {
    pub path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanOutcome {
    pub indexed: usize,
    pub pruned: usize,
    pub complete: bool,
    pub failed_paths: Vec<String>,
    pub item_errors: Vec<LibraryScanError>,
}

impl LibraryScanOutcome {
    fn new() -> Self {
        Self { indexed: 0, pruned: 0, complete: true, failed_paths: Vec::new(), item_errors: Vec::new() }
    }

    fn failed(&mut self, root: &Path, path: &Path) {
        self.complete = false;
        let path = path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/");
        if !self.failed_paths.contains(&path) { self.failed_paths.push(path); }
    }
}

type DirectoryEntries = std::io::Result<Vec<std::io::Result<fs::DirEntry>>>;
fn read_directory(path: &Path) -> DirectoryEntries {
    Ok(fs::read_dir(path)?.collect())
}

fn walk_reading_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<String>,
    outcome: &mut LibraryScanOutcome,
    ancestors: &mut HashSet<PathBuf>,
    read_directory: &impl Fn(&Path) -> DirectoryEntries,
) {
    let canonical = match fs::canonicalize(dir) {
        Ok(path) => path,
        Err(_) => { outcome.failed(root, dir); return; }
    };
    // Follow permitted in-cabinet links, using an ancestor set (not a global
    // visited set) so distinct aliases retain their own virtual paths.
    if !canonical.starts_with(root) || !ancestors.insert(canonical.clone()) { return; }
    match read_directory(dir) {
        Err(_) => outcome.failed(root, dir),
        Ok(entries) => for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => { outcome.failed(root, dir); continue; }
            };
            let name = entry.file_name().to_string_lossy().to_string();
            if is_hidden_entry(&name) { continue; }
            let path = entry.path();
            let canonical_entry = match fs::canonicalize(&path) {
                Ok(path) => path,
                Err(_) => { outcome.failed(root, &path); continue; }
            };
            if !canonical_entry.starts_with(root) { continue; }
            match fs::metadata(&path) {
                Err(_) => outcome.failed(root, &path),
                Ok(meta) if meta.is_dir() => walk_reading_files(root, &path, out, outcome, ancestors, read_directory),
                Ok(meta) if meta.is_file() => {
                    let lower = name.to_ascii_lowercase();
                    if lower.ends_with(".epub") || lower.ends_with(".pdf") {
                        if let Ok(rel) = path.strip_prefix(root) {
                            out.push(normalize_virtual_path(&rel.to_string_lossy()));
                        }
                    }
                }
                _ => {}
            }
        }
    }
    ancestors.remove(&canonical);
}

/// Index or refresh a single file (`.epub` or `.pdf`) at `virtual_path` and return its item DTO.
pub fn index_file_item(
    data_dir: &Path,
    db: &CabinetDb,
    virtual_path: &str,
) -> CoreResult<LibraryItemDto> {
    let _guard = db.lock_library_mutations();
    index_file_item_locked(data_dir, db, virtual_path)
}

fn index_file_item_locked(data_dir: &Path, db: &CabinetDb, virtual_path: &str) -> CoreResult<LibraryItemDto> {
    let norm = normalize_virtual_path(virtual_path);
    let abs = resolve_content_path(data_dir, &norm)?;
    if !abs.is_file() {
        return Err(CoreError::NotFound(format!("File not found: {norm}")));
    }
    let lower = norm.to_ascii_lowercase();
    let kind = if lower.ends_with(".epub") {
        "epub"
    } else if lower.ends_with(".pdf") {
        "pdf"
    } else {
        return Err(CoreError::InvalidPath(format!(
            "Unsupported library file format: {norm}"
        )));
    };
    let room_path = infer_room_from_virtual_path(&norm);
    let (file_size, file_mtime) = file_stat_meta(&abs)
        .ok_or_else(|| CoreError::Internal(format!("Unable to read file metadata: {norm}")))?;

    // Check existing item to skip expensive re-parse when size+mtime match.
    let existing: Option<(String, Option<i64>, Option<i64>)> = db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT id, file_size, file_mtime FROM library_items WHERE virtual_path = ?1",
                params![norm],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?)
    })?;

    if let Some((id, Some(esize), Some(emtime))) = &existing {
        if *esize == file_size && *emtime == file_mtime {
            if let Some(dto) = get_library_item(db, id)? {
                return Ok(dto);
            }
        }
    }

    let id = existing
        .map(|(id, _, _)| id)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let now = now_iso();
    let notes_md_path = sibling_notes_virtual_path(&norm);

    let (title, author, desc, pub_name, pub_date, lang, isbn, series, series_index, cover_sha, toc_json, content_sha) =
        if kind == "epub" {
            let content_sha = fs::read(&abs).ok().map(|b| sha256_hex(&b));
            match parse_epub_metadata(&abs) {
                Ok(meta) => {
                    let cover_sha = meta
                        .cover_jpeg
                        .as_deref()
                        .and_then(|jpg| write_cached_cover(data_dir, jpg).ok());
                    let toc_json = serde_json::to_string(&meta.toc).ok();
                    (
                        meta.title,
                        meta.author,
                        meta.description,
                        meta.publisher,
                        meta.published_date,
                        meta.language,
                        meta.isbn,
                        meta.series,
                        meta.series_index,
                        cover_sha,
                        toc_json,
                        content_sha,
                    )
                }
                Err(_) => {
                    let (t, a) = parse_title_author_from_filename(&abs);
                    (t, a, None, None, None, None, None, None, None, None, None, content_sha)
                }
            }
        } else {
            let (t, a) = parse_title_author_from_filename(&abs);
            (t, a, None, None, None, None, None, None, None, None, None, None)
        };

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO library_items (
                id, kind, room_path, virtual_path, content_sha256, file_size, file_mtime,
                title, author, description, publisher, published_date, language, isbn,
                series, series_index, cover_sha256, cover_mime, toc_json, notes_md_path,
                added_at, updated_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                ?15, ?16, ?17, ?18, ?19, ?20,
                ?21, ?21
             )
             ON CONFLICT(id) DO UPDATE SET
                room_path = excluded.room_path,
                virtual_path = excluded.virtual_path,
                content_sha256 = COALESCE(excluded.content_sha256, library_items.content_sha256),
                file_size = excluded.file_size,
                file_mtime = excluded.file_mtime,
                title = CASE WHEN library_items.title = '' THEN excluded.title ELSE library_items.title END,
                author = CASE WHEN library_items.author = '' THEN excluded.author ELSE library_items.author END,
                description = COALESCE(excluded.description, library_items.description),
                publisher = COALESCE(excluded.publisher, library_items.publisher),
                published_date = COALESCE(excluded.published_date, library_items.published_date),
                language = COALESCE(excluded.language, library_items.language),
                isbn = COALESCE(excluded.isbn, library_items.isbn),
                series = COALESCE(library_items.series, excluded.series),
                series_index = COALESCE(library_items.series_index, excluded.series_index),
                cover_sha256 = COALESCE(excluded.cover_sha256, library_items.cover_sha256),
                cover_mime = COALESCE(excluded.cover_mime, library_items.cover_mime),
                toc_json = COALESCE(excluded.toc_json, library_items.toc_json),
                notes_md_path = COALESCE(library_items.notes_md_path, excluded.notes_md_path),
                updated_at = excluded.updated_at",
            params![
                id,
                kind,
                room_path,
                norm,
                content_sha,
                file_size,
                file_mtime,
                title,
                author,
                desc,
                pub_name,
                pub_date,
                lang,
                isbn,
                series,
                series_index,
                cover_sha,
                cover_sha.as_ref().map(|_| "image/jpeg"),
                toc_json,
                notes_md_path,
                now,
            ],
        )?;
        Ok(())
    })?;

    get_library_item(db, &id)?.ok_or_else(|| CoreError::Internal("Failed to reload library item".into()))
}

fn is_root_room_token(r: &str) -> bool {
    let t = r.trim();
    t.is_empty() || t == "." || t == "__root__" || t == "/"
}

/// Scan a room (or all rooms if `room` is None/empty/`.`) for `.epub` and `.pdf` files
/// and sync the `library_items` table with disk.
pub fn sync_room_library(data_dir: &Path, db: &CabinetDb, room: Option<&str>) -> CoreResult<LibraryScanOutcome> {
    sync_room_library_with_reader(data_dir, db, room, &read_directory)
}

fn sync_room_library_with_reader(
    data_dir: &Path,
    db: &CabinetDb,
    room: Option<&str>,
    read_directory: &impl Fn(&Path) -> DirectoryEntries,
) -> CoreResult<LibraryScanOutcome> {
    let _guard = db.lock_library_mutations();
    let mut outcome = LibraryScanOutcome::new();
    let canonical_root = match fs::canonicalize(data_dir) {
        Ok(root) => root,
        Err(_) => { outcome.failed(data_dir, data_dir); return Ok(outcome); }
    };
    let room_filter = room.map(str::trim).filter(|r| !is_root_room_token(r)).map(normalize_virtual_path);
    let scan_root = match room_filter.as_deref() {
        Some(room) => resolve_content_path(data_dir, room)?,
        None => canonical_root.clone(),
    };
    // Capture candidates before scanning. An import or metadata update made
    // afterwards must never be deleted using an earlier filesystem observation.
    let before: Vec<(String, String, String)> = db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, virtual_path, updated_at FROM library_items
             WHERE kind IN ('epub', 'pdf') AND virtual_path IS NOT NULL
               AND (?1 IS NULL OR virtual_path = ?1 COLLATE BINARY
                    OR substr(virtual_path, 1, length(?1) + 1) = (?1 || '/') COLLATE BINARY)"
        )?;
        Ok(stmt.query_map(params![room_filter], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?)
    })?;
    let mut discovered = Vec::new();
    walk_reading_files(&canonical_root, &scan_root, &mut discovered, &mut outcome, &mut HashSet::new(), read_directory);
    let live_paths: HashSet<_> = discovered.iter().cloned().collect();
    for path in &discovered {
        match index_file_item_locked(data_dir, db, path) {
            Ok(_) => outcome.indexed += 1,
            Err(error) => {
                outcome.complete = false;
                outcome.item_errors.push(LibraryScanError { path: path.clone(), message: error.to_string() });
            }
        }
    }
    if !outcome.complete { return Ok(outcome); }

    db.with_conn(|conn| {
        let tx = conn.unchecked_transaction()?;
        let mut stale = Vec::new();
        // If the volume disappeared after traversal, retain the entire index.
        if fs::metadata(&scan_root).is_err() { outcome.failed(&canonical_root, &scan_root); }
        for (id, path, updated_at) in before {
            if live_paths.contains(&path) { continue; }
            let current: Option<(String, String)> = tx.query_row(
                "SELECT virtual_path, updated_at FROM library_items WHERE id = ?1",
                params![id], |row| Ok((row.get(0)?, row.get(1)?)),
            ).optional()?;
            if current.as_ref() != Some(&(path.clone(), updated_at.clone())) { continue; }
            let absolute = match resolve_content_path(data_dir, &path) {
                Ok(path) => path,
                Err(_) => { outcome.failed(&canonical_root, &canonical_root.join(&path)); continue; }
            };
            match fs::metadata(&absolute) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => stale.push((id, path, updated_at)),
                Err(_) => outcome.failed(&canonical_root, &absolute),
                Ok(_) => {} // Concurrent import/reappearance, or intentional exclusion.
            }
        }
        if outcome.complete {
            for (id, path, updated_at) in stale {
                outcome.pruned += tx.execute(
                    "DELETE FROM library_items WHERE id = ?1 AND virtual_path = ?2 AND updated_at = ?3",
                    params![id, path, updated_at],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    })?;
    Ok(outcome)
}

fn hydrate_items(db: &CabinetDb, rows: Vec<RawItemRow>) -> CoreResult<Vec<LibraryItemDto>> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    const CHUNK_SIZE: usize = 500;
    db.with_conn(|conn| {
        let mut progress_map: HashMap<String, ReadingProgressDto> = HashMap::new();
        let mut shelves_map: HashMap<String, Vec<String>> = HashMap::new();
        let mut ann_counts: HashMap<String, i64> = HashMap::new();

        for chunk in rows.chunks(CHUNK_SIZE) {
            let placeholders = (1..=chunk.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(", ");
            let id_params: Vec<&dyn rusqlite::ToSql> =
                chunk.iter().map(|r| &r.id as &dyn rusqlite::ToSql).collect();

            {
                let sql = format!(
                    "SELECT item_id, cfi, fraction, chapter_href, chapter_title, current_page, total_pages, updated_at
                     FROM reading_progress
                     WHERE item_id IN ({placeholders})"
                );
                let mut stmt = conn.prepare(&sql)?;
                let mapped = stmt.query_map(id_params.as_slice(), |row| {
                    Ok(ReadingProgressDto {
                        item_id: row.get(0)?,
                        cfi: row.get(1)?,
                        fraction: row.get(2)?,
                        chapter_href: row.get(3)?,
                        chapter_title: row.get(4)?,
                        current_page: row.get(5)?,
                        total_pages: row.get(6)?,
                        updated_at: row.get(7)?,
                    })
                })?;
                for p in mapped.flatten() {
                    progress_map.insert(p.item_id.clone(), p);
                }
            }

            {
                let sql = format!(
                    "SELECT item_id, shelf_id FROM library_shelf_items WHERE item_id IN ({placeholders})"
                );
                let mut stmt = conn.prepare(&sql)?;
                let mapped = stmt.query_map(id_params.as_slice(), |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?;
                for (item_id, shelf_id) in mapped.flatten() {
                    shelves_map.entry(item_id).or_default().push(shelf_id);
                }
            }

            {
                let sql = format!(
                    "SELECT item_id, COUNT(*) FROM reading_annotations WHERE item_id IN ({placeholders}) GROUP BY item_id"
                );
                let mut stmt = conn.prepare(&sql)?;
                let mapped = stmt.query_map(id_params.as_slice(), |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })?;
                for (item_id, cnt) in mapped.flatten() {
                    ann_counts.insert(item_id, cnt);
                }
            }
        }

        Ok(rows
            .into_iter()
            .map(|r| {
                let toc: Vec<TocItemDto> = r
                    .toc_json
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or_default();
                let tags: Vec<String> = serde_json::from_str(&r.tags_json).unwrap_or_default();
                let cover_url = r
                    .cover_sha256
                    .as_ref()
                    .map(|sha| format!("/api/library/covers/{sha}"));
                let progress = progress_map.remove(&r.id);
                let shelf_ids = shelves_map.remove(&r.id).unwrap_or_default();
                let annotation_count = *ann_counts.get(&r.id).unwrap_or(&0);
                LibraryItemDto {
                    id: r.id,
                    kind: r.kind,
                    room_path: r.room_path,
                    virtual_path: r.virtual_path,
                    rss_article_id: r.rss_article_id,
                    content_sha256: r.content_sha256,
                    file_size: r.file_size,
                    title: r.title,
                    author: r.author,
                    description: r.description,
                    publisher: r.publisher,
                    published_date: r.published_date,
                    language: r.language,
                    isbn: r.isbn,
                    series: r.series,
                    series_index: r.series_index,
                    cover_url,
                    toc,
                    status: r.status,
                    favorite: r.favorite != 0,
                    rating: r.rating,
                    tags,
                    notes_md_path: r.notes_md_path,
                    added_at: r.added_at,
                    last_opened_at: r.last_opened_at,
                    updated_at: r.updated_at,
                    progress,
                    shelf_ids,
                    annotation_count,
                }
            })
            .collect())
    })
}

struct RawItemRow {
    id: String,
    kind: String,
    room_path: String,
    virtual_path: Option<String>,
    rss_article_id: Option<String>,
    content_sha256: Option<String>,
    file_size: Option<i64>,
    title: String,
    author: String,
    description: Option<String>,
    publisher: Option<String>,
    published_date: Option<String>,
    language: Option<String>,
    isbn: Option<String>,
    series: Option<String>,
    series_index: Option<f64>,
    cover_sha256: Option<String>,
    toc_json: Option<String>,
    status: String,
    favorite: i64,
    rating: Option<i64>,
    tags_json: String,
    notes_md_path: Option<String>,
    added_at: String,
    last_opened_at: Option<String>,
    updated_at: String,
}

fn map_raw_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawItemRow> {
    Ok(RawItemRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        room_path: row.get(2)?,
        virtual_path: row.get(3)?,
        rss_article_id: row.get(4)?,
        content_sha256: row.get(5)?,
        file_size: row.get(6)?,
        title: row.get(7)?,
        author: row.get(8)?,
        description: row.get(9)?,
        publisher: row.get(10)?,
        published_date: row.get(11)?,
        language: row.get(12)?,
        isbn: row.get(13)?,
        series: row.get(14)?,
        series_index: row.get(15)?,
        cover_sha256: row.get(16)?,
        toc_json: row.get(17)?,
        status: row.get(18)?,
        favorite: row.get(19)?,
        rating: row.get(20)?,
        tags_json: row.get(21)?,
        notes_md_path: row.get(22)?,
        added_at: row.get(23)?,
        last_opened_at: row.get(24)?,
        updated_at: row.get(25)?,
    })
}

const ITEM_SELECT_COLS: &str = "id, kind, room_path, virtual_path, rss_article_id, content_sha256,
    file_size, title, author, description, publisher, published_date, language, isbn,
    series, series_index, cover_sha256, toc_json, status, favorite, rating, tags_json,
    notes_md_path, added_at, last_opened_at, updated_at";

pub fn get_library_item(db: &CabinetDb, id: &str) -> CoreResult<Option<LibraryItemDto>> {
    let row = db.with_conn(|conn| {
        let sql = format!("SELECT {ITEM_SELECT_COLS} FROM library_items WHERE id = ?1");
        Ok(conn.query_row(&sql, params![id], map_raw_item).optional()?)
    })?;
    match row {
        Some(r) => Ok(hydrate_items(db, vec![r])?.into_iter().next()),
        None => Ok(None),
    }
}

pub fn list_library_items(
    db: &CabinetDb,
    query: &LibraryListQuery,
) -> CoreResult<Vec<LibraryItemDto>> {
    let rows = db.with_conn(|conn| {
        let sql = format!(
            "SELECT {ITEM_SELECT_COLS} FROM library_items
             ORDER BY COALESCE(last_opened_at, added_at) DESC, title COLLATE NOCASE ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let iter = stmt.query_map([], map_raw_item)?;
        Ok(iter.collect::<Result<Vec<_>, _>>()?)
    })?;

    let mut items = hydrate_items(db, rows)?;
    let room_norm = query
        .room
        .as_deref()
        .map(str::trim)
        .filter(|r| !is_root_room_token(r))
        .map(normalize_virtual_path);
    let q_lower = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    items.retain(|it| {
        if let Some(ref rf) = room_norm {
            let matches_room = it.room_path == *rf
                || it
                    .virtual_path
                    .as_deref()
                    .is_some_and(|vp| vp.starts_with(&format!("{rf}/")));
            if !matches_room {
                return false;
            }
        }
        if let Some(ref k) = query.kind {
            if !k.is_empty() && k != "all" && it.kind != *k {
                return false;
            }
        }
        if let Some(ref st) = query.status {
            if !st.is_empty() && st != "all" && it.status != *st {
                return false;
            }
        }
        if let Some(fav) = query.favorite {
            if it.favorite != fav {
                return false;
            }
        }
        if let Some(ref sid) = query.shelf_id {
            if !sid.is_empty() && !it.shelf_ids.iter().any(|s| s == sid) {
                return false;
            }
        }
        if let Some(ref q) = q_lower {
            let hay = format!(
                "{} {} {} {}",
                it.title,
                it.author,
                it.series.as_deref().unwrap_or(""),
                it.tags.join(" ")
            )
            .to_ascii_lowercase();
            if !hay.contains(q) {
                return false;
            }
        }
        true
    });

    Ok(items)
}

pub fn update_library_item(
    db: &CabinetDb,
    id: &str,
    patch: &UpdateLibraryItemPatch,
) -> CoreResult<LibraryItemDto> {
    let existing = get_library_item(db, id)?
        .ok_or_else(|| CoreError::NotFound(format!("Library item not found: {id}")))?;

    let title = patch.title.clone().unwrap_or(existing.title);
    let author = patch.author.clone().unwrap_or(existing.author);
    let status = patch.status.clone().unwrap_or(existing.status);
    if !matches!(status.as_str(), "unread" | "reading" | "finished") {
        return Err(CoreError::InvalidPath(format!("Invalid status: {status}")));
    }
    let favorite = if patch.favorite.unwrap_or(existing.favorite) {
        1i64
    } else {
        0i64
    };
    let rating = match patch.rating {
        Some(r) => r.map(|v| v.clamp(1, 5)),
        None => existing.rating,
    };
    let series = match &patch.series {
        Some(s) => s.clone(),
        None => existing.series,
    };
    let series_index = match patch.series_index {
        Some(idx) => idx,
        None => existing.series_index,
    };
    let tags = patch.tags.clone().unwrap_or(existing.tags);
    let tags_json =
        serde_json::to_string(&tags).map_err(|e| CoreError::Internal(e.to_string()))?;
    let last_opened_at = patch.last_opened_at.clone().or(existing.last_opened_at);
    let now = now_iso();

    db.with_conn(|conn| {
        conn.execute(
            "UPDATE library_items SET
                title = ?2, author = ?3, status = ?4, favorite = ?5, rating = ?6,
                series = ?7, series_index = ?8, tags_json = ?9, last_opened_at = ?10, updated_at = ?11
             WHERE id = ?1",
            params![
                id,
                title,
                author,
                status,
                favorite,
                rating,
                series,
                series_index,
                tags_json,
                last_opened_at,
                now
            ],
        )?;
        Ok(())
    })?;

    get_library_item(db, id)?.ok_or_else(|| CoreError::NotFound(id.to_string()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedLibraryItemDto {
    pub id: String,
    pub kind: String,
    pub virtual_path: Option<String>,
}

/// Permanently remove an item from the Library: deletes the underlying `.epub`/`.pdf`
/// file (or saved RSS snapshot) from disk, deletes the `library_items` record (cascading
/// progress, annotations, and shelf memberships), and cleans up any unreferenced cached cover.
/// Sibling `.notes.md` files are preserved so user-written reading notes are never lost.
pub fn delete_library_item(
    data_dir: &Path,
    db: &CabinetDb,
    id: &str,
) -> CoreResult<DeletedLibraryItemDto> {
    let _guard = db.lock_library_mutations();
    let existing: Option<(String, String, Option<String>, Option<String>)> = db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT kind, room_path, virtual_path, cover_sha256 FROM library_items WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?)
    })?;

    let (kind, room_path, virtual_path, cover_sha) = existing
        .ok_or_else(|| CoreError::NotFound(format!("Library item not found: {id}")))?;

    if matches!(kind.as_str(), "epub" | "pdf") {
        if let Some(ref vpath) = virtual_path {
            let abs = resolve_content_path(data_dir, vpath)?;
            match fs::symlink_metadata(&abs) {
                Ok(meta) if meta.is_file() || meta.file_type().is_symlink() => {
                    fs::remove_file(&abs)?;
                }
                Ok(_) => {
                    return Err(CoreError::InvalidPath(format!(
                        "Refusing to delete non-file path: {vpath}"
                    )));
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(CoreError::Io(err)),
            }
        }
    } else if kind == "rss_article" {
        if let Ok(snap_path) = rss_article_snapshot_path(data_dir, &room_path, id) {
            if snap_path.is_file() {
                let _ = fs::remove_file(&snap_path);
            }
        }
    }

    db.with_conn(|conn| {
        conn.execute("DELETE FROM library_items WHERE id = ?1", params![id])?;
        Ok(())
    })?;

    if let Some(ref sha) = cover_sha {
        remove_cached_cover_if_unused(data_dir, db, sha);
    }

    Ok(DeletedLibraryItemDto {
        id: id.to_string(),
        kind,
        virtual_path,
    })
}

pub fn set_library_item_cover(
    data_dir: &Path,
    db: &CabinetDb,
    id: &str,
    cover_bytes: &[u8],
    cover_mime: &str,
) -> CoreResult<LibraryItemDto> {
    let _guard = db.lock_library_mutations();
    let old_sha: Option<String> = db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT cover_sha256 FROM library_items WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?
            .flatten())
    })?;
    // Ensure item still exists
    if get_library_item(db, id)?.is_none() {
        return Err(CoreError::NotFound(format!("Library item not found: {id}")));
    }
    let sha = write_cached_cover_with_mime(data_dir, cover_bytes, cover_mime)?;
    let now = now_iso();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE library_items SET cover_sha256 = ?2, cover_mime = ?3, updated_at = ?4 WHERE id = ?1",
            params![id, sha, cover_mime, now],
        )?;
        Ok(())
    })?;
    if let Some(prev) = old_sha {
        if prev != sha {
            remove_cached_cover_if_unused(data_dir, db, &prev);
        }
    }
    get_library_item(db, id)?.ok_or_else(|| CoreError::NotFound(id.to_string()))
}

pub fn upsert_reading_progress(
    db: &CabinetDb,
    item_id: &str,
    req: &UpsertProgressRequest,
) -> CoreResult<ReadingProgressDto> {
    let now = now_iso();
    let frac = req.fraction.clamp(0.0, 1.0);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO reading_progress (
                item_id, cfi, fraction, chapter_href, chapter_title, current_page, total_pages, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(item_id) DO UPDATE SET
                cfi = COALESCE(excluded.cfi, reading_progress.cfi),
                fraction = excluded.fraction,
                chapter_href = COALESCE(excluded.chapter_href, reading_progress.chapter_href),
                chapter_title = COALESCE(excluded.chapter_title, reading_progress.chapter_title),
                current_page = COALESCE(excluded.current_page, reading_progress.current_page),
                total_pages = COALESCE(excluded.total_pages, reading_progress.total_pages),
                updated_at = excluded.updated_at",
            params![
                item_id,
                req.cfi,
                frac,
                req.chapter_href,
                req.chapter_title,
                req.current_page,
                req.total_pages,
                now
            ],
        )?;

        let new_status = if frac >= 0.98 {
            Some("finished")
        } else if frac > 0.005 {
            Some("reading")
        } else {
            None
        };
        if let Some(st) = new_status {
            conn.execute(
                "UPDATE library_items
                 SET status = CASE WHEN status = 'finished' AND ?2 = 'reading' THEN 'finished' ELSE ?2 END,
                     last_opened_at = ?3,
                     updated_at = ?3
                 WHERE id = ?1",
                params![item_id, st, now],
            )?;
        } else {
            conn.execute(
                "UPDATE library_items SET last_opened_at = ?2, updated_at = ?2 WHERE id = ?1",
                params![item_id, now],
            )?;
        }
        Ok(())
    })?;

    Ok(ReadingProgressDto {
        item_id: item_id.to_string(),
        cfi: req.cfi.clone(),
        fraction: frac,
        chapter_href: req.chapter_href.clone(),
        chapter_title: req.chapter_title.clone(),
        current_page: req.current_page,
        total_pages: req.total_pages,
        updated_at: now,
    })
}

pub fn get_locations_blob(db: &CabinetDb, item_id: &str) -> CoreResult<Option<Vec<u8>>> {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT locations_blob FROM reading_progress WHERE item_id = ?1",
                params![item_id],
                |row| row.get::<_, Option<Vec<u8>>>(0),
            )
            .optional()?
            .flatten())
    })
}

pub fn set_locations_blob(db: &CabinetDb, item_id: &str, data: &[u8]) -> CoreResult<()> {
    let now = now_iso();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO reading_progress (item_id, fraction, locations_blob, updated_at)
             VALUES (?1, 0, ?2, ?3)
             ON CONFLICT(item_id) DO UPDATE SET
                locations_blob = excluded.locations_blob,
                updated_at = excluded.updated_at",
            params![item_id, data, now],
        )?;
        Ok(())
    })
}

pub fn list_annotations(
    db: &CabinetDb,
    item_id: Option<&str>,
    room: Option<&str>,
    kind: Option<&str>,
) -> CoreResult<Vec<ReadingAnnotationDto>> {
    let room_norm = room
        .map(str::trim)
        .filter(|r| !is_root_room_token(r))
        .map(normalize_virtual_path);

    let all = db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT a.id, a.item_id, i.title, i.author, i.virtual_path, i.kind, i.room_path,
                    a.kind, a.cfi, a.chapter_href, a.chapter_title, a.quote, a.note, a.color,
                    a.created_at, a.updated_at
             FROM reading_annotations a
             JOIN library_items i ON i.id = a.item_id
             ORDER BY a.updated_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(6)?, // room_path
                ReadingAnnotationDto {
                    id: row.get(0)?,
                    item_id: row.get(1)?,
                    item_title: row.get(2)?,
                    item_author: row.get(3)?,
                    item_virtual_path: row.get(4)?,
                    item_kind: row.get(5)?,
                    kind: row.get(7)?,
                    cfi: row.get(8)?,
                    chapter_href: row.get(9)?,
                    chapter_title: row.get(10)?,
                    quote: row.get(11)?,
                    note: row.get(12)?,
                    color: row.get(13)?,
                    created_at: row.get(14)?,
                    updated_at: row.get(15)?,
                },
            ))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    Ok(all
        .into_iter()
        .filter(|(rpath, ann)| {
            if let Some(iid) = item_id {
                if ann.item_id != iid {
                    return false;
                }
            }
            if let Some(ref rf) = room_norm {
                let matches = rpath == rf
                    || ann
                        .item_virtual_path
                        .as_deref()
                        .is_some_and(|vp| vp.starts_with(&format!("{rf}/")));
                if !matches {
                    return false;
                }
            }
            if let Some(k) = kind {
                if !k.is_empty() && k != "all" {
                    if k == "notes" {
                        let has_note = ann.kind == "note"
                            || ann.note.as_deref().is_some_and(|n| !n.trim().is_empty());
                        if !has_note {
                            return false;
                        }
                    } else if ann.kind != k {
                        return false;
                    }
                }
            }
            true
        })
        .map(|(_, ann)| ann)
        .collect())
}

pub fn upsert_annotation(
    data_dir: &Path,
    db: &CabinetDb,
    item_id: &str,
    req: &UpsertAnnotationRequest,
) -> CoreResult<ReadingAnnotationDto> {
    if !matches!(req.kind.as_str(), "highlight" | "note" | "bookmark") {
        return Err(CoreError::InvalidPath(format!(
            "Invalid annotation kind: {}",
            req.kind
        )));
    }
    let id = req
        .id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let now = now_iso();
    let color = req
        .color
        .clone()
        .or_else(|| (req.kind == "highlight").then(|| "yellow".to_string()));

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO reading_annotations (
                id, item_id, kind, cfi, chapter_href, chapter_title, quote, note, color, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
             ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                cfi = excluded.cfi,
                chapter_href = COALESCE(excluded.chapter_href, reading_annotations.chapter_href),
                chapter_title = COALESCE(excluded.chapter_title, reading_annotations.chapter_title),
                quote = excluded.quote,
                note = excluded.note,
                color = COALESCE(excluded.color, reading_annotations.color),
                updated_at = excluded.updated_at",
            params![
                id,
                item_id,
                req.kind,
                req.cfi,
                req.chapter_href,
                req.chapter_title,
                req.quote,
                req.note,
                color,
                now
            ],
        )?;
        Ok(())
    })?;

    // Auto-sync sibling `<book>.notes.md` whenever annotations mutate.
    let _ = sync_annotations_to_markdown(data_dir, db, item_id);

    list_annotations(db, Some(item_id), None, None)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| CoreError::Internal("Failed to load saved annotation".into()))
}

pub fn delete_annotation(
    data_dir: &Path,
    db: &CabinetDb,
    item_id: &str,
    annotation_id: &str,
) -> CoreResult<()> {
    db.with_conn(|conn| {
        conn.execute(
            "DELETE FROM reading_annotations WHERE id = ?1 AND item_id = ?2",
            params![annotation_id, item_id],
        )?;
        Ok(())
    })?;
    let _ = sync_annotations_to_markdown(data_dir, db, item_id);
    Ok(())
}

/// Render and atomically sync a book's highlights, notes, and bookmarks into its sibling
/// `<book-stem>.notes.md` file while preserving any user-written Markdown outside the
/// `<!-- cabinet:highlights:start -->` ... `<!-- cabinet:highlights:end -->` markers.
pub fn sync_annotations_to_markdown(
    data_dir: &Path,
    db: &CabinetDb,
    item_id: &str,
) -> CoreResult<Option<String>> {
    let Some(item) = get_library_item(db, item_id)? else {
        return Ok(None);
    };
    let notes_vpath = match item.notes_md_path.clone() {
        Some(p) if !p.trim().is_empty() => p,
        _ => match item.virtual_path.clone() {
            Some(vp) => sibling_notes_virtual_path(&vp),
            None => return Ok(None),
        },
    };
    let source_path = item
        .virtual_path
        .clone()
        .unwrap_or_else(|| format!("rss:{}", item.rss_article_id.as_deref().unwrap_or(&item.id)));
    let abs_notes = resolve_content_path(data_dir, &notes_vpath)?;

    let anns = list_annotations(db, Some(item_id), None, None)?;
    // If no annotations and no file exists yet, don't create an empty notes file.
    if anns.is_empty() && !abs_notes.exists() {
        return Ok(None);
    }

    let managed_block = render_managed_highlights_block(&source_path, &anns);
    let final_md = if abs_notes.is_file() {
        let existing = fs::read_to_string(&abs_notes)?;
        merge_managed_block(&existing, &managed_block, &item, &source_path)
    } else {
        render_initial_notes_document(&item, &source_path, &managed_block)
    };

    if let Some(parent) = abs_notes.parent() {
        fs::create_dir_all(parent)?;
        let mut tmp = NamedTempFile::new_in(parent)?;
        std::io::Write::write_all(&mut tmp, final_md.as_bytes())?;
        tmp.persist(&abs_notes).map_err(|e| CoreError::Io(e.error))?;
    }

    Ok(Some(notes_vpath))
}

fn yaml_quote(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

fn render_managed_highlights_block(source_path: &str, anns: &[ReadingAnnotationDto]) -> String {
    let mut by_chapter: BTreeMap<String, Vec<&ReadingAnnotationDto>> = BTreeMap::new();
    for ann in anns {
        let chapter = ann
            .chapter_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("General")
            .to_string();
        by_chapter.entry(chapter).or_default().push(ann);
    }

    let mut out = String::new();
    out.push_str(HIGHLIGHTS_START_MARKER);
    out.push('\n');

    if anns.is_empty() {
        out.push_str("_No highlights or bookmarks yet._\n");
    } else {
        for (chapter, mut items) in by_chapter {
            items.sort_by(|a, b| a.created_at.cmp(&b.created_at));
            out.push_str(&format!("\n## {chapter}\n\n"));
            for ann in items {
                let encoded_path = source_path
                    .split('/')
                    .map(|s| s.replace(' ', "%20"))
                    .collect::<Vec<_>>()
                    .join("/");
                let link = format!("cabinet-read://{encoded_path}#{}", ann.cfi);
                let badge = match ann.kind.as_str() {
                    "bookmark" => "bookmark",
                    _ => ann.color.as_deref().unwrap_or("yellow"),
                };
                if !ann.quote.trim().is_empty() {
                    for line in ann.quote.trim().lines() {
                        out.push_str(&format!("> {line}\n"));
                    }
                    out.push_str(">\n");
                }
                out.push_str(&format!(
                    "> — *{chapter}* · [Open in book]({link}) · `{badge}`\n\n"
                ));
                if let Some(note) = ann.note.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    out.push_str(note);
                    out.push_str("\n\n");
                }
            }
        }
    }

    out.push_str(HIGHLIGHTS_END_MARKER);
    out
}

fn render_initial_notes_document(
    item: &LibraryItemDto,
    source_path: &str,
    managed_block: &str,
) -> String {
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("title: {}\n", yaml_quote(&format!("{} — Reading Notes", item.title))));
    out.push_str("type: reading-notes\n");
    out.push_str(&format!("source_type: {}\n", item.kind));
    out.push_str(&format!("source_path: {}\n", yaml_quote(source_path)));
    if let Some(ref sha) = item.content_sha256 {
        out.push_str(&format!("source_sha256: {}\n", yaml_quote(sha)));
    }
    if !item.author.trim().is_empty() {
        out.push_str(&format!("author: {}\n", yaml_quote(&item.author)));
    }
    out.push_str(&format!("synced_at: {}\n", yaml_quote(&now_iso())));
    out.push_str("---\n\n");
    out.push_str(&format!("# {} — Reading Notes\n\n", item.title));
    out.push_str(managed_block);
    out.push('\n');
    out
}

fn merge_managed_block(
    existing: &str,
    managed_block: &str,
    item: &LibraryItemDto,
    source_path: &str,
) -> String {
    if let (Some(start), Some(end_start)) = (
        existing.find(HIGHLIGHTS_START_MARKER),
        existing.find(HIGHLIGHTS_END_MARKER),
    ) {
        if end_start >= start {
            let end = end_start + HIGHLIGHTS_END_MARKER.len();
            let mut merged = String::with_capacity(existing.len() + managed_block.len());
            merged.push_str(&existing[..start]);
            merged.push_str(managed_block);
            merged.push_str(&existing[end..]);
            return merged;
        }
    }
    // Preserve existing user content and append managed block cleanly.
    if existing.trim().is_empty() {
        return render_initial_notes_document(item, source_path, managed_block);
    }
    format!("{}\n\n{managed_block}\n", existing.trim_end())
}

// ── Shelves ─────────────────────────────────────────────────────────────────

pub fn list_shelves(db: &CabinetDb, room: Option<&str>) -> CoreResult<Vec<LibraryShelfDto>> {
    let room_norm = room
        .map(str::trim)
        .filter(|r| !is_root_room_token(r))
        .map(normalize_virtual_path);

    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, room_path, name, sort_order, created_at, updated_at
             FROM library_shelves ORDER BY sort_order ASC, name COLLATE NOCASE ASC",
        )?;
        let shelves: Vec<(String, String, String, i64, String, String)> = stmt
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut memberships: HashMap<String, Vec<(String, Option<String>)>> = HashMap::new();
        {
            let mut mstmt = conn.prepare(
                "SELECT si.shelf_id, si.item_id, i.cover_sha256
                 FROM library_shelf_items si
                 JOIN library_items i ON i.id = si.item_id
                 ORDER BY si.added_at DESC",
            )?;
            let rows = mstmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?;
            for (sid, iid, cov) in rows.flatten() {
                memberships.entry(sid).or_default().push((iid, cov));
            }
        }

        Ok(shelves
            .into_iter()
            .filter(|(_, rp, _, _, _, _)| match &room_norm {
                Some(rf) => rp == rf,
                None => true,
            })
            .map(|(id, room_path, name, sort_order, created_at, updated_at)| {
                let members = memberships.remove(&id).unwrap_or_default();
                let item_ids: Vec<String> = members.iter().map(|(iid, _)| iid.clone()).collect();
                let cover_urls: Vec<String> = members
                    .into_iter()
                    .filter_map(|(_, cov)| cov.map(|sha| format!("/api/library/covers/{sha}")))
                    .take(4)
                    .collect();
                LibraryShelfDto {
                    id,
                    room_path,
                    name,
                    sort_order,
                    item_ids,
                    cover_urls,
                    created_at,
                    updated_at,
                }
            })
            .collect())
    })
}

pub fn create_shelf(db: &CabinetDb, room_path: &str, name: &str) -> CoreResult<LibraryShelfDto> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidPath("Shelf name is required".into()));
    }
    let id = Uuid::new_v4().to_string();
    let now = now_iso();
    let room_norm = normalize_virtual_path(room_path);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO library_shelves (id, room_path, name, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0, ?4, ?4)",
            params![id, room_norm, trimmed, now],
        )?;
        Ok(())
    })?;
    Ok(LibraryShelfDto {
        id,
        room_path: room_norm,
        name: trimmed.to_string(),
        sort_order: 0,
        item_ids: Vec::new(),
        cover_urls: Vec::new(),
        created_at: now.clone(),
        updated_at: now,
    })
}

pub fn rename_shelf(db: &CabinetDb, shelf_id: &str, name: &str) -> CoreResult<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidPath("Shelf name is required".into()));
    }
    let now = now_iso();
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE library_shelves SET name = ?2, updated_at = ?3 WHERE id = ?1",
            params![shelf_id, trimmed, now],
        )?;
        Ok(())
    })
}

pub fn delete_shelf(db: &CabinetDb, shelf_id: &str) -> CoreResult<()> {
    db.with_conn(|conn| {
        conn.execute("DELETE FROM library_shelves WHERE id = ?1", params![shelf_id])?;
        Ok(())
    })
}

pub fn set_shelf_membership(
    db: &CabinetDb,
    shelf_id: &str,
    item_id: &str,
    present: bool,
) -> CoreResult<()> {
    let now = now_iso();
    db.with_conn(|conn| {
        if present {
            conn.execute(
                "INSERT OR IGNORE INTO library_shelf_items (shelf_id, item_id, added_at)
                 VALUES (?1, ?2, ?3)",
                params![shelf_id, item_id, now],
            )?;
        } else {
            conn.execute(
                "DELETE FROM library_shelf_items WHERE shelf_id = ?1 AND item_id = ?2",
                params![shelf_id, item_id],
            )?;
        }
        Ok(())
    })
}

// ── Vocabulary (Workbench "Words" tab) ──────────────────────────────────────

pub fn list_vocabulary(db: &CabinetDb, room: Option<&str>) -> CoreResult<Vec<VocabularyEntryDto>> {
    let room_norm = room
        .map(str::trim)
        .filter(|r| !is_root_room_token(r))
        .map(normalize_virtual_path);

    let all = db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT v.id, v.item_id, i.title, i.virtual_path, v.room_path,
                    v.word, v.phonetic, v.definition, v.context_quote, v.cfi, v.created_at
             FROM reading_vocabulary v
             LEFT JOIN library_items i ON i.id = v.item_id
             ORDER BY v.created_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(VocabularyEntryDto {
                id: row.get(0)?,
                item_id: row.get(1)?,
                item_title: row.get(2)?,
                item_virtual_path: row.get(3)?,
                room_path: row.get(4)?,
                word: row.get(5)?,
                phonetic: row.get(6)?,
                definition: row.get(7)?,
                context_quote: row.get(8)?,
                cfi: row.get(9)?,
                created_at: row.get(10)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    Ok(all
        .into_iter()
        .filter(|v| match &room_norm {
            Some(rf) => v.room_path == *rf,
            None => true,
        })
        .collect())
}

pub fn create_vocabulary(
    db: &CabinetDb,
    req: &CreateVocabularyRequest,
) -> CoreResult<VocabularyEntryDto> {
    let word = req.word.trim();
    if word.is_empty() {
        return Err(CoreError::InvalidPath("Word is required".into()));
    }
    let id = Uuid::new_v4().to_string();
    let now = now_iso();
    let room_norm = normalize_virtual_path(&req.room_path);
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO reading_vocabulary (
                id, item_id, room_path, word, phonetic, definition, context_quote, cfi, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                id,
                req.item_id,
                room_norm,
                word,
                req.phonetic,
                req.definition,
                req.context_quote,
                req.cfi,
                now
            ],
        )?;
        Ok(())
    })?;
    list_vocabulary(db, None)?
        .into_iter()
        .find(|v| v.id == id)
        .ok_or_else(|| CoreError::Internal("Failed to load saved vocabulary entry".into()))
}

pub fn delete_vocabulary(db: &CabinetDb, id: &str) -> CoreResult<()> {
    db.with_conn(|conn| {
        conn.execute("DELETE FROM reading_vocabulary WHERE id = ?1", params![id])?;
        Ok(())
    })
}

// ── Saved RSS Articles & EPUB-to-Markdown Conversion ────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRssArticleDto {
    pub item_id: String,
    pub article_id: String,
    pub feed_id: String,
    pub feed_name: String,
    pub room_path: String,
    pub title: String,
    pub author: String,
    pub url: Option<String>,
    pub published_at: Option<String>,
    pub html: String,
    pub text: String,
    pub saved_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRssArticleRequest {
    pub room_path: String,
    pub article_id: String,
    pub feed_id: String,
    pub feed_name: String,
    pub title: String,
    #[serde(default)]
    pub authors: Vec<String>,
    pub url: Option<String>,
    pub published_at: Option<String>,
    #[serde(default)]
    pub html: String,
    #[serde(default)]
    pub text: String,
}

fn slugify_filename(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "article".to_string()
    } else {
        trimmed.to_string()
    }
}

fn rss_article_snapshot_path(data_dir: &Path, room_path: &str, item_id: &str) -> CoreResult<PathBuf> {
    let norm_room = normalize_virtual_path(room_path);
    let dir = if norm_room.is_empty() || norm_room == "__root__" {
        data_dir.join(".cache").join("library").join("articles")
    } else {
        resolve_content_path(data_dir, &norm_room)?
            .join(".agents")
            .join(".runtime")
            .join("library")
            .join("articles")
    };
    Ok(dir.join(format!("{item_id}.json")))
}

pub fn save_rss_article_to_library(
    data_dir: &Path,
    db: &CabinetDb,
    req: &SaveRssArticleRequest,
) -> CoreResult<LibraryItemDto> {
    let norm_room = normalize_virtual_path(&req.room_path);
    let room = if norm_room == "__root__" {
        String::new()
    } else {
        norm_room
    };
    let title = if req.title.trim().is_empty() {
        "Untitled Article".to_string()
    } else {
        req.title.trim().to_string()
    };
    let author = if !req.authors.is_empty() {
        req.authors.join(", ")
    } else {
        req.feed_name.trim().to_string()
    };

    let existing_id: Option<String> = db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT id FROM library_items
                 WHERE kind = 'rss_article' AND room_path = ?1 AND rss_article_id = ?2",
                params![room, req.article_id],
                |row| row.get(0),
            )
            .optional()?)
    })?;

    let item_id = existing_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let now = now_iso();
    let slug = slugify_filename(&title);
    let notes_md_path = if room.is_empty() {
        format!("Reading Notes/{slug}.notes.md")
    } else {
        format!("{room}/Reading Notes/{slug}.notes.md")
    };

    let snapshot = SavedRssArticleDto {
        item_id: item_id.clone(),
        article_id: req.article_id.clone(),
        feed_id: req.feed_id.clone(),
        feed_name: req.feed_name.clone(),
        room_path: room.clone(),
        title: title.clone(),
        author: author.clone(),
        url: req.url.clone(),
        published_at: req.published_at.clone(),
        html: req.html.clone(),
        text: req.text.clone(),
        saved_at: now.clone(),
    };
    let snap_path = rss_article_snapshot_path(data_dir, &room, &item_id)?;
    if let Some(parent) = snap_path.parent() {
        fs::create_dir_all(parent)?;
        let bytes =
            serde_json::to_vec_pretty(&snapshot).map_err(|e| CoreError::Internal(e.to_string()))?;
        let mut tmp = NamedTempFile::new_in(parent)?;
        std::io::Write::write_all(&mut tmp, &bytes)?;
        tmp.persist(&snap_path).map_err(|e| CoreError::Io(e.error))?;
    }

    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO library_items (
                id, kind, room_path, rss_article_id, title, author, published_date,
                notes_md_path, added_at, updated_at
             ) VALUES (?1, 'rss_article', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                author = excluded.author,
                published_date = COALESCE(excluded.published_date, library_items.published_date),
                updated_at = excluded.updated_at",
            params![
                item_id,
                room,
                req.article_id,
                title,
                author,
                req.published_at,
                notes_md_path,
                now
            ],
        )?;
        Ok(())
    })?;

    get_library_item(db, &item_id)?
        .ok_or_else(|| CoreError::Internal("Failed to load saved RSS article item".into()))
}

pub fn get_saved_rss_article(
    data_dir: &Path,
    db: &CabinetDb,
    item_id: &str,
) -> CoreResult<SavedRssArticleDto> {
    let item = get_library_item(db, item_id)?
        .ok_or_else(|| CoreError::NotFound(format!("Library item not found: {item_id}")))?;
    if item.kind != "rss_article" {
        return Err(CoreError::InvalidPath("Item is not a saved RSS article".into()));
    }
    let snap_path = rss_article_snapshot_path(data_dir, &item.room_path, item_id)?;
    if !snap_path.is_file() {
        return Err(CoreError::NotFound("Saved RSS article snapshot missing".into()));
    }
    let raw = fs::read_to_string(&snap_path)?;
    serde_json::from_str(&raw).map_err(|e| CoreError::Internal(e.to_string()))
}

/// Update stored `virtual_path`, `room_path`, and sibling `notes_md_path` when an EPUB/PDF
/// (or a folder containing books) is moved or renamed so reading progress, highlights, and
/// shelf memberships are preserved seamlessly.
pub fn relocate_library_paths(
    data_dir: &Path,
    db: &CabinetDb,
    from_virtual_path: &str,
    to_virtual_path: &str,
) -> CoreResult<usize> {
    let _guard = db.lock_library_mutations();
    let from_norm = normalize_virtual_path(from_virtual_path);
    let to_norm = normalize_virtual_path(to_virtual_path);
    if from_norm.is_empty() || to_norm.is_empty() || from_norm == to_norm {
        return Ok(0);
    }
    let prefix = format!("{from_norm}/");
    let now = now_iso();

    let affected: Vec<(String, String, Option<String>)> = db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, virtual_path, notes_md_path FROM library_items
             WHERE virtual_path = ?1 OR virtual_path LIKE ?2",
        )?;
        let rows = stmt.query_map(params![from_norm, format!("{prefix}%")], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;

    for (id, old_vpath, old_notes) in &affected {
        let new_vpath = if *old_vpath == from_norm {
            to_norm.clone()
        } else if let Some(rest) = old_vpath.strip_prefix(&prefix) {
            format!("{to_norm}/{rest}")
        } else {
            continue;
        };
        let new_room = infer_room_from_virtual_path(&new_vpath);
        let new_notes = sibling_notes_virtual_path(&new_vpath);

        // Move sibling `.notes.md` alongside the book when moving an individual file.
        if *old_vpath == from_norm {
            if let Some(old_n) = old_notes {
                if let (Ok(old_abs), Ok(new_abs)) = (
                    resolve_content_path(data_dir, old_n),
                    resolve_content_path(data_dir, &new_notes),
                ) {
                    if old_abs.is_file() && !new_abs.exists() {
                        if let Some(p) = new_abs.parent() {
                            let _ = fs::create_dir_all(p);
                        }
                        let _ = fs::rename(&old_abs, &new_abs);
                    }
                }
            }
        }

        let _ = db.with_conn(|conn| {
            conn.execute(
                "UPDATE library_items
                 SET virtual_path = ?2, room_path = ?3, notes_md_path = ?4, updated_at = ?5
                 WHERE id = ?1",
                params![id, new_vpath, new_room, new_notes, now],
            )?;
            Ok(())
        });
    }

    Ok(affected.len())
}

/// Convert an EPUB inside `data_dir` into a sibling Markdown document (or `dest_virtual_path`).
pub fn convert_epub_to_markdown_file(
    data_dir: &Path,
    epub_virtual_path: &str,
    dest_virtual_path: Option<&str>,
) -> CoreResult<(String, usize)> {
    let norm_src = normalize_virtual_path(epub_virtual_path);
    let abs_src = resolve_content_path(data_dir, &norm_src)?;
    if !abs_src.is_file() {
        return Err(CoreError::NotFound(format!("EPUB not found: {norm_src}")));
    }
    let extracted = extract_epub_markdown(&abs_src)?;
    let target_vpath = match dest_virtual_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => normalize_virtual_path(custom),
        None => {
            let stem = norm_src
                .strip_suffix(".epub")
                .or_else(|| norm_src.strip_suffix(".EPUB"))
                .unwrap_or(&norm_src);
            format!("{stem}.md")
        }
    };
    let abs_dest = resolve_content_path(data_dir, &target_vpath)?;
    if let Some(parent) = abs_dest.parent() {
        fs::create_dir_all(parent)?;
        let mut tmp = NamedTempFile::new_in(parent)?;
        std::io::Write::write_all(&mut tmp, extracted.markdown.as_bytes())?;
        tmp.persist(&abs_dest).map_err(|e| CoreError::Io(e.error))?;
    }
    Ok((target_vpath, extracted.chapter_count))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryDefinitionDto {
    pub definition: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub example: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryMeaningDto {
    pub part_of_speech: String,
    pub definitions: Vec<DictionaryDefinitionDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryLookupDto {
    pub word: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phonetic: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_url: Option<String>,
    pub meanings: Vec<DictionaryMeaningDto>,
    pub source: String,
}

fn sanitize_lookup_word(raw: &str) -> String {
    raw.trim()
        .trim_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '-')
        .to_lowercase()
}

fn dictionary_cache_path(data_dir: &Path) -> PathBuf {
    data_dir
        .join(".cache")
        .join("library")
        .join("dictionaries")
        .join("en-cache.json")
}

fn read_dictionary_cache(data_dir: &Path) -> HashMap<String, DictionaryLookupDto> {
    let path = dictionary_cache_path(data_dir);
    fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn write_dictionary_cache(
    data_dir: &Path,
    cache: &HashMap<String, DictionaryLookupDto>,
) -> CoreResult<()> {
    let path = dictionary_cache_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        let json = serde_json::to_vec_pretty(cache)
            .map_err(|e| CoreError::Internal(e.to_string()))?;
        let mut tmp = NamedTempFile::new_in(parent)?;
        std::io::Write::write_all(&mut tmp, &json)?;
        tmp.persist(&path).map_err(|e| CoreError::Io(e.error))?;
    }
    Ok(())
}

fn url_encode_word(word: &str) -> String {
    let mut out = String::with_capacity(word.len());
    for b in word.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'\'') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn parse_free_dictionary_response(
    raw_json: &str,
    fallback_word: &str,
) -> Option<DictionaryLookupDto> {
    let entries: serde_json::Value = serde_json::from_str(raw_json).ok()?;
    let arr = entries.as_array()?;
    let first = arr.first()?;
    let word = first
        .get("word")
        .and_then(|v| v.as_str())
        .unwrap_or(fallback_word)
        .to_string();

    let mut phonetic = first
        .get("phonetic")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut audio_url: Option<String> = None;

    if let Some(phonetics) = first.get("phonetics").and_then(|v| v.as_array()) {
        for p in phonetics {
            if phonetic.is_none() {
                if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                    let trimmed = t.trim();
                    if !trimmed.is_empty() {
                        phonetic = Some(trimmed.to_string());
                    }
                }
            }
            if audio_url.is_none() {
                if let Some(a) = p.get("audio").and_then(|v| v.as_str()) {
                    let trimmed = a.trim();
                    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
                        audio_url = Some(trimmed.to_string());
                    }
                }
            }
        }
    }

    let mut meanings = Vec::new();
    if let Some(raw_meanings) = first.get("meanings").and_then(|v| v.as_array()) {
        for m in raw_meanings.iter().take(4) {
            let pos = m
                .get("partOfSpeech")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let mut defs = Vec::new();
            if let Some(raw_defs) = m.get("definitions").and_then(|v| v.as_array()) {
                for d in raw_defs.iter().take(4) {
                    if let Some(def_text) = d.get("definition").and_then(|v| v.as_str()) {
                        let clean = def_text.trim();
                        if !clean.is_empty() {
                            let example = d
                                .get("example")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string);
                            defs.push(DictionaryDefinitionDto {
                                definition: clean.to_string(),
                                example,
                            });
                        }
                    }
                }
            }
            if !defs.is_empty() {
                meanings.push(DictionaryMeaningDto {
                    part_of_speech: pos,
                    definitions: defs,
                });
            }
        }
    }

    if meanings.is_empty() {
        return None;
    }

    Some(DictionaryLookupDto {
        word,
        phonetic,
        audio_url,
        meanings,
        source: "online".to_string(),
    })
}

/// Look up a word from local offline cache first, falling back to Free Dictionary API
/// (cached locally on success) and finally saved `reading_vocabulary`.
pub fn lookup_dictionary_word(
    data_dir: &Path,
    db: &CabinetDb,
    raw_word: &str,
) -> CoreResult<Option<DictionaryLookupDto>> {
    let key = sanitize_lookup_word(raw_word);
    if key.is_empty() || key.len() > 64 {
        return Err(CoreError::InvalidPath("Invalid dictionary lookup word".into()));
    }

    let mut cache = read_dictionary_cache(data_dir);
    if let Some(mut hit) = cache.get(&key).cloned() {
        hit.source = "cache".to_string();
        return Ok(Some(hit));
    }

    let url = format!(
        "https://api.dictionaryapi.dev/api/v2/entries/en/{}",
        url_encode_word(&key)
    );
    if crate::ssrf::resolve_and_validate_public_url(&url).is_ok() {
        let output = std::process::Command::new("/usr/bin/curl")
            .args([
                "-sS",
                "-L",
                "--max-time",
                "10",
                "--connect-timeout",
                "5",
                "--max-redirs",
                "3",
                "--max-filesize",
                "524288",
                "-A",
                "Cabinet-Dictionary/1.0 (+https://runcabinet.com)",
                "-w",
                "\n%{http_code}",
                &url,
            ])
            .output();

        if let Ok(out) = output {
            if out.status.success() {
                let stdout = String::from_utf8_lossy(&out.stdout);
                let (body, code_str) = stdout.rsplit_once('\n').unwrap_or((stdout.as_ref(), "200"));
                let status: u16 = code_str.trim().parse().unwrap_or(0);
                if (200..300).contains(&status) {
                    if let Some(parsed) = parse_free_dictionary_response(body, &key) {
                        let mut to_cache = parsed.clone();
                        to_cache.source = "cache".to_string();
                        cache.insert(key.clone(), to_cache);
                        let _ = write_dictionary_cache(data_dir, &cache);
                        return Ok(Some(parsed));
                    }
                }
            }
        }
    }

    // Offline fallback: check user's own saved reading_vocabulary.
    let saved: Option<(String, Option<String>, Option<String>)> = db.with_conn(|conn| {
        conn.query_row(
            "SELECT word, phonetic, definition
             FROM reading_vocabulary
             WHERE lower(word) = ?1 AND definition IS NOT NULL AND trim(definition) != ''
             ORDER BY created_at DESC LIMIT 1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(CoreError::from)
    })?;

    if let Some((word, phonetic, Some(def))) = saved {
        return Ok(Some(DictionaryLookupDto {
            word,
            phonetic,
            audio_url: None,
            meanings: vec![DictionaryMeaningDto {
                part_of_speech: "saved".to_string(),
                definitions: vec![DictionaryDefinitionDto {
                    definition: def,
                    example: None,
                }],
            }],
            source: "cache".to_string(),
        }));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::TempDir;
    use zip::write::SimpleFileOptions;

    fn write_test_epub(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let file = fs::File::create(path).unwrap();
        let mut zw = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        zw.start_file("META-INF/container.xml", opts).unwrap();
        zw.write_all(
            br#"<container version="1.0"><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>"#,
        )
        .unwrap();
        zw.start_file("content.opf", opts).unwrap();
        zw.write_all(
            br#"<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                <dc:title>Moral Letters</dc:title>
                <dc:creator>Seneca</dc:creator>
            </metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
            <spine><itemref idref="c1"/></spine></package>"#,
        )
        .unwrap();
        zw.start_file("ch1.xhtml", opts).unwrap();
        zw.write_all(b"<html><body><p>Own your time.</p></body></html>")
            .unwrap();
        zw.finish().unwrap();
    }

    #[test]
    fn scan_room_wildcards_do_not_prune_other_rooms() {
        let dir = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("work_")).unwrap();
        fs::create_dir_all(dir.path().join("workX")).unwrap();
        fs::write(dir.path().join("workX/keep.pdf"), b"pdf").unwrap();
        let item = index_file_item(dir.path(), &db, "workX/keep.pdf").unwrap();
        sync_room_library(dir.path(), &db, Some("work_")).unwrap();
        assert!(get_library_item(&db, &item.id).unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn scan_unavailable_link_retains_rows_progress_and_shelves() {
        let dir = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("study/volume")).unwrap();
        fs::write(dir.path().join("study/volume/keep.pdf"), b"pdf").unwrap();
        let item = index_file_item(dir.path(), &db, "study/volume/keep.pdf").unwrap();
        upsert_reading_progress(&db, &item.id, &UpsertProgressRequest {
            cfi: None, fraction: 0.42, chapter_href: None, chapter_title: None,
            current_page: Some(12), total_pages: Some(30),
        }).unwrap();
        let shelf = create_shelf(&db, "study", "Keep").unwrap();
        set_shelf_membership(&db, &shelf.id, &item.id, true).unwrap();
        upsert_annotation(dir.path(), &db, &item.id, &UpsertAnnotationRequest {
            id: None, kind: "highlight".into(), cfi: "page:12".into(),
            chapter_href: None, chapter_title: None, quote: "Keep this annotation".into(),
            note: Some("My note".into()), color: None,
        }).unwrap();
        fs::rename(dir.path().join("study/volume"), dir.path().join(".unavailable")).unwrap();
        std::os::unix::fs::symlink("missing-volume", dir.path().join("study/volume")).unwrap();
        sync_room_library(dir.path(), &db, Some("study")).unwrap();
        let retained = get_library_item(&db, &item.id).unwrap().expect("partial scans must not prune");
        assert_eq!(retained.progress.unwrap().fraction, 0.42);
        assert_eq!(retained.shelf_ids, vec![shelf.id]);
        assert_eq!(retained.annotation_count, 1);
        let reopened = CabinetDb::open(dir.path()).unwrap();
        assert_eq!(get_library_item(&reopened, &item.id).unwrap().unwrap().annotation_count, 1);
    }

    #[test]
    fn scan_injected_directory_and_entry_failures_disable_pruning() {
        for entry_error in [false, true] {
            let dir = TempDir::new().unwrap();
            let db = CabinetDb::open(dir.path()).unwrap();
            fs::create_dir_all(dir.path().join("room/volume")).unwrap();
            fs::write(dir.path().join("room/volume/book.pdf"), b"pdf").unwrap();
            let item = index_file_item(dir.path(), &db, "room/volume/book.pdf").unwrap();
            fs::remove_file(dir.path().join("room/volume/book.pdf")).unwrap();
            let scan = sync_room_library_with_reader(dir.path(), &db, Some("room"), &|path| {
                if path.ends_with("volume") {
                    let error = std::io::Error::new(std::io::ErrorKind::Interrupted, "injected interrupted read");
                    if entry_error { Ok(vec![Err(error)]) } else { Err(error) }
                } else { read_directory(path) }
            }).unwrap();
            assert!(!scan.complete);
            assert_eq!(scan.failed_paths, vec!["room/volume"]);
            assert_eq!(scan.pruned, 0);
            assert!(get_library_item(&db, &item.id).unwrap().is_some());
            let complete = sync_room_library(dir.path(), &db, Some("room")).unwrap();
            assert!(complete.complete);
            assert_eq!(complete.pruned, 1);
        }
    }

    #[test]
    fn scan_revalidates_missing_files_and_new_rows_before_pruning() {
        let dir = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("room")).unwrap();
        let file = dir.path().join("room/book.pdf");
        fs::write(&file, b"pdf").unwrap();
        let item = index_file_item(dir.path(), &db, "room/book.pdf").unwrap();
        fs::remove_file(&file).unwrap();
        let scan = sync_room_library_with_reader(dir.path(), &db, Some("room"), &|path| {
            let entries = read_directory(path)?;
            // Appears after read_dir's snapshot, like an import from another process.
            fs::write(&file, b"reimported")?;
            Ok(entries)
        }).unwrap();
        assert!(scan.complete);
        assert_eq!(scan.pruned, 0);
        assert!(get_library_item(&db, &item.id).unwrap().is_some());
    }

    #[test]
    fn scan_reports_item_errors_without_pruning() {
        let dir = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("room/a")).unwrap();
        fs::create_dir_all(dir.path().join("room/z")).unwrap();
        let file = dir.path().join("room/a/book.pdf");
        fs::write(&file, b"pdf").unwrap();
        let item = index_file_item(dir.path(), &db, "room/a/book.pdf").unwrap();
        let scan = sync_room_library_with_reader(dir.path(), &db, Some("room"), &|path| {
            let mut entries = read_directory(path)?;
            entries.sort_by_key(|entry| entry.as_ref().unwrap().file_name());
            if path.ends_with("z") { fs::remove_file(&file)?; }
            Ok(entries)
        }).unwrap();
        assert!(!scan.complete);
        assert_eq!(scan.item_errors.len(), 1);
        assert_eq!(scan.item_errors[0].path, "room/a/book.pdf");
        assert!(get_library_item(&db, &item.id).unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn scan_stops_link_cycles_and_preserves_path_policy_exclusions() {
        let dir = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        fs::create_dir_all(dir.path().join("room/.hidden")).unwrap();
        fs::write(dir.path().join("room/visible.pdf"), b"pdf").unwrap();
        fs::write(dir.path().join("room/.hidden/hidden.pdf"), b"pdf").unwrap();
        fs::write(outside.path().join("outside.pdf"), b"pdf").unwrap();
        std::os::unix::fs::symlink(".", dir.path().join("room/cycle")).unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("room/external")).unwrap();
        let scan = sync_room_library(dir.path(), &db, Some("room")).unwrap();
        assert!(scan.complete);
        assert_eq!(scan.indexed, 1);
    }

    #[test]
    fn scan_root_and_subroom_operations_are_serialized() {
        use std::sync::{Arc, Barrier, mpsc};
        use std::time::Duration;
        let dir = TempDir::new().unwrap();
        fs::create_dir_all(dir.path().join("room")).unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        std::thread::scope(|scope| {
            let first = scope.spawn(|| sync_room_library_with_reader(dir.path(), &db, None, &|path| {
                if path.file_name() == dir.path().file_name() {
                    entered.wait();
                    release.wait();
                }
                read_directory(path)
            }));
            entered.wait();
            let (sent, received) = mpsc::channel();
            let root = dir.path();
            let database = &db;
            let second = scope.spawn(move || {
                let result = sync_room_library(root, database, Some("room"));
                sent.send(()).unwrap();
                result
            });
            assert!(received.recv_timeout(Duration::from_millis(30)).is_err());
            release.wait();
            assert!(first.join().unwrap().unwrap().complete);
            assert!(second.join().unwrap().unwrap().complete);
        });
    }

    #[test]
    fn indexes_room_and_syncs_sibling_markdown_preserving_user_prose() {
        let dir = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        let epub_path = dir.path().join("study/books/seneca.epub");
        write_test_epub(&epub_path);

        let count = sync_room_library(dir.path(), &db, Some("study")).unwrap();
        assert_eq!(count.indexed, 1);
        assert!(count.complete);

        let items = list_library_items(
            &db,
            &LibraryListQuery {
                room: Some("study".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "Moral Letters");
        assert_eq!(items[0].author, "Seneca");
        let item_id = items[0].id.clone();

        // Save progress
        upsert_reading_progress(
            &db,
            &item_id,
            &UpsertProgressRequest {
                cfi: Some("epubcfi(/6/2!/4/2/1:0)".into()),
                fraction: 0.42,
                chapter_href: Some("ch1.xhtml".into()),
                chapter_title: Some("Letter I".into()),
                current_page: Some(12),
                total_pages: Some(30),
            },
        )
        .unwrap();

        // Add highlight -> auto-creates sibling `study/books/seneca.notes.md`
        upsert_annotation(
            dir.path(),
            &db,
            &item_id,
            &UpsertAnnotationRequest {
                id: None,
                kind: "highlight".into(),
                cfi: "epubcfi(/6/2!/4/2/1:0,/4/2/1:14)".into(),
                chapter_href: Some("ch1.xhtml".into()),
                chapter_title: Some("Letter I".into()),
                quote: "Own your time.".into(),
                note: Some("Key Stoic discipline.".into()),
                color: Some("green".into()),
            },
        )
        .unwrap();

        let notes_file = dir.path().join("study/books/seneca.notes.md");
        assert!(notes_file.is_file());
        let first_md = fs::read_to_string(&notes_file).unwrap();
        assert!(first_md.contains("Own your time."));
        assert!(first_md.contains("cabinet-read://study/books/seneca.epub#epubcfi(/6/2!/4/2/1:0,/4/2/1:14)"));
        assert!(first_md.contains("Key Stoic discipline."));

        // User appends their own wiki-linked reflection outside markers; re-sync must preserve it!
        fs::write(&notes_file, format!("{first_md}\nMy reflection linking [[Daily Habits]].\n")).unwrap();
        upsert_annotation(
            dir.path(),
            &db,
            &item_id,
            &UpsertAnnotationRequest {
                id: None,
                kind: "bookmark".into(),
                cfi: "epubcfi(/6/2!/4/4)".into(),
                chapter_href: Some("ch1.xhtml".into()),
                chapter_title: Some("Letter I".into()),
                quote: String::new(),
                note: None,
                color: None,
            },
        )
        .unwrap();

        let updated_md = fs::read_to_string(&notes_file).unwrap();
        assert!(updated_md.contains("My reflection linking [[Daily Habits]]."));
        assert!(updated_md.contains("`bookmark`"));

        // Shelf & Vocabulary round-trip
        let shelf = create_shelf(&db, "study", "Stoicism").unwrap();
        set_shelf_membership(&db, &shelf.id, &item_id, true).unwrap();
        let shelves = list_shelves(&db, Some("study")).unwrap();
        assert_eq!(shelves[0].item_ids, vec![item_id.clone()]);

        let vocab = create_vocabulary(
            &db,
            &CreateVocabularyRequest {
                item_id: Some(item_id.clone()),
                room_path: "study".into(),
                word: "ataraxia".into(),
                phonetic: None,
                definition: Some("Lucid equanimity".into()),
                context_quote: Some("Own your time.".into()),
                cfi: None,
            },
        )
        .unwrap();
        assert_eq!(vocab.word, "ataraxia");
        assert_eq!(list_vocabulary(&db, Some("study")).unwrap().len(), 1);

        // Save RSS article snapshot to Library & read back
        let saved_rss = save_rss_article_to_library(
            dir.path(),
            &db,
            &SaveRssArticleRequest {
                room_path: "study".into(),
                article_id: "art-42".into(),
                feed_id: "feed-1".into(),
                feed_name: "Daily Stoic".into(),
                title: "On Shortness of Life".into(),
                authors: vec!["Seneca".into()],
                url: Some("https://example.com/shortness".into()),
                published_at: Some("2026-12-01T00:00:00Z".into()),
                html: "<p>It is not that we have a short time to live.</p>".into(),
                text: "It is not that we have a short time to live.".into(),
            },
        )
        .unwrap();
        assert_eq!(saved_rss.kind, "rss_article");
        let snap = get_saved_rss_article(dir.path(), &db, &saved_rss.id).unwrap();
        assert!(snap.html.contains("short time to live"));

        // Convert EPUB to sibling Markdown file
        let (md_vpath, ch_count) =
            convert_epub_to_markdown_file(dir.path(), "study/books/seneca.epub", None).unwrap();
        assert_eq!(md_vpath, "study/books/seneca.md");
        assert_eq!(ch_count, 1);
        let md_body = fs::read_to_string(dir.path().join("study/books/seneca.md")).unwrap();
        assert!(md_body.contains("Own your time."));
    }

    #[test]
    fn hydrate_items_scopes_queries_to_returned_ids_across_chunks() {
        let dir = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        let now = Utc::now().to_rfc3339();
        let shelf = create_shelf(&db, "room-a", "Favorites").unwrap();

        // Seed 550 items in room-a (> 500 chunk boundary) and 50 items in room-b.
        db.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            for i in 0..550 {
                let id = format!("item-a-{i:04}");
                tx.execute(
                    "INSERT INTO library_items (id, kind, room_path, virtual_path, title, author, status, favorite, tags_json, added_at, updated_at)
                     VALUES (?1, 'epub', 'room-a', ?2, ?3, 'Author', 'unread', 0, '[]', ?4, ?4)",
                    params![id, format!("room-a/book-{i}.epub"), format!("Book A {i}"), now],
                )?;
                if i == 0 || i == 549 {
                    tx.execute(
                        "INSERT INTO reading_progress (item_id, cfi, fraction, updated_at) VALUES (?1, 'cfi-a', 0.42, ?2)",
                        params![id, now],
                    )?;
                    tx.execute(
                        "INSERT INTO library_shelf_items (shelf_id, item_id, added_at) VALUES (?1, ?2, ?3)",
                        params![shelf.id, id, now],
                    )?;
                    tx.execute(
                        "INSERT INTO reading_annotations (id, item_id, kind, cfi, quote, created_at, updated_at)
                         VALUES (?1, ?2, 'highlight', 'cfi-a', 'quote', ?3, ?3)",
                        params![format!("ann-{i}"), id, now],
                    )?;
                }
            }
            for i in 0..50 {
                let id = format!("item-b-{i:04}");
                tx.execute(
                    "INSERT INTO library_items (id, kind, room_path, virtual_path, title, author, status, favorite, tags_json, added_at, updated_at)
                     VALUES (?1, 'epub', 'room-b', ?2, ?3, 'Author', 'unread', 0, '[]', ?4, ?4)",
                    params![id, format!("room-b/book-{i}.epub"), format!("Book B {i}"), now],
                )?;
                tx.execute(
                    "INSERT INTO reading_progress (item_id, cfi, fraction, updated_at) VALUES (?1, 'cfi-b', 0.9, ?2)",
                    params![id, now],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .unwrap();

        let room_a_items = list_library_items(
            &db,
            &LibraryListQuery {
                room: Some("room-a".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(room_a_items.len(), 550);
        let first = room_a_items.iter().find(|x| x.id == "item-a-0000").unwrap();
        let last = room_a_items.iter().find(|x| x.id == "item-a-0549").unwrap();
        assert_eq!(first.progress.as_ref().unwrap().fraction, 0.42);
        assert_eq!(first.shelf_ids, vec![shelf.id.clone()]);
        assert_eq!(first.annotation_count, 1);
        assert_eq!(last.progress.as_ref().unwrap().fraction, 0.42);
        assert_eq!(last.shelf_ids, vec![shelf.id.clone()]);
        assert_eq!(last.annotation_count, 1);

        // Verify query plan uses primary-key/index lookup for reading_progress IN (...)
        let plan: Vec<String> = db
            .with_conn(|conn| {
                let mut stmt = conn.prepare(
                    "EXPLAIN QUERY PLAN SELECT item_id, cfi FROM reading_progress WHERE item_id IN (?1, ?2)",
                )?;
                let rows = stmt.query_map(params!["item-a-0000", "item-a-0549"], |r| {
                    r.get::<_, String>(3)
                })?;
                Ok(rows.flatten().collect())
            })
            .unwrap();
        assert!(
            plan.iter().any(|p| p.contains("SEARCH reading_progress")),
            "expected indexed SEARCH plan, got {plan:?}"
        );
    }

    #[test]
    fn delete_library_item_removes_file_db_rows_and_unused_cover_while_keeping_notes() {
        let dir = TempDir::new().unwrap();
        let db = CabinetDb::open(dir.path()).unwrap();
        let pdf_path = dir.path().join("study/books/guide.pdf");
        fs::create_dir_all(pdf_path.parent().unwrap()).unwrap();
        fs::write(&pdf_path, b"%PDF-1.4\n%fake\n").unwrap();

        let indexed = index_file_item(dir.path(), &db, "study/books/guide.pdf").unwrap();
        assert!(indexed.cover_url.is_none());

        // Attach a generated SVG cover and verify MIME sniffing + persistence
        let svg_cover = b"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 400 600\"><rect width=\"400\" height=\"600\" fill=\"#223344\"/></svg>";
        let with_cover =
            set_library_item_cover(dir.path(), &db, &indexed.id, svg_cover, "image/svg+xml")
                .unwrap();
        let cover_url = with_cover.cover_url.as_deref().unwrap();
        let sha = cover_url.strip_prefix("/api/library/covers/").unwrap();
        let (cover_bytes, mime) = read_cached_cover_with_mime(dir.path(), sha).unwrap();
        assert_eq!(mime, "image/svg+xml");
        assert_eq!(cover_bytes, svg_cover);

        // Add reading progress, annotation (creating sibling .notes.md), and shelf membership
        upsert_reading_progress(
            &db,
            &indexed.id,
            &UpsertProgressRequest {
                cfi: Some("page:2".into()),
                fraction: 0.25,
                chapter_href: None,
                chapter_title: None,
                current_page: Some(2),
                total_pages: Some(8),
            },
        )
        .unwrap();
        upsert_annotation(
            dir.path(),
            &db,
            &indexed.id,
            &UpsertAnnotationRequest {
                id: None,
                kind: "highlight".into(),
                cfi: "page:2".into(),
                chapter_href: None,
                chapter_title: Some("Intro".into()),
                quote: "Key idea".into(),
                note: None,
                color: Some("yellow".into()),
            },
        )
        .unwrap();
        let shelf = create_shelf(&db, "study", "AI").unwrap();
        set_shelf_membership(&db, &shelf.id, &indexed.id, true).unwrap();
        let notes_file = dir.path().join("study/books/guide.notes.md");
        assert!(notes_file.is_file());

        // Permanently delete the ebook from Library
        let deleted = delete_library_item(dir.path(), &db, &indexed.id).unwrap();
        assert_eq!(deleted.id, indexed.id);
        assert_eq!(deleted.virtual_path.as_deref(), Some("study/books/guide.pdf"));
        assert!(!pdf_path.exists(), "underlying PDF must be deleted from disk");
        assert!(notes_file.is_file(), "user's sibling .notes.md must be preserved");
        assert!(get_library_item(&db, &indexed.id).unwrap().is_none());
        assert!(read_cached_cover_with_mime(dir.path(), sha).is_err(), "unused cover must be cleaned up");
        assert!(list_annotations(&db, Some(&indexed.id), None, None).unwrap().is_empty());
        assert!(list_shelves(&db, Some("study")).unwrap()[0].item_ids.is_empty());

        // Re-sync must NOT bring the deleted ebook back
        let outcome = sync_room_library(dir.path(), &db, Some("study")).unwrap();
        assert_eq!(outcome.indexed, 0);
        assert!(list_library_items(&db, &LibraryListQuery::default()).unwrap().is_empty());

        // Saved RSS article deletion cleans up its snapshot file too
        let saved_rss = save_rss_article_to_library(
            dir.path(),
            &db,
            &SaveRssArticleRequest {
                room_path: "study".into(),
                article_id: "art-del-1".into(),
                feed_id: "feed-1".into(),
                feed_name: "News".into(),
                title: "Delete Me".into(),
                authors: vec![],
                url: None,
                published_at: None,
                html: "<p>Body</p>".into(),
                text: "Body".into(),
            },
        )
        .unwrap();
        let snap_path = rss_article_snapshot_path(dir.path(), "study", &saved_rss.id).unwrap();
        assert!(snap_path.is_file());
        delete_library_item(dir.path(), &db, &saved_rss.id).unwrap();
        assert!(!snap_path.exists());
        assert!(get_library_item(&db, &saved_rss.id).unwrap().is_none());
    }
}
