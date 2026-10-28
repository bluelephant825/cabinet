import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth/request-gate";
import { documentsDaemonFetch } from "@/lib/documents/client";
import { authorizeDocumentPath } from "@/lib/documents/policy";
import { DocumentError } from "@/lib/documents/errors";
import { readWithRevision } from "../../../../../server/documents/persistence";
import { invalidateTreeCache } from "@/lib/storage/tree-builder";
import { recordMutation } from "@/lib/history/engine";
import type { JobInfo } from "@/lib/documents/types";

export const runtime = "nodejs";
// Streaming binary bodies (PUT /api/documents/save) must not be buffered.
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ op: string[] }> };

async function proxyJson(res: Response): Promise<NextResponse> {
  const text = await res.text();
  return new NextResponse(text, {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
  });
}

function recordDocMutation(op: "write" | "create", virtualPath: string | undefined): void {
  if (!virtualPath) return;
  invalidateTreeCache();
  void recordMutation({ op, virtualPath, message: `${op === "create" ? "Create" : "Update"} ${virtualPath}` });
}

async function forwardJson(op: string, req: NextRequest): Promise<NextResponse> {
  const body = await req.text();
  return proxyJson(
    await documentsDaemonFetch(`/documents/${op}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
  );
}

const CHART_MAX_BODY_BYTES = 8 * 1024 * 1024;

function cappedChartBody(
  body: ReadableStream<Uint8Array> | null,
  onExceeded: () => void,
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > CHART_MAX_BODY_BYTES) {
          onExceeded();
          controller.error(new Error(`Request body exceeds the ${CHART_MAX_BODY_BYTES}-byte limit`));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

function bodyTooLargeResponse(): NextResponse {
  return NextResponse.json(
    { error: `Request body exceeds the ${CHART_MAX_BODY_BYTES}-byte limit`, code: "too-large" },
    { status: 413 },
  );
}

export async function POST(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const denied = await requireApiAuth(req);
  if (denied) return denied;
  const { op } = await ctx.params;

  // /api/documents/jobs/:id/cancel and /mark-recorded
  if (op[0] === "jobs" && op[1] && op[2] === "cancel") {
    return proxyJson(
      await documentsDaemonFetch(`/documents/jobs/${op[1]}/cancel`, { method: "POST" }),
    );
  }
  if (op[0] === "jobs" && op[1] && op[2] === "mark-recorded") {
    return proxyJson(
      await documentsDaemonFetch(`/documents/jobs/${op[1]}/mark-recorded`, { method: "POST" }),
    );
  }

  switch (op[0]) {
    case "open":
    case "inspect":
    case "read":
    case "search":
    case "close":
      return forwardJson(op[0], req);
    case "revision":
      return forwardJson("revision", req);
    case "recovery": {
      if (op[1] !== "restore") {
        return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
      }
      const bodyText = await req.text();
      let vp: string | undefined;
      try {
        vp = (JSON.parse(bodyText) as { virtualPath?: string }).virtualPath;
      } catch {
        /* daemon validates */
      }
      const res = await proxyJson(
        await documentsDaemonFetch("/documents/recovery/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyText,
        }),
      );
      if (res.ok && vp) recordDocMutation("write", vp);
      return res;
    }
    case "patch": {
      const bodyText = await req.text();
      const res = await documentsDaemonFetch("/documents/patch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: bodyText,
      });
      const out = await proxyJson(res);
      if (res.ok) {
        // The request has no virtualPath (sessionId only) — read it back from
        // the daemon's PatchResult.
        const clone = out.clone();
        try {
          const json = (await clone.json()) as { virtualPath?: string };
          recordDocMutation("write", json.virtualPath);
        } catch {
          /* non-JSON response */
        }
      }
      return out;
    }
    case "docx": {
      if (op[1] === "load") return forwardJson("docx/load", req);
      if (op[1] !== "save") {
        return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
      }
      const res = await forwardJson("docx/save", req);
      if (res.ok) {
        const clone = res.clone();
        try {
          const json = (await clone.json()) as { virtualPath?: string };
          recordDocMutation("write", json.virtualPath);
        } catch {
          /* non-JSON response */
        }
      }
      return res;
    }
    case "xlsx": {
      if (op[1] === "load") return forwardJson("xlsx/load", req);
      if (op[1] !== "save") {
        return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
      }
      const res = await forwardJson("xlsx/save", req);
      if (res.ok) {
        const clone = res.clone();
        try {
          const json = (await clone.json()) as { virtualPath?: string };
          recordDocMutation("write", json.virtualPath);
        } catch {
          /* non-JSON response */
        }
      }
      return res;
    }
    case "pptx": {
      if (op[1] === "load") return forwardJson("pptx/load", req);
      if (op[1] !== "save") {
        return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
      }
      const res = await forwardJson("pptx/save", req);
      if (res.ok) {
        const clone = res.clone();
        try {
          const json = (await clone.json()) as { virtualPath?: string };
          recordDocMutation("write", json.virtualPath);
        } catch {
          /* non-JSON response */
        }
      }
      return res;
    }
    case "pdf": {
      if (op[1] === "geometry") return forwardJson("pdf/geometry", req);
      return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
    }
    case "fonts": {
      if (op[1] === "list") return forwardJson("fonts/list", req);
      return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
    }
    case "save-copy": {
      const res = await forwardJson("save-copy", req);
      if (res.ok) {
        const clone = res.clone();
        try {
          const json = (await clone.json()) as { virtualPath?: string };
          recordDocMutation("create", json.virtualPath);
        } catch {
          /* non-JSON response */
        }
      }
      return res;
    }
    case "convert": {
      if (op[1] === "plan") return forwardJson("convert/plan", req);
      const res = await forwardJson("convert", req);
      return res;
    }
    case "pdf-composition": {
      if (op[1] === "validate" || op[1] === "render" || op[1] === "source") {
        return forwardJson(`pdf-composition/${op[1]}`, req);
      }
      return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
    }
    case "export-markdown": {
      if (op.length !== 1) {
        return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
      }
      let exceeded = false;
      let res: Response;
      try {
        res = await documentsDaemonFetch("/documents/export-markdown", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: cappedChartBody(req.body, () => {
            exceeded = true;
          }),
          signal: req.signal,
          // @ts-expect-error Node fetch requires duplex for streaming bodies
          duplex: "half",
        });
      } catch (err) {
        if (exceeded) return bodyTooLargeResponse();
        throw err;
      }
      return proxyJson(res);
    }
    case "charts": {
      if (op.length !== 2 || !["resolve", "resolve-batch", "render", "create", "update", "export", "inspect", "insert"].includes(op[1])) {
        return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
      }
      let exceeded = false;
      let res: Response;
      try {
        res = await documentsDaemonFetch(`/documents/charts/${op[1]}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: cappedChartBody(req.body, () => {
            exceeded = true;
          }),
          // @ts-expect-error Node fetch requires duplex for streaming bodies
          duplex: "half",
        });
      } catch (err) {
        if (exceeded) return bodyTooLargeResponse();
        throw err;
      }
      const out = await proxyJson(res);
      if (res.ok && (op[1] === "create" || op[1] === "update" || op[1] === "insert")) {
        const clone = out.clone();
        try {
          const json = (await clone.json()) as { virtualPath?: string };
          recordDocMutation(op[1] === "create" ? "create" : "write", json.virtualPath);
        } catch {
          /* non-JSON response */
        }
      }
      return out;
    }
    default:
      return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
  }
}

