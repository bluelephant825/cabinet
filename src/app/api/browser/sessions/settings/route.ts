import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { sessionSettingsPath } from "@/lib/browser/room-storage";
import {
  clampSessionSettings,
  readSessionSettingsFile,
  writeAtomicJsonFile,
  type ResearchSessionSettings,
} from "@/lib/browser/session-snapshots";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  const settings = await readSessionSettingsFile(sessionSettingsPath());
  return NextResponse.json(settings);
}

export async function POST(request: NextRequest) {
  const denied = await requireApiAuth(request);
  if (denied) return denied;
  try {
    const patch = (await request.json()) as Partial<ResearchSessionSettings>;
    const filePath = sessionSettingsPath();
    const current = await readSessionSettingsFile(filePath);
    const merged = clampSessionSettings({
      ...current,
      ...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
      ...(typeof patch.autoSnapshotsEnabled === "boolean"
        ? { autoSnapshotsEnabled: patch.autoSnapshotsEnabled }
        : {}),
      ...(typeof patch.graphIngestionEnabled === "boolean"
        ? { graphIngestionEnabled: patch.graphIngestionEnabled }
        : {}),
      ...(typeof patch.maxSnapshotsPerRoom === "number"
        ? { maxSnapshotsPerRoom: patch.maxSnapshotsPerRoom }
        : {}),
      ...(typeof patch.retentionDays === "number" ? { retentionDays: patch.retentionDays } : {}),
    });
    await writeAtomicJsonFile(filePath, merged, 64 * 1024);
    return NextResponse.json(merged);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to save session settings";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
