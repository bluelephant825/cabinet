import fs from "fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { resolveBrowserRoom, roomSessionsPath, sessionSettingsPath } from "@/lib/browser/room-storage";
import {
  SESSIONS_SCHEMA_VERSION,
  buildSanitizedSnapshot,
  pruneAndSanitizeSnapshots,
  readSessionSettingsFile,
  readSessionsDiskState,
  writeAtomicJsonFile,
  type CreateSessionSnapshotInput,
} from "@/lib/browser/session-snapshots";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  const room = resolveBrowserRoom(request.nextUrl.searchParams.get("room"));
  const settings = await readSessionSettingsFile(sessionSettingsPath());
  const state = await readSessionsDiskState(roomSessionsPath(room));
  if (state.kind === "missing") return NextResponse.json({ snapshots: [] });
  if (state.kind === "corrupted") {
    return NextResponse.json({
      snapshots: [],
      corrupted: true,
      recoveryAvailable: true,
      error: "Session snapshots file is corrupted; explicit recovery required before saving",
    });
  }
  const snapshots = pruneAndSanitizeSnapshots(
    state.store.snapshots,
    Date.now(),
    settings.maxSnapshotsPerRoom,
  );
  return NextResponse.json({ snapshots });
}

export async function POST(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const settings = await readSessionSettingsFile(sessionSettingsPath());
    if (!settings.enabled) {
      return NextResponse.json(
        {
          error: "Research session snapshots are disabled in Settings",
          code: "session_snapshots_disabled",
        },
        { status: 403 },
      );
    }
    const body = (await request.json()) as CreateSessionSnapshotInput;
    const roomParam = request.nextUrl.searchParams.get("room") ?? body.room ?? null;
    const recoverParam = request.nextUrl.searchParams.get("recover");
    const recover = recoverParam === "1" || recoverParam === "true";
    const room = resolveBrowserRoom(roomParam);
    const nowMs = Date.now();
    const built = buildSanitizedSnapshot(room.roomKey, body, settings, nowMs);
    if (!built.ok) {
      return NextResponse.json({ error: built.error, code: built.code }, { status: 400 });
    }
    const filePath = roomSessionsPath(room);
    const disk = await readSessionsDiskState(filePath);
    let existing = disk.kind === "valid" ? disk.store.snapshots : [];
    if (disk.kind === "corrupted") {
      if (!recover) {
        return NextResponse.json(
          {
            error: "Session snapshots file is corrupted; explicit recovery required before saving",
            code: "corrupted_sessions",
            corrupted: true,
            recoveryAvailable: true,
          },
          { status: 409 },
        );
      }
      if (disk.raw) {
        await fs.writeFile(`${filePath}.corrupt-${nowMs}`, disk.raw, "utf-8").catch(() => {});
      }
      existing = [];
    }
    const pruned = pruneAndSanitizeSnapshots(
      [built.snapshot, ...existing],
      nowMs,
      settings.maxSnapshotsPerRoom,
    );
    await writeAtomicJsonFile(filePath, { version: SESSIONS_SCHEMA_VERSION, snapshots: pruned });
    return NextResponse.json({
      ok: true,
      snapshot: built.snapshot,
      excludedCount: built.excludedCount,
      snapshots: pruned,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save session snapshot";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  const recoverParam = request.nextUrl.searchParams.get("recover");
  const allParam = request.nextUrl.searchParams.get("all");
  const recover = recoverParam === "1" || recoverParam === "true";
  const clearAll = allParam === "1" || allParam === "true";
  if (!recover && !clearAll) {
    return NextResponse.json({ error: "Specify all=1 or recover=1" }, { status: 400 });
  }
  try {
    const room = resolveBrowserRoom(request.nextUrl.searchParams.get("room"));
    const filePath = roomSessionsPath(room);
    const disk = await readSessionsDiskState(filePath);
    if (disk.kind === "corrupted" && recover && disk.raw) {
      await fs.writeFile(`${filePath}.corrupt-${Date.now()}`, disk.raw, "utf-8").catch(() => {});
    }
    await writeAtomicJsonFile(filePath, { version: SESSIONS_SCHEMA_VERSION, snapshots: [] });
    return NextResponse.json({ ok: true, snapshots: [] });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to clear session snapshots";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
