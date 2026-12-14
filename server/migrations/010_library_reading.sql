-- Virtual Library, EPUB/PDF reading progress, annotations, shelves, and vocabulary.
CREATE TABLE IF NOT EXISTS library_items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('epub', 'pdf', 'rss_article')),
    room_path TEXT NOT NULL,
    virtual_path TEXT,
    rss_article_id TEXT,
    content_sha256 TEXT,
    file_size INTEGER,
    file_mtime INTEGER,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    description TEXT,
    publisher TEXT,
    published_date TEXT,
    language TEXT,
    isbn TEXT,
    series TEXT,
    series_index REAL,
    cover_sha256 TEXT,
    cover_mime TEXT,
    toc_json TEXT,
    status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'reading', 'finished')),
    favorite INTEGER NOT NULL DEFAULT 0,
    rating INTEGER,
    tags_json TEXT NOT NULL DEFAULT '[]',
    notes_md_path TEXT,
    added_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_opened_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_library_items_virtual_path
    ON library_items(virtual_path)
    WHERE virtual_path IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_library_items_room_kind
    ON library_items(room_path, kind);

CREATE INDEX IF NOT EXISTS idx_library_items_last_opened
    ON library_items(room_path, last_opened_at DESC);

CREATE TABLE IF NOT EXISTS reading_progress (
    item_id TEXT PRIMARY KEY REFERENCES library_items(id) ON DELETE CASCADE,
    cfi TEXT,
    fraction REAL NOT NULL DEFAULT 0,
    chapter_href TEXT,
    chapter_title TEXT,
    current_page INTEGER,
    total_pages INTEGER,
    locations_blob BLOB,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reading_annotations (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('highlight', 'note', 'bookmark')),
    cfi TEXT NOT NULL,
    chapter_href TEXT,
    chapter_title TEXT,
    quote TEXT NOT NULL DEFAULT '',
    note TEXT,
    color TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_reading_annotations_item
    ON reading_annotations(item_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS library_shelves (
    id TEXT PRIMARY KEY,
    room_path TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_library_shelves_room
    ON library_shelves(room_path, sort_order);

CREATE TABLE IF NOT EXISTS library_shelf_items (
    shelf_id TEXT NOT NULL REFERENCES library_shelves(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
    added_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (shelf_id, item_id)
);

CREATE TABLE IF NOT EXISTS reading_vocabulary (
    id TEXT PRIMARY KEY,
    item_id TEXT REFERENCES library_items(id) ON DELETE SET NULL,
    room_path TEXT NOT NULL,
    word TEXT NOT NULL,
    phonetic TEXT,
    definition TEXT,
    context_quote TEXT,
    cfi TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_reading_vocabulary_room
    ON reading_vocabulary(room_path, created_at DESC);
