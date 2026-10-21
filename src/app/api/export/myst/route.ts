import { NextRequest, NextResponse } from "next/server";

import { requireApiAuth } from "@/lib/auth/request-gate";
import {
  BoundedBodyError, CHART_JSON_MAX_BYTES, readBoundedJson,
} from "@/lib/documents/bounded-json";
import { runDocumentExport } from "@/lib/documents/export-runner";
import { documentsDaemonFetch } from "@/lib/documents/client";

export const runtime = "nodejs";

async function runExport(body: Record<string, unknown>, signal: AbortSignal) {
  return runDocumentExport(body, signal, { fetch: documentsDaemonFetch });
}

export async function GET(req: NextRequest) {
  const denied = await requireApiAuth(req);
  if (denied) return denied;
  const url = new URL(req.url);
  const body: Record<string, unknown> = {
    documentPath: url.searchParams.get("path") ?? "",
    format: url.searchParams.get("format") ?? "docx",
    paperSize: url.searchParams.get("paperSize") ?? "a4",
    orientation: url.searchParams.get("orientation") ?? "auto",
  };
  const bundle = url.searchParams.get("bundle");
  if (bundle === "1" || bundle === "true") body.bundle = true;
  const tables = url.searchParams.get("includeChartDataTables");
  if (tables === "1" || tables === "true") body.includeChartDataTables = true;
  return runExport(body, req.signal);
}

export async function POST(req: NextRequest) {
  const denied = await requireApiAuth(req);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await readBoundedJson(req, CHART_JSON_MAX_BYTES);
  } catch (err) {
    const status = err instanceof BoundedBodyError ? err.status : 400;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid request body" },
      { status },
    );
  }
  const request = body as Record<string, unknown>;
  if (typeof request.documentPath !== "string" && typeof request.path === "string") {
    request.documentPath = request.path;
  }
  if (request.paperSize === undefined) request.paperSize = "a4";
  if (request.orientation === undefined) request.orientation = "auto";
  return runExport(request, req.signal);
}
