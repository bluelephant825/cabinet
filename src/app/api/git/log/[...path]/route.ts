import { NextRequest, NextResponse } from "next/server";
import { getPageHistory } from "@/lib/git/git-service";
import { getRustCoreClient } from "@/lib/core/server";

type RouteParams = { params: Promise<{ path: string[] }> };

export async function GET(_req: NextRequest, { params }: RouteParams) {
  try {
    const { path: segments } = await params;
    const virtualPath = segments.join("/");
    const core = await getRustCoreClient();
    if (core) {
      try {
        const commits = await core.gitLog({ path: virtualPath, limit: 50 });
        return NextResponse.json(commits);
      } catch {
        // Fall through to legacy git-service during rollout.
      }
    }
    const history = await getPageHistory(virtualPath);
    return NextResponse.json(history);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