export async function PUT(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const denied = await requireApiAuth(req);
  if (denied) return denied;
  const { op } = await ctx.params;
  const qs = req.nextUrl.searchParams;
  if (op[0] === "draft") {
    // Autosave draft — streamed like save, but records no history.
    const res = await documentsDaemonFetch(
      `/documents/draft?path=${encodeURIComponent(qs.get("path") ?? "")}&sessionId=${encodeURIComponent(qs.get("sessionId") ?? "")}&baseRevision=${encodeURIComponent(qs.get("baseRevision") ?? "")}`,
      {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: req.body,
        // @ts-expect-error Node fetch requires duplex for streaming bodies
        duplex: "half",
      },
    );
    return proxyJson(res);
  }
  if (op[0] !== "save") {
    return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
  }
  const res = await documentsDaemonFetch(
    `/documents/save?path=${encodeURIComponent(qs.get("path") ?? "")}&baseRevision=${encodeURIComponent(qs.get("baseRevision") ?? "")}`,
    {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      // Stream the raw body through — never req.text() (that corrupts binary
      // documents the way the old /api/assets PUT did).
      body: req.body,
      // @ts-expect-error Node fetch requires duplex for streaming bodies
      duplex: "half",
    },
  );
  const out = await proxyJson(res);
  if (res.ok) recordDocMutation("write", qs.get("path") ?? undefined);
  return out;
}

