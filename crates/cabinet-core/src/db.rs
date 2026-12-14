use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::CoreResult;

const EMBEDDED_MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../../../server/migrations/001_initial.sql")),
    (2, include_str!("../../../server/migrations/002_google_drive_mounts.sql")),
    (3, include_str!("../../../server/migrations/003_gmail_credentials.sql")),
    (4, include_str!("../../../server/migrations/004_drop_google_drive_mounts.sql")),
    (5, include_str!("../../../server/migrations/005_llm_wiki_queue.sql")),
    (6, include_str!("../../../server/migrations/006_llm_wiki_agent_ops.sql")),
    (7, include_str!("../../../server/migrations/007_llm_wiki_graph_op.sql")),
    (8, include_str!("../../../server/migrations/008_browser_history.sql")),
    (9, include_str!("../../../server/migrations/009_ai_manager.sql")),
    (10, include_str!("../../../server/migrations/010_library_reading.sql")),
    (11, include_str!("../../../server/migrations/011_opds_catalogs.sql")),
    (12, include_str!("../../../server/migrations/012_analysis_workspace.sql")),
];

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BrowserHistoryEntry {
    pub id: i64,
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub favicon_url: Option<String>,
    pub room_path: String,
    pub visit_count: i64,
    pub first_visited_at: String,
    pub last_visited_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DbStatus {
    pub path: String,
    pub journal_mode: String,
    pub schema_version: i64,
    pub applied_versions: Vec<i64>,
    pub table_count: usize,
}

#[derive(Clone)]
pub struct CabinetDb {
    path: PathBuf,
    conn: Arc<Mutex<Connection>>,
    library_mutations: Arc<Mutex<()>>,
}

impl CabinetDb {
    /// Open `<data_dir>/.cabinet.db`, enable WAL + foreign keys + busy timeout,
    /// and apply all pending Cabinet SQL migrations using the same `schema_version`
    /// bookkeeping table as `src/lib/system/sql-migrations.ts`.
    pub fn open(data_dir: &Path) -> CoreResult<Self> {
        fs::create_dir_all(data_dir)?;
        let db_path = data_dir.join(".cabinet.db");
        let mut conn = Connection::open(&db_path)?;
        configure_and_migrate(&mut conn)?;
        Ok(Self {
            path: db_path,
            conn: Arc::new(Mutex::new(conn)),
            library_mutations: Arc::new(Mutex::new(())),
        })
    }

    pub fn open_in_memory() -> CoreResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        configure_and_migrate(&mut conn)?;
        Ok(Self {
            path: PathBuf::from(":memory:"),
            conn: Arc::new(Mutex::new(conn)),
            library_mutations: Arc::new(Mutex::new(())),
        })
    }

    // All room scans share this lock, including root/subroom overlaps and
    // single-item imports. It is independent of the short SQLite connection lock.
    pub(crate) fn lock_library_mutations(&self) -> MutexGuard<'_, ()> {
        self.library_mutations.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn with_conn<F, T>(&self, f: F) -> CoreResult<T>
    where
        F: FnOnce(&Connection) -> CoreResult<T>,
    {
        let conn = self.conn.lock().unwrap();
        f(&conn)
    }

    pub fn status(&self) -> CoreResult<DbStatus> {
        let conn = self.conn.lock().unwrap();
        let journal_mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
        let mut stmt = conn.prepare("SELECT version FROM schema_version ORDER BY version ASC")?;
        let applied_versions: Vec<i64> = stmt
            .query_map([], |r| r.get::<_, i64>(0))?
            .filter_map(Result::ok)
            .collect();
        let schema_version = applied_versions.last().copied().unwrap_or(0);
        let table_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )?;
        Ok(DbStatus {
            path: self.path.display().to_string(),
            journal_mode,
            schema_version,
            applied_versions,
            table_count: table_count.max(0) as usize,
        })
    }

    pub fn record_browser_history(
        &self,
        url: &str,
        title: &str,
        room_path: Option<&str>,
    ) -> CoreResult<()> {
        let trimmed_url = url.trim();
        if !trimmed_url.starts_with("http://") && !trimmed_url.starts_with("https://") {
            return Ok(());
        }
        let trimmed_title = title.trim();
        let room = room_path.map(str::trim).unwrap_or("");
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO browser_history (url, title, room_path, visit_count, first_visited_at, last_visited_at)
             VALUES (?1, ?2, ?3, 1, datetime('now'), datetime('now'))
             ON CONFLICT(url) DO UPDATE SET
               title = CASE WHEN excluded.title != '' THEN excluded.title ELSE browser_history.title END,
               room_path = CASE WHEN excluded.room_path != '' THEN excluded.room_path ELSE browser_history.room_path END,
               visit_count = browser_history.visit_count + 1,
               last_visited_at = datetime('now')",
            params![trimmed_url, trimmed_title, room],
        )?;
        Ok(())
    }

    pub fn update_browser_history_title(&self, url: &str, title: &str) -> CoreResult<()> {
        let trimmed_url = url.trim();
        let trimmed_title = title.trim();
        if trimmed_title.is_empty()
            || (!trimmed_url.starts_with("http://") && !trimmed_url.starts_with("https://"))
        {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE browser_history SET title = ?2 WHERE url = ?1",
            params![trimmed_url, trimmed_title],
        )?;
        Ok(())
    }

    pub fn list_browser_history(
        &self,
        query: Option<&str>,
        room_path: Option<&str>,
        limit: usize,
    ) -> CoreResult<Vec<BrowserHistoryEntry>> {
        let capped = limit.clamp(1, 500) as i64;
        let q = query.map(str::trim).filter(|s| !s.is_empty());
        let room = room_path.map(str::trim).filter(|s| !s.is_empty());
        let conn = self.conn.lock().unwrap();

        let mut rows = Vec::new();
        match (q, room) {
            (Some(q_str), Some(r_str)) => {
                let pattern = format!("%{}%", q_str.to_lowercase());
                let mut stmt = conn.prepare(
                    "SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
                     FROM browser_history
                     WHERE (room_path = ?1 OR room_path = '')
                       AND (lower(url) LIKE ?2 OR lower(title) LIKE ?2)
                     ORDER BY last_visited_at DESC, visit_count DESC
                     LIMIT ?3",
                )?;
                let iter = stmt.query_map(params![r_str, pattern, capped], map_history_row)?;
                for row in iter.flatten() {
                    rows.push(row);
                }
            }
            (Some(q_str), None) => {
                let pattern = format!("%{}%", q_str.to_lowercase());
                let mut stmt = conn.prepare(
                    "SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
                     FROM browser_history
                     WHERE lower(url) LIKE ?1 OR lower(title) LIKE ?1
                     ORDER BY last_visited_at DESC, visit_count DESC
                     LIMIT ?2",
                )?;
                let iter = stmt.query_map(params![pattern, capped], map_history_row)?;
                for row in iter.flatten() {
                    rows.push(row);
                }
            }
            (None, Some(r_str)) => {
                let mut stmt = conn.prepare(
                    "SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
                     FROM browser_history
                     WHERE room_path = ?1 OR room_path = ''
                     ORDER BY last_visited_at DESC, visit_count DESC
                     LIMIT ?2",
                )?;
                let iter = stmt.query_map(params![r_str, capped], map_history_row)?;
                for row in iter.flatten() {
                    rows.push(row);
                }
            }
            (None, None) => {
                let mut stmt = conn.prepare(
                    "SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
                     FROM browser_history
                     ORDER BY last_visited_at DESC, visit_count DESC
                     LIMIT ?1",
                )?;
                let iter = stmt.query_map(params![capped], map_history_row)?;
                for row in iter.flatten() {
                    rows.push(row);
                }
            }
        }
        Ok(rows)
    }

    pub fn delete_browser_history(&self, url: Option<&str>, id: Option<i64>) -> CoreResult<usize> {
        let conn = self.conn.lock().unwrap();
        let deleted = if let Some(entry_id) = id {
            conn.execute("DELETE FROM browser_history WHERE id = ?1", params![entry_id])?
        } else if let Some(u) = url.map(str::trim).filter(|s| !s.is_empty()) {
            conn.execute("DELETE FROM browser_history WHERE url = ?1", params![u])?
        } else {
            conn.execute("DELETE FROM browser_history", [])?
        };
        Ok(deleted)
    }
}

