use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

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
];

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
        })
    }

    pub fn open_in_memory() -> CoreResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        configure_and_migrate(&mut conn)?;
        Ok(Self {
            path: PathBuf::from(":memory:"),
            conn: Arc::new(Mutex::new(conn)),
        })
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
        assert_eq!(st1.schema_version, 7);
        assert_eq!(st1.applied_versions, vec![1, 2, 3, 4, 5, 6, 7]);
        assert_eq!(st1.journal_mode.to_lowercase(), "wal");
        assert!(st1.table_count >= 6);

        // Re-opening is completely idempotent.
        let db2 = CabinetDb::open(tmp.path()).unwrap();
        let st2 = db2.status().unwrap();
        assert_eq!(st2.schema_version, 7);
        assert_eq!(st2.applied_versions, vec![1, 2, 3, 4, 5, 6, 7]);
    }
}
