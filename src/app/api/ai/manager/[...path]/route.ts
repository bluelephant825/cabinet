import { NextResponse } from "next/server";
import { getOrCreateDaemonToken } from "@/lib/agents/daemon-auth";
import { getRustCoreUrl } from "@/lib/core/client";
import { handleLocalAiManagerFallback } from "@/lib/ai-manager/local-fallback";

async function dispatch(
  req: Request,
  ctx: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path: segments } = await ctx.params;
  const url = new URL(req.url);
  const method = req.method.toUpperCase();

  let rawBody: string | undefined;
  let parsedBody: Record<string, unknown> | null = null;
  if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
    rawBody = await req.text();
    if (rawBody.trim()) {
      try {
        parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        parsedBody = null;
      }
    }
  }

  // Rust-first Strangler-Fig proxy when `CABINET_RUST_CORE_URL` is configured.
  const rustCoreUrl = getRustCoreUrl();
  if (rustCoreUrl) {
    try {
      const token = await getOrCreateDaemonToken();
      const targetPath = `/v1/ai/${segments.map(encodeURIComponent).join("/")}${url.search}`;
      const res = await fetch(`${rustCoreUrl}${targetPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(rawBody ? { "Content-Type": "application/json" } : {}),
        },
        body: rawBody,
        cache: "no-store",
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      return new NextResponse(text, {
        status: res.status,
        headers: { "Content-Type": res.headers.get("content-type") || "application/json" },
      });
    } catch {
      // Fall through to local TS fallback if cabinetd is not running
    }
  }

  try {
    const out = await handleLocalAiManagerFallback(
      method,
      segments,
      url.searchParams,
      parsedBody,
    );
    return NextResponse.json(out.data, { status: out.status });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export const GET = dispatch;
export const POST = dispatch;
export const PUT = dispatch;
export const DELETE = dispatch;
