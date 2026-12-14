import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type HistoryRow = {
  id: number;
  url: string;
  title: string;
  favicon_url: string | null;
  room_path: string;
  visit_count: number;
  first_visited_at: string;
  last_visited_at: string;
};

function mapRow(r: HistoryRow) {
  return {
    id: r.id,
    url: r.url,
    title: r.title,
    ...(r.favicon_url ? { faviconUrl: r.favicon_url } : {}),
    roomPath: r.room_path,
    visitCount: r.visit_count,
    firstVisitedAt: r.first_visited_at,
    lastVisitedAt: r.last_visited_at,
  };
}

export async function GET(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const db = getDb();
    const q = request.nextUrl.searchParams.get("q")?.trim() || "";
    const room = request.nextUrl.searchParams.get("room")?.trim() || "";
    const rawLimit = Number.parseInt(request.nextUrl.searchParams.get("limit") || "50", 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, rawLimit)) : 50;

    let rows: HistoryRow[];
    if (q && room) {
      const pattern = `%${q.toLowerCase()}%`;
      rows = db
        .prepare(
          `SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
           FROM browser_history
           WHERE (room_path = ? OR room_path = '')
             AND (lower(url) LIKE ? OR lower(title) LIKE ?)
           ORDER BY last_visited_at DESC, visit_count DESC
           LIMIT ?`,
        )
        .all(room, pattern, pattern, limit) as HistoryRow[];
    } else if (q) {
      const pattern = `%${q.toLowerCase()}%`;
      rows = db
        .prepare(
          `SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
           FROM browser_history
           WHERE lower(url) LIKE ? OR lower(title) LIKE ?
           ORDER BY last_visited_at DESC, visit_count DESC
           LIMIT ?`,
        )
        .all(pattern, pattern, limit) as HistoryRow[];
    } else if (room) {
      rows = db
        .prepare(
          `SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
           FROM browser_history
           WHERE room_path = ? OR room_path = ''
           ORDER BY last_visited_at DESC, visit_count DESC
           LIMIT ?`,
        )
        .all(room, limit) as HistoryRow[];
    } else {
      rows = db
        .prepare(
          `SELECT id, url, title, favicon_url, room_path, visit_count, first_visited_at, last_visited_at
           FROM browser_history
           ORDER BY last_visited_at DESC, visit_count DESC
           LIMIT ?`,
        )
        .all(limit) as HistoryRow[];
    }

    return NextResponse.json({ entries: rows.map(mapRow) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load browser history";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const payload = (await request.json()) as {
      url?: string;
      title?: string;
      room?: string;
    };
    const url = typeof payload.url === "string" ? payload.url.trim() : "";
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      return NextResponse.json({ ok: true });
    }
    const title = typeof payload.title === "string" ? payload.title.trim() : "";
    const room = typeof payload.room === "string" ? payload.room.trim() : "";
    const db = getDb();
    db.prepare(
      `INSERT INTO browser_history (url, title, room_path, visit_count, first_visited_at, last_visited_at)
       VALUES (?, ?, ?, 1, datetime('now'), datetime('now'))
       ON CONFLICT(url) DO UPDATE SET
         title = CASE WHEN excluded.title != '' THEN excluded.title ELSE browser_history.title END,
         room_path = CASE WHEN excluded.room_path != '' THEN excluded.room_path ELSE browser_history.room_path END,
         visit_count = browser_history.visit_count + 1,
         last_visited_at = datetime('now')`,
    ).run(url, title, room);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to record browser history";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const db = getDb();
    const url = request.nextUrl.searchParams.get("url")?.trim() || "";
    const idRaw = request.nextUrl.searchParams.get("id");
    const id = idRaw ? Number.parseInt(idRaw, 10) : NaN;
    let info: { changes: number };
    if (Number.isFinite(id)) {
      info = db.prepare("DELETE FROM browser_history WHERE id = ?").run(id);
    } else if (url) {
      info = db.prepare("DELETE FROM browser_history WHERE url = ?").run(url);
    } else {
      info = db.prepare("DELETE FROM browser_history").run();
    }
    return NextResponse.json({ ok: true, deleted: info.changes });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to delete browser history";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
