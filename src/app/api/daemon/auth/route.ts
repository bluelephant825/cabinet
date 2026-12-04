import { NextResponse, type NextRequest } from "next/server";
import { getOrCreateDaemonToken } from "@/lib/agents/daemon-auth";
import { getRustCoreUrl } from "@/lib/core/client";
import { getPublicDaemonWsOriginForRequest } from "@/lib/runtime/runtime-config";

export async function GET(request: NextRequest) {
  const token = await getOrCreateDaemonToken();
  const rustUrl =
    process.env.CABINET_RUST_CORE_PTY_WS === "1" ? getRustCoreUrl() : null;
  const wsOrigin = rustUrl
    ? rustUrl.replace(/^http/i, "ws")
    : getPublicDaemonWsOriginForRequest(request);
  return NextResponse.json({
    token,
    wsOrigin,
  });
}
