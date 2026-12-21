import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { resolveBrowserRoom, roomSessionsPath } from "@/lib/browser/room-storage";
import { buildSnapshotPreview, readSessionsDiskState } from "@/lib/browser/session-snapshots";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handlePreview(
  request: NextRequest,
  id: string,
  roomParam: string | null,
  openUrls: string[],
) {
  const room = resolveBrowserRoom(roomParam);
  const disk = await readSessionsDiskState(roomSessionsPath(room));
  if (disk.kind === "missing") {
    return NextResponse.json({ error: "Snapshot not found", code: "not_found" }, { status: 404 });
  }
  if (disk.kind === "corrupted") {
    return NextResponse.json(
      {
        error: "Session snapshots file is corrupted; explicit recovery required",
        code: "corrupted_sessions",
        corrupted: true,
        recoveryAvailable: true,
      },
      { status: 409 },
    );
  }
  const snap = disk.store.snapshots.find((s) => s.id === id);
  if (!snap) {
    return NextResponse.json({ error: "Snapshot not found", code: "not_found" }, { status: 404 });
  }
  const expMs = Date.parse(snap.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= Date.now()) {
    return NextResponse.json({ error: "Snapshot has expired", code: "expired" }, { status: 404 });
  }
  return NextResponse.json(buildSnapshotPreview(snap, openUrls));
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  const { id } = await context.params;
  return handlePreview(request, id, request.nextUrl.searchParams.get("room"), []);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  const { id } = await context.params;
  const body = (await request.json().catch(() => ({}))) as { openUrls?: unknown; room?: unknown };
  const roomParam =
    request.nextUrl.searchParams.get("room") ?? (typeof body.room === "string" ? body.room : null);
  const openUrls = Array.isArray(body.openUrls)
    ? body.openUrls.filter((u): u is string => typeof u === "string")
    : [];
  return handlePreview(request, id, roomParam, openUrls);
}