fn map_history_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<BrowserHistoryEntry> {
    Ok(BrowserHistoryEntry {
        id: r.get(0)?,
        url: r.get(1)?,
        title: r.get(2)?,
        favicon_url: r.get(3)?,
        room_path: r.get(4)?,
        visit_count: r.get(5)?,
        first_visited_at: r.get(6)?,
        last_visited_at: r.get(7)?,
    })
}

fn configure_and_migrate(conn: &mut Connection) -> CoreResult<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS schema_version (
             version INTEGER PRIMARY KEY,
             applied_at TEXT NOT NULL DEFAULT (datetime('now'))
         );",
    )?;

    let applied: HashSet<i64> = {
        let mut stmt = conn.prepare("SELECT version FROM schema_version ORDER BY version")?;
        stmt.query_map([], |r| r.get::<_, i64>(0))?
            .filter_map(Result::ok)
            .collect()
    };

    for &(version, sql) in EMBEDDED_MIGRATIONS {
        if applied.contains(&version) {
            continue;
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let already: Option<i64> = tx
            .query_row(
                "SELECT version FROM schema_version WHERE version = ?1",
                params![version],
                |r| r.get(0),
            )
            .optional()?;
        if already.is_none() {
            tx.execute_batch(sql)?;
            tx.execute(
                "INSERT INTO schema_version (version, applied_at) VALUES (?1, datetime('now'))",
                params![version],
            )?;
        }
        tx.commit()?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn applies_all_embedded_migrations_idempotently() {
        let tmp = TempDir::new().unwrap();
        let db1 = CabinetDb::open(tmp.path()).unwrap();
        let st1 = db1.status().unwrap();
        assert_eq!(st1.schema_version, 12);
        assert_eq!(st1.applied_versions, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        assert_eq!(st1.journal_mode.to_lowercase(), "wal");
        assert!(st1.table_count >= 22);

        // Re-opening is completely idempotent.
        let db2 = CabinetDb::open(tmp.path()).unwrap();
        let st2 = db2.status().unwrap();
        assert_eq!(st2.schema_version, 12);
        assert_eq!(st2.applied_versions, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    }

    #[test]
    fn records_searches_and_deletes_browser_history() {
        let db = CabinetDb::open_in_memory().unwrap();
        db.record_browser_history("https://example.com/docs", "Example Docs", Some("work"))
            .unwrap();
        db.record_browser_history("https://example.com/docs", "", Some("work"))
            .unwrap();
        db.record_browser_history("https://rust-lang.org", "Rust", Some("personal"))
            .unwrap();
        db.update_browser_history_title("https://rust-lang.org", "Rust Programming Language")
            .unwrap();

        let all = db.list_browser_history(None, None, 50).unwrap();
        assert_eq!(all.len(), 2);
        let docs = all.iter().find(|e| e.url == "https://example.com/docs").unwrap();
        assert_eq!(docs.visit_count, 2);
        assert_eq!(docs.title, "Example Docs");

        let filtered = db.list_browser_history(Some("programming"), None, 50).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].url, "https://rust-lang.org");

        db.delete_browser_history(Some("https://rust-lang.org"), None).unwrap();
        assert_eq!(db.list_browser_history(None, None, 50).unwrap().len(), 1);
    }
}
