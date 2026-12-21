import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { resolveBrowserRoom, roomSessionsPath, sessionSettingsPath } from "@/lib/browser/room-storage";
import {
  SESSIONS_SCHEMA_VERSION,
  pruneAndSanitizeSnapshots,
  readSessionSettingsFile,
  readSessionsDiskState,
  writeAtomicJsonFile,
} from "@/lib/browser/session-snapshots";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const room = resolveBrowserRoom(request.nextUrl.searchParams.get("room"));
    const settings = await readSessionSettingsFile(sessionSettingsPath());
    const filePath = roomSessionsPath(room);
    const disk = await readSessionsDiskState(filePath);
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
    const remaining = disk.store.snapshots.filter((s) => s.id !== id);
    if (remaining.length === disk.store.snapshots.length) {
      return NextResponse.json({ error: "Snapshot not found", code: "not_found" }, { status: 404 });
    }
    const pruned = pruneAndSanitizeSnapshots(remaining, Date.now(), settings.maxSnapshotsPerRoom);
    await writeAtomicJsonFile(filePath, { version: SESSIONS_SCHEMA_VERSION, snapshots: pruned });
    return NextResponse.json({ ok: true, snapshots: pruned });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to delete session snapshot";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
