import { NextRequest, NextResponse } from "next/server";
import { manualCommit, getStatus } from "@/lib/git/git-service";
import { getRustCoreClient } from "@/lib/core/server";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const message = body.message || "Manual commit from KB";
    const core = await getRustCoreClient();
    if (core) {
      try {
        const res = await core.gitCommit({ message });
        return NextResponse.json({ ok: true, committed: !res.nothingToCommit });
      } catch {
        // Fall through to legacy git-service during rollout.
      }
    }
    const committed = await manualCommit(message);
    return NextResponse.json({ ok: true, committed });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function GET() {
  try {
    const status = await getStatus();
    return NextResponse.json(status);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
