CREATE TABLE IF NOT EXISTS browser_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  favicon_url TEXT,
  room_path TEXT NOT NULL DEFAULT '',
  visit_count INTEGER NOT NULL DEFAULT 1,
  first_visited_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_visited_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_browser_history_last_visited
  ON browser_history (last_visited_at DESC);

CREATE INDEX IF NOT EXISTS idx_browser_history_room_last_visited
  ON browser_history (room_path, last_visited_at DESC);
