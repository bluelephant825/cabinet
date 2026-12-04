import { NextRequest, NextResponse } from "next/server";
import { buildTree } from "@/lib/storage/tree-builder";
import { ensureDataDir } from "@/lib/storage/fs-operations";
import { staleProcessResponse } from "@/lib/api/stale-process-response";
import { getOrCreateDaemonToken } from "@/lib/agents/daemon-auth";
import { CabinetCoreClient, getRustCoreUrl } from "@/lib/core/client";

export async function GET(request: NextRequest) {
  try {
    await ensureDataDir();
    const showHidden = request.nextUrl.searchParams.get("showHidden") === "1";
    const fresh = request.nextUrl.searchParams.get("fresh") === "1";

    // Strangler-Fig Phase 1B: when CABINET_RUST_CORE_URL is set, serve the
    // sidebar tree from `cabinetd` (FSEvents-invalidated in-process cache)
    // and fall back cleanly to the legacy Node tree builder if unreachable.
    const rustCoreUrl = getRustCoreUrl();
    if (rustCoreUrl) {
      try {
        const token = await getOrCreateDaemonToken();
        const client = new CabinetCoreClient({
          baseUrl: rustCoreUrl,
          token,
          timeoutMs: 5_000,
        });
        const tree = await client.tree({ showHidden, fresh });
        return NextResponse.json(tree);
      } catch {
        // Fall through to legacy tree builder during rollout.
      }
    }

    const tree = await buildTree(showHidden, fresh);
    return NextResponse.json(tree);
  } catch (error) {
    const stale = staleProcessResponse(error);
    if (stale) return stale;
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
