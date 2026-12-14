-- Phase 7: OPDS catalogs for 1-click public-domain and self-hosted book discovery
CREATE TABLE IF NOT EXISTS opds_catalogs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  description TEXT,
  kind TEXT NOT NULL DEFAULT 'custom',
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO opds_catalogs (id, name, url, description, kind, created_at)
VALUES
  (
    'builtin-standard-ebooks-new',
    'Standard Ebooks · New',
    'https://standardebooks.org/feeds/opds/new-releases',
    'Recently produced public domain editions with crisp typography.',
    'builtin',
    '2026-01-01T00:00:00Z'
  ),
  (
    'builtin-standard-ebooks',
    'Standard Ebooks',
    'https://standardebooks.org/feeds/opds',
    'Browse Standard Ebooks by subject, collection, or author.',
    'builtin',
    '2026-01-01T00:00:00Z'
  ),
  (
    'builtin-gutenberg',
    'Project Gutenberg',
    'https://m.gutenberg.org/ebooks.opds/',
    'Public domain catalog from Project Gutenberg.',
    'builtin',
    '2026-01-01T00:00:00Z'
  );
