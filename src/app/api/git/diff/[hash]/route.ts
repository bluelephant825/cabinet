import { NextRequest, NextResponse } from "next/server";
import { getDiff } from "@/lib/git/git-service";
import { getRustCoreClient } from "@/lib/core/server";

type RouteParams = { params: Promise<{ hash: string }> };

export async function GET(_req: NextRequest, { params }: RouteParams) {
  try {
    const { hash } = await params;
    const core = await getRustCoreClient();
    if (core) {
      try {
        const res = await core.gitDiff(hash);
        return NextResponse.json({ diff: res.diff });
      } catch {
        // Fall through to legacy git-service during rollout.
      }
    }
    const diff = await getDiff(hash);
    return NextResponse.json({ diff });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
