import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getDb } from "@/lib/db";
import {
  addOpdsCatalogNode,
  browseOpdsFeedNode,
  createShelfNode,
  deleteAnnotationNode,
  deleteLibraryItemNode,
  deleteOpdsCatalogNode,
  downloadOpdsEpubNode,
  getLibraryItemNode,
  getSavedRssArticleNode,
  indexFileItemNode,
  listAnnotationsNode,
  listLibraryItemsNode,
  listOpdsCatalogsNode,
  listShelvesNode,
  listVocabularyNode,
  lookupDictionaryWordNode,
  readCachedCoverWithMimeNode,
  saveRssArticleNode,
  syncAnnotationsToMarkdownNode,
  syncRoomLibraryNode,
  updateLibraryItemNode,
  upsertAnnotationNode,
  upsertProgressNode,
} from "@/lib/library/server-store";
import { resolveLibraryItemCoverNode } from "@/lib/library/cover-resolver";

type RouteCtx = { params: Promise<{ slug?: string[] }> };

function errJson(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function GET(req: NextRequest, { params }: RouteCtx) {
  try {
    const segs = (await params).slug ?? [];
    const sp = req.nextUrl.searchParams;

    // GET /api/library
    if (segs.length === 0) {
      const room = sp.get("room") ?? undefined;
      const sync = sp.get("sync");
      if (sync === null || sync === "1" || sync === "true") {
        await syncRoomLibraryNode(room);
      }
      const favParam = sp.get("favorite");
      const favorite =
        favParam === "1" || favParam === "true"
          ? true
          : favParam === "0" || favParam === "false"
            ? false
            : undefined;
      const items = listLibraryItemsNode({
        room,
        kind: sp.get("kind") ?? undefined,
        status: sp.get("status") ?? undefined,
        favorite,
        shelfId: sp.get("shelfId") ?? undefined,
        q: sp.get("q") ?? undefined,
      });
      const shelves = listShelvesNode(room);
      return NextResponse.json({ items, shelves });
    }

    // GET /api/library/covers/:sha
    if (segs[0] === "covers" && segs[1]) {
      const cover = readCachedCoverWithMimeNode(segs[1]);
      if (!cover) return errJson("Cover not found", 404);
      const headers: Record<string, string> = {
        "Content-Type": cover.mime,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      };
      if (cover.mime === "image/svg+xml") {
        headers["Content-Security-Policy"] = "sandbox";
      }
      return new NextResponse(new Uint8Array(cover.bytes), {
        status: 200,
        headers,
      });
    }

    // GET /api/library/items/by-path?path=...
    if (segs[0] === "items" && segs[1] === "by-path") {
      const p = sp.get("path") || "";
      if (!p) return errJson("Missing path");
      const item = await indexFileItemNode(p);
      return NextResponse.json({ item });
    }

    // GET /api/library/items/:id
    if (segs[0] === "items" && segs[1] && segs.length === 2) {
      const item = getLibraryItemNode(segs[1]);
      if (!item) return errJson("Item not found", 404);
      return NextResponse.json({ item });
    }

    // GET /api/library/items/:id/locations
    if (segs[0] === "items" && segs[1] && segs[2] === "locations") {
      const db = getDb();
      const row = db
        .prepare("SELECT locations_blob FROM reading_progress WHERE item_id = ?")
        .get(segs[1]) as { locations_blob: Buffer | null } | undefined;
      if (!row?.locations_blob) return new NextResponse(null, { status: 204 });
      return new NextResponse(new Uint8Array(row.locations_blob), {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    }

    // GET /api/library/items/:id/annotations
    if (segs[0] === "items" && segs[1] && segs[2] === "annotations") {
      return NextResponse.json({ annotations: listAnnotationsNode({ itemId: segs[1] }) });
    }

    // GET /api/library/annotations
    if (segs[0] === "annotations") {
      return NextResponse.json({
        annotations: listAnnotationsNode({
          room: sp.get("room") ?? undefined,
          kind: sp.get("kind") ?? undefined,
          itemId: sp.get("itemId") ?? undefined,
        }),
      });
    }

    // GET /api/library/shelves
    if (segs[0] === "shelves") {
      return NextResponse.json({ shelves: listShelvesNode(sp.get("room") ?? undefined) });
    }

    // GET /api/library/vocabulary
    if (segs[0] === "vocabulary") {
      return NextResponse.json({ words: listVocabularyNode(sp.get("room") ?? undefined) });
    }

    // GET /api/library/dictionary?word=...
    if (segs[0] === "dictionary") {
      const word = sp.get("word") || "";
      if (!word.trim()) return errJson("Missing word");
      const entry = await lookupDictionaryWordNode(word);
      return NextResponse.json({ entry });
    }

    // GET /api/library/opds/catalogs
    if (segs[0] === "opds" && segs[1] === "catalogs") {
      return NextResponse.json({ catalogs: listOpdsCatalogsNode() });
    }

    // GET /api/library/opds/browse?url=...
    if (segs[0] === "opds" && segs[1] === "browse") {
      const url = sp.get("url") || "";
      if (!url.trim()) return errJson("Missing url");
      const feed = await browseOpdsFeedNode(url);
      return NextResponse.json({ feed });
    }

    // GET /api/library/rss-articles/:id
    if (segs[0] === "rss-articles" && segs[1]) {
      const article = getSavedRssArticleNode(segs[1]);
      if (!article) return errJson("Saved RSS article not found", 404);
      return NextResponse.json({ article });
    }

    return errJson("Not found", 404);
  } catch (e) {
    return errJson(e instanceof Error ? e.message : "Library request failed", 500);
  }
}

export async function POST(req: NextRequest, { params }: RouteCtx) {
  try {
    const segs = (await params).slug ?? [];
    const body = await req.json().catch(() => ({}));

    if (segs[0] === "index") {
      if (body.path) {
        const item = await indexFileItemNode(String(body.path));
        return NextResponse.json({ item });
      }
      const indexed = await syncRoomLibraryNode(body.room ? String(body.room) : undefined);
      return NextResponse.json({ indexed });
    }

    if (segs[0] === "items" && segs[1] && segs[2] === "annotations") {
      const annotation = upsertAnnotationNode(segs[1], body);
      return NextResponse.json({ annotation });
    }

    if (segs[0] === "items" && segs[1] && segs[2] === "export-notes") {
      const notesPath = syncAnnotationsToMarkdownNode(segs[1]);
      return NextResponse.json({ ok: true, notesPath });
    }

    if (segs[0] === "items" && segs[1] && segs[2] === "resolve-cover") {
      const outcome = await resolveLibraryItemCoverNode(segs[1]);
      return NextResponse.json(outcome);
    }

    if (segs[0] === "shelves") {
      const shelf = createShelfNode(String(body.roomPath || ""), String(body.name || ""));
      return NextResponse.json({ shelf });
    }

    if (segs[0] === "opds" && segs[1] === "catalogs") {
      const catalog = addOpdsCatalogNode(
        String(body.name || ""),
        String(body.url || ""),
        body.description ? String(body.description) : undefined
      );
      return NextResponse.json({ catalog });
    }

    if (segs[0] === "opds" && segs[1] === "download") {
      const item = await downloadOpdsEpubNode(
        String(body.url || ""),
        String(body.title || "Untitled Book"),
        body.roomPath ? String(body.roomPath) : undefined
      );
      return NextResponse.json({ item });
    }

    if (segs[0] === "rss-articles") {
      const item = saveRssArticleNode(body);
      return NextResponse.json({ item });
    }

    if (segs[0] === "vocabulary") {
      const db = getDb();
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO reading_vocabulary (id, item_id, room_path, word, phonetic, definition, context_quote, cfi, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        id,
        body.itemId ?? null,
        String(body.roomPath || ""),
        String(body.word || "").trim(),
        body.phonetic ?? null,
        body.definition ?? null,
        body.contextQuote ?? null,
        body.cfi ?? null,
        now
      );
      const word = listVocabularyNode().find((w) => w.id === id);
      return NextResponse.json({ word });
    }

    return errJson("Not found", 404);
  } catch (e) {
    return errJson(e instanceof Error ? e.message : "Library request failed", 500);
  }
}

export async function PUT(req: NextRequest, { params }: RouteCtx) {
  try {
    const segs = (await params).slug ?? [];

    if (segs[0] === "items" && segs[1] && segs[2] === "progress") {
      const body = await req.json();
      const progress = upsertProgressNode(segs[1], body);
      return NextResponse.json({ progress });
    }

    if (segs[0] === "items" && segs[1] && segs[2] === "locations") {
      const arrBuf = await req.arrayBuffer();
      const db = getDb();
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO reading_progress (item_id, fraction, locations_blob, updated_at)
         VALUES (?, 0, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET locations_blob = excluded.locations_blob, updated_at = excluded.updated_at`
      ).run(segs[1], Buffer.from(arrBuf), now);
      return new NextResponse(null, { status: 204 });
    }

    if (segs[0] === "shelves" && segs[1] && segs[2] === "items") {
      const body = await req.json();
      const db = getDb();
      if (body.present) {
        db.prepare(
          "INSERT OR IGNORE INTO library_shelf_items (shelf_id, item_id, added_at) VALUES (?, ?, ?)"
        ).run(segs[1], String(body.itemId), new Date().toISOString());
      } else {
        db.prepare("DELETE FROM library_shelf_items WHERE shelf_id = ? AND item_id = ?").run(
          segs[1],
          String(body.itemId)
        );
      }
      return NextResponse.json({ ok: true });
    }

    return errJson("Not found", 404);
  } catch (e) {
    return errJson(e instanceof Error ? e.message : "Library request failed", 500);
  }
}

export async function PATCH(req: NextRequest, { params }: RouteCtx) {
  try {
    const segs = (await params).slug ?? [];
    const body = await req.json();

    if (segs[0] === "items" && segs[1]) {
      const item = updateLibraryItemNode(segs[1], body);
      return NextResponse.json({ item });
    }

    if (segs[0] === "shelves" && segs[1]) {
      const db = getDb();
      db.prepare("UPDATE library_shelves SET name = ?, updated_at = ? WHERE id = ?").run(
        String(body.name || "").trim(),
        new Date().toISOString(),
        segs[1]
      );
      return NextResponse.json({ ok: true });
    }

    return errJson("Not found", 404);
  } catch (e) {
    return errJson(e instanceof Error ? e.message : "Library request failed", 500);
  }
}

export async function DELETE(_req: NextRequest, { params }: RouteCtx) {
  try {
    const segs = (await params).slug ?? [];

    if (segs[0] === "items" && segs[1] && segs.length === 2) {
      const deleted = deleteLibraryItemNode(segs[1]);
      if (!deleted) return errJson("Item not found", 404);
      return NextResponse.json({ ok: true, ...deleted });
    }

    if (segs[0] === "items" && segs[1] && segs[2] === "annotations" && segs[3]) {
      deleteAnnotationNode(segs[1], segs[3]);
      return NextResponse.json({ ok: true });
    }

    if (segs[0] === "shelves" && segs[1]) {
      const db = getDb();
      db.prepare("DELETE FROM library_shelves WHERE id = ?").run(segs[1]);
      return NextResponse.json({ ok: true });
    }

    if (segs[0] === "opds" && segs[1] === "catalogs" && segs[2]) {
      deleteOpdsCatalogNode(segs[2]);
      return NextResponse.json({ ok: true });
    }

    if (segs[0] === "vocabulary" && segs[1]) {
      const db = getDb();
      db.prepare("DELETE FROM reading_vocabulary WHERE id = ?").run(segs[1]);
      return NextResponse.json({ ok: true });
    }

    return errJson("Not found", 404);
  } catch (e) {
    return errJson(e instanceof Error ? e.message : "Library request failed", 500);
  }
}
