import { NextResponse } from "next/server";
import { getRustCoreUrl } from "@/lib/core/client";
import { getRustCoreClient } from "@/lib/core/server";

export async function GET() {
  const url = getRustCoreUrl();
  if (!url) {
    return NextResponse.json({
      configured: false,
      status: "disabled",
    });
  }

  try {
    const client = await getRustCoreClient(3_000);
    if (!client) {
      return NextResponse.json({ configured: false, status: "disabled" });
    }
    const [health, system] = await Promise.all([
      client.health(),
      client.systemInfo(),
    ]);
    return NextResponse.json({
      configured: true,
      status: health.status,
      url,
      health,
      system,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      {
        configured: true,
        status: "unreachable",
        url,
        error: message,
      },
      { status: 503 },
    );
  }
}