export async function DELETE(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const denied = await requireApiAuth(req);
  if (denied) return denied;
  const { op } = await ctx.params;
  if (op[0] !== "draft") {
    return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
  }
  return proxyJson(
    await documentsDaemonFetch(
      `/documents/draft?path=${encodeURIComponent(req.nextUrl.searchParams.get("path") ?? "")}`,
      { method: "DELETE" },
    ),
  );
}

export async function GET(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const denied = await requireApiAuth(req);
  if (denied) return denied;
  const { op } = await ctx.params;

  // GET /api/documents/ocr/capabilities — selected OCR provider status.
  if (op[0] === "ocr" && op[1] === "capabilities") {
    return proxyJson(await documentsDaemonFetch("/documents/ocr/capabilities"));
  }

  // GET /api/documents/pdf-composition/catalog — component/theme catalog.
  if (op[0] === "pdf-composition" && op[1] === "catalog") {
    return proxyJson(await documentsDaemonFetch("/documents/pdf-composition/catalog"));
  }

  // GET /api/documents/pdf-composition/status?path= (or ?output= for the
  // reverse lookup from a generated PDF back to its source).
  if (op[0] === "pdf-composition" && op[1] === "status") {
    const params = new URLSearchParams();
    const sourcePath = req.nextUrl.searchParams.get("path");
    const outputPath = req.nextUrl.searchParams.get("output");
    if (sourcePath) params.set("path", sourcePath);
    if (outputPath) params.set("output", outputPath);
    return proxyJson(
      await documentsDaemonFetch(`/documents/pdf-composition/status?${params}`),
    );
  }

  if (op.length === 2 && op[0] === "charts" && (op[1] === "catalog" || op[1] === "schema")) {
    return proxyJson(await documentsDaemonFetch(`/documents/charts/${op[1]}`));
  }
  if (op.length === 3 && op[0] === "charts" && op[1] === "runtime" && op[2] === "gl") {
    const response = await documentsDaemonFetch("/documents/charts/runtime/gl");
    return new NextResponse(response.body, {
      status: response.status,
      headers: { "content-type": response.headers.get("content-type") ?? "text/javascript" },
    });
  }

  // GET /api/documents/charts/artifacts/:key[/snapshot] — chart render bytes or snapshot.
  if (
    op[0] === "charts" && op[1] === "artifacts" && op[2]
    && (op.length === 3 || (op.length === 4 && op[3] === "snapshot"))
  ) {
    const snapshot = op[3] === "snapshot";
    const res = await documentsDaemonFetch(
      `/documents/charts/artifacts/${encodeURIComponent(op[2])}${snapshot ? "/snapshot" : ""}`,
    );
    if (snapshot) return proxyJson(res);
    return new NextResponse(res.body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/octet-stream" },
    });
  }

  // GET /api/documents/exports/:key/snapshots — cached chart snapshot manifest.
  if (op[0] === "exports" && op[1] && op[2] === "snapshots" && op.length === 3) {
    const res = await documentsDaemonFetch(
      `/documents/exports/${encodeURIComponent(op[1])}/snapshots`,
    );
    return new NextResponse(res.body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
    });
  }

  // GET /api/documents/exports/:key — stream a generated export artifact.
  if (op[0] === "exports" && op[1] && op.length === 2) {
    const res = await documentsDaemonFetch(`/documents/exports/${encodeURIComponent(op[1])}`);
    return new NextResponse(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "application/octet-stream",
        "content-disposition": res.headers.get("content-disposition") ?? "attachment",
      },
    });
  }

  // GET /api/documents/preview/:key — stream cached render bytes.
  if (op[0] === "preview" && op[1]) {
    const res = await documentsDaemonFetch(`/documents/preview/${encodeURIComponent(op[1])}`);
    return new NextResponse(res.body, {
      status: res.status,
      headers: { "content-type": res.headers.get("content-type") ?? "application/octet-stream" },
    });
  }

  // GET /api/documents/recovery?path=
  if (op[0] === "recovery") {
    return proxyJson(
      await documentsDaemonFetch(
        `/documents/recovery?path=${encodeURIComponent(req.nextUrl.searchParams.get("path") ?? "")}`,
      ),
    );
  }

  // GET /api/documents/revision?path=
  if (op[0] === "revision") {
    return proxyJson(
      await documentsDaemonFetch("/documents/revision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ virtualPath: req.nextUrl.searchParams.get("path") ?? "" }),
      }),
    );
  }

  // GET /api/documents/jobs/:id — poll a job; record the create mutation once
  // when a convert finishes.
  if (op[0] === "jobs" && op[1]) {
    const res = await documentsDaemonFetch(`/documents/jobs/${op[1]}`);
    const text = await res.text();
    if (res.ok) {
      try {
        const job = JSON.parse(text) as JobInfo;
        if (
          job.status === "done" &&
          (job.kind.startsWith("convert-") || job.kind === "pdf-render" || job.kind === "chart-export") &&
          (job.result?.virtualPath || job.result?.createdPaths?.length) &&
          !job.result.mutationRecorded
        ) {
          const paths = new Set(
            [job.result.virtualPath, ...(job.result.createdPaths ?? [])].filter(
              (p): p is string => typeof p === "string" && p.length > 0,
            ),
          );
          for (const p of paths) recordDocMutation("create", p);
          void documentsDaemonFetch(`/documents/jobs/${op[1]}/mark-recorded`, { method: "POST" });
        }
      } catch {
        /* pass through */
      }
    }
    return new NextResponse(text, {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  }

  // GET /api/documents/asset?path=&revision= — current bytes for editors.
  if (op[0] === "asset") {
    const virtualPath = req.nextUrl.searchParams.get("path") ?? "";
    const revisionParam = req.nextUrl.searchParams.get("revision");
    try {
      const auth = await authorizeDocumentPath(virtualPath, { write: false });
      const { bytes, revision } = await readWithRevision(auth.absPath);
      if (revisionParam && revisionParam !== revision) {
        return NextResponse.json(
          { error: "Revision changed", code: "conflict", currentRevision: revision },
          { status: 409 },
        );
      }
      const etag = `"${revision}"`;
      if (req.headers.get("if-none-match") === etag) {
        return new NextResponse(null, { status: 304, headers: { etag } });
      }
      return new NextResponse(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "content-type":
            auth.format === "pdf"
              ? "application/pdf"
              : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "cache-control": "private, no-cache",
          etag,
        },
      });
    } catch (err) {
      if (err instanceof DocumentError) {
        return NextResponse.json(
          { error: err.message, code: err.code, details: err.details },
          { status: err.httpStatus },
        );
      }
      throw err;
    }
  }

  return NextResponse.json({ error: "Unknown document route" }, { status: 404 });
}
