---
name: reading-research
description: >-
  Synthesize knowledge from a Cabinet room's ebooks (EPUB), PDFs, saved RSS
  articles, highlights, notes, and vocabulary. Use whenever the user asks to
  review their reading notes, compare highlights across books and articles,
  search inside an EPUB, convert an EPUB to Markdown, or write a cited
  literature review linking back to exact book passages.
---

# Cabinet Reading & Literature Research

Use this workflow when answering questions grounded in a user's Cabinet Library
(`.epub` books, `.pdf` papers, saved RSS articles, sibling `<book>.notes.md`
files, and Workbench highlights/vocabulary).

## Data Sources

1. **Sibling reading notes on disk**:
   - Every annotated EPUB automatically syncs its highlights, notes, and
     bookmarks to a sibling `<book-stem>.notes.md` file in the same folder
     (and saved RSS articles sync to `<room>/Reading Notes/<slug>.notes.md`).
   - Always check existing `*.notes.md` files in the room first — they contain
     both user-written reflections (`[[wiki-links]]`) and the managed highlight
     block with exact `cabinet-read://` CFI links.
2. **Cabinet Library & EPUB HTTP APIs** (when querying across the room):
   - `GET /api/library?room=<room>` — lists all indexed EPUBs, PDFs, saved RSS
     articles, reading progress, tags, and shelves.
   - `GET /api/library/annotations?room=<room>&kind=highlight` — retrieves all
     cross-book highlights, attached notes, quotes, and CFIs.
   - `GET /api/library/vocabulary?room=<room>` — retrieves saved vocabulary
     words and source quotes.
   - `GET /api/ebooks/search?path=<virtual-path>&q=<query>` — fast native Rust
     full-text search across an EPUB's chapters.
   - `POST /api/ebooks/convert-markdown` (`{ "path": "<epub-path>" }`) — converts
     an EPUB into a chaptered Markdown document in the room when full-book
     reading or LLM Wiki ingestion is needed.

## Citation & Linking Rules

- **Preserve passage provenance**: Whenever citing a highlight from a book, keep
  its exact `cabinet-read://<virtual-path>#<cfi>` link so clicking it in Cabinet
  jumps directly back to the original passage in the EPUB reader.
- **Keep user edits intact**: Never overwrite content outside
  `<!-- cabinet:highlights:start -->` and `<!-- cabinet:highlights:end -->` in a
  `<book>.notes.md` file; add synthesis sections below or in a dedicated
  research note linked with `[[...]]`.
- **Separate source quotes from interpretation**: Quote the book/article
  verbatim in blockquotes (`> ...`) and clearly attribute book title, author,
  and chapter before adding cross-source synthesis.
