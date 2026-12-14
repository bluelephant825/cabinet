import { NextRequest, NextResponse } from "next/server";
import path from "path";
import { resolveContentPath } from "@/lib/storage/path-utils";
import { fileExists } from "@/lib/storage/fs-operations";
import { autoCommit } from "@/lib/git/git-service";
import { resolveAuthorizedMountPaths, assertWritablePath, ReadOnlySourceError } from "@/lib/knowledge-sources/store";
import { decodeDrivePath } from "@/lib/google-drive/paths";
import { storageOverCap } from "@/lib/cloud/tier";
import { isBinaryDocumentWrite } from "@/lib/documents/policy";
import fs from "fs/promises";
import { invalidateTreeCache } from "@/lib/storage/tree-builder";
import { removeSidecarEntry } from "@/lib/storage/order-store";
import { getOrCreateDaemonToken } from "@/lib/agents/daemon-auth";
import { CabinetCoreClient, getRustCoreUrl } from "@/lib/core/client";

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".ts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".mka": "audio/x-matroska",
  ".opus": "audio/ogg",
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
  ".zip": "application/zip",
  ".css": "text/css",
  ".js": "application/javascript",
  ".html": "text/html",
  ".csv": "text/plain",
  ".json": "application/json",
  ".xml": "application/xml",
  ".drawio": "application/xml",
  ".dio": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".tex": "text/x-tex",
  ".typ": "text/plain",
  ".mermaid": "text/plain; charset=utf-8",
  ".mmd": "text/plain; charset=utf-8",
  ".txt": "text/plain",
  ".md": "text/plain",
  ".markdown": "text/plain",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ipynb": "application/json",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

// Editable text sources (LaTeX, CSV, markdown, notebooks, …) are viewed in-app
// and re-rendered after edits or after being replaced on disk, so a long
// browser cache would show stale content. Binary assets (images, fonts, video)
// keep a long cache. Shared by both the local and mounted-Drive branches.
const NO_CACHE_EXTS = new Set([
  ".html", ".tex", ".csv", ".md", ".markdown", ".txt",
  ".json", ".xml", ".yaml", ".yml", ".ipynb", ".typ",
  ".mermaid", ".mmd",
  ".svg", ".drawio", ".dio",
]);

type RouteParams = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const { path: segments } = await params;
    const virtualPath = segments.join("/");
    const { isProtectedRawPath } = await import("@/lib/llm-wiki/raw-write-guard");
    if (await isProtectedRawPath(resolveContentPath(""), virtualPath)) {
      return NextResponse.json({ error: "Open captured evidence in the Source viewer." }, { status: 403 });
    }

    // Google Drive file: path starts with "gdrive:" — validate against mounts and serve directly.
    const driveAbsPath = decodeDrivePath(virtualPath);
    if (driveAbsPath && await isProtectedRawPath(resolveContentPath(""), driveAbsPath)) {
      return NextResponse.json({ error: "Open captured evidence in the Source viewer." }, { status: 403 });
    }
    if (driveAbsPath !== null) {
      const normalized = path.normalize(driveAbsPath);
      if (normalized.includes("..")) {
        return NextResponse.json({ error: "Invalid path" }, { status: 400 });
      }

      // Resolve symlinks before the mount check so a symlink inside a mount
      // cannot point outside it (e.g. /mount/link -> /etc/passwd).
      let realNormalized: string;
      try {
        realNormalized = await fs.realpath(/*turbopackIgnore: true*/ normalized);
      } catch {
        return NextResponse.json({ error: "File not found" }, { status: 404 });
      }

      // Authorize against connected Drive folders: the requesting room's
      // (?cabinet=) or the union across rooms. Per-room knowledge sources now,
      // not the old global table.
      const cabinet = req.nextUrl.searchParams.get("cabinet");
      const mountPaths = await resolveAuthorizedMountPaths(cabinet);

      // Resolve each mount's real path for an apples-to-apples comparison.
      const mountRealpaths = await Promise.all(
        mountPaths.map(async (p) => {
          try { return await fs.realpath(/*turbopackIgnore: true*/ p); } catch { return p; }
        })
      );
      const inMount = mountRealpaths.some(
        (mp) => realNormalized.startsWith(mp + path.sep) || realNormalized === mp
      );
      if (!inMount) {
        return NextResponse.json({ error: "Path is not within a mounted folder" }, { status: 403 });
      }

      try {
        const stat = await fs.stat(/*turbopackIgnore: true*/ realNormalized);
        if (stat.isDirectory()) {
          return NextResponse.json({ error: "Path is a directory" }, { status: 400 });
        }
        const totalSize = stat.size;
        const ext = path.extname(realNormalized).toLowerCase();
        const contentType = MIME_TYPES[ext] || "application/octet-stream";
        // Mounted Drive content is private; editable text still needs
        // revalidation so in-app edits/replacements aren't served stale.
        // Binary documents (docx/pdf) get no-cache + a weak ETag so editors
        // can cheaply detect external changes.
        const isDocAsset = ext === ".docx" || ext === ".xlsx" || ext === ".pptx" || ext === ".pdf";
        const cacheControl = isDocAsset
          ? "private, no-cache"
          : NO_CACHE_EXTS.has(ext)
            ? "private, no-cache, must-revalidate"
            : "private, max-age=60";
        const etag = isDocAsset
          ? `W/"${totalSize}-${Math.round(stat.mtimeMs)}"`
          : null;
        if (etag && req.headers.get("if-none-match") === etag) {
          return new NextResponse(null, {
            status: 304,
            headers: { ETag: etag, "Cache-Control": cacheControl },
          });
        }

        const rangeHeader = req.headers.get("range");
        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
          if (match) {
            const startRaw = match[1];
            const endRaw = match[2];
            const start = startRaw === "" ? Math.max(0, totalSize - Number(endRaw || 0)) : Number(startRaw);
            const end = startRaw === "" ? totalSize - 1 : endRaw === "" ? totalSize - 1 : Number(endRaw);
            if (
              Number.isFinite(start) &&
              Number.isFinite(end) &&
              start >= 0 &&
              end < totalSize &&
              start <= end
            ) {
              const fh = await fs.open(/*turbopackIgnore: true*/ realNormalized, "r");
              try {
                const size = end - start + 1;
                const buf = Buffer.alloc(size);
                await fh.read(buf, 0, size, start);
                return new NextResponse(buf, {
                  status: 206,
                  headers: {
                    "Content-Type": contentType,
                    "Content-Length": String(size),
                    "Content-Range": `bytes ${start}-${end}/${totalSize}`,
                    "Accept-Ranges": "bytes",
                    "Cache-Control": cacheControl,
                    ...(etag ? { ETag: etag } : {}),
                  },
                });
              } finally {
                await fh.close();
              }
            }
            return new NextResponse(null, {
              status: 416,
              headers: { "Content-Range": `bytes */${totalSize}` },
            });
          }
        }

        const buffer = await fs.readFile(/*turbopackIgnore: true*/ realNormalized);
        return new NextResponse(buffer, {
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(totalSize),
            "Accept-Ranges": "bytes",
            "Cache-Control": cacheControl,
            ...(etag ? { ETag: etag } : {}),
          },
        });
      } catch {
        return NextResponse.json({ error: "File not found" }, { status: 404 });
      }
    }

    // Strangler-Fig Phase 3A: when CABINET_RUST_CORE_URL is set, stream local
    // assets directly from `cabinetd /v1/assets/*` with Range and ETag support,
    // falling through to the legacy handler on 404 (e.g. extensionless .md/.mdx)
    // or if cabinetd is unreachable.
    const rustCoreUrl = getRustCoreUrl();
    if (rustCoreUrl) {
      try {
        const token = await getOrCreateDaemonToken();
        const coreClient = new CabinetCoreClient({
          baseUrl: rustCoreUrl,
          token,
          timeoutMs: 15_000,
        });
        const upstream = await coreClient.readAssetResponse(virtualPath, {
          range: req.headers.get("range") ?? undefined,
          ifNoneMatch: req.headers.get("if-none-match") ?? undefined,
        });
        if (
          upstream.status === 200 ||
          upstream.status === 206 ||
          upstream.status === 304 ||
          upstream.status === 416
        ) {
          const outHeaders = new Headers();
          for (const key of [
            "content-type",
            "content-length",
            "content-range",
            "accept-ranges",
            "cache-control",
            "etag",
          ]) {
            const val = upstream.headers.get(key);
            if (val) outHeaders.set(key, val);
          }
          if (virtualPath.toLowerCase().endsWith(".csv")) {
            outHeaders.set("content-disposition", "inline");
          }
          return new NextResponse(
            upstream.status === 304 || upstream.status === 416 ? null : upstream.body,
            { status: upstream.status, headers: outHeaders },
          );
        }
      } catch {
        // Fall through to legacy asset handler during rollout.
      }
    }

    let resolved = resolveContentPath(virtualPath);

    // Resolve note path to the physical .md/.mdx file if it exists
    const mdPath = resolved + ".md";
    const mdxPath = resolved + ".mdx";
    if (await fileExists(mdPath)) {
      resolved = mdPath;
    } else if (await fileExists(mdxPath)) {
      resolved = mdxPath;
    }

    if (!(await fileExists(resolved))) {
      return NextResponse.json({ error: "File not found" }, { status: 404 });
    }

    const stat = await fs.stat(/*turbopackIgnore: true*/ resolved);
    if (stat.isDirectory()) {
      return NextResponse.json({ error: "Path is a directory" }, { status: 400 });
    }

    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const contentDisposition = ext === ".csv" ? "inline" : null;
    const totalSize = stat.size;
    // HTML assets back in-Cabinet apps/websites that the user re-generates
    // (audit slideshows, dashboards, etc.). A 1h max-age served stale builds
    // until the cache expired. Force revalidation on every fetch for the
    // editable text types (see NO_CACHE_EXTS) — the payload is small and the
    // win on developer/UX feedback is large. Binary assets keep the long cache.
    const isDocAsset = ext === ".docx" || ext === ".xlsx" || ext === ".pptx" || ext === ".pdf";
    const cacheControl = isDocAsset
      ? "private, no-cache"
      : NO_CACHE_EXTS.has(ext)
        ? "no-cache, must-revalidate"
        : "public, max-age=3600";
    const etag = isDocAsset ? `W/"${totalSize}-${Math.round(stat.mtimeMs)}"` : null;
    if (etag && req.headers.get("if-none-match") === etag) {
      return new NextResponse(null, {
        status: 304,
        headers: { ETag: etag, "Cache-Control": cacheControl },
      });
    }

    const rangeHeader = req.headers.get("range");
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (match) {
        const startRaw = match[1];
        const endRaw = match[2];
        const start = startRaw === "" ? Math.max(0, totalSize - Number(endRaw || 0)) : Number(startRaw);
        const end = startRaw === "" ? totalSize - 1 : endRaw === "" ? totalSize - 1 : Number(endRaw);
        if (
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          start >= 0 &&
          end < totalSize &&
          start <= end
        ) {
          const fh = await fs.open(/*turbopackIgnore: true*/ resolved, "r");
          try {
            const size = end - start + 1;
            const buf = Buffer.alloc(size);
            await fh.read(buf, 0, size, start);
            return new NextResponse(buf, {
              status: 206,
              headers: {
                "Content-Type": contentType,
                "Content-Length": String(size),
                "Content-Range": `bytes ${start}-${end}/${totalSize}`,
                "Accept-Ranges": "bytes",
                "Cache-Control": cacheControl,
                ...(etag ? { ETag: etag } : {}),
                ...(contentDisposition ? { "Content-Disposition": contentDisposition } : {}),
              },
            });
          } finally {
            await fh.close();
          }
        }
        return new NextResponse(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${totalSize}` },
        });
      }
    }

    const buffer = await fs.readFile(/*turbopackIgnore: true*/ resolved);
    return new NextResponse(buffer, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(totalSize),
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        ...(etag ? { ETag: etag } : {}),
        ...(contentDisposition ? { "Content-Disposition": contentDisposition } : {}),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PUT(req: NextRequest, { params }: RouteParams) {
  try {
    const { path: segments } = await params;
    const virtualPath = segments.join("/");
    await assertWritablePath(virtualPath);
    // Free cloud tier at its storage cap: block content writes (mirrors /api/pages and /api/upload).
    if (await storageOverCap()) {
      return NextResponse.json(
        { error: "Storage full: the free plan is capped. Upgrade for more room.", errorKind: "storage" },
        { status: 402 }
      );
    }
    let resolved = resolveContentPath(virtualPath);
    
    // Binary documents must go through the document service (binary-safe
    // commitBytes + revision checks); a utf-8 text write here would corrupt
    // them. Text-ish saves (svg, markdown, json…) pass through unchanged.
    const ext = path.extname(resolved).toLowerCase();
    const isDir = req.nextUrl.searchParams.get("dir") === "1";
    if (!isDir && isBinaryDocumentWrite(ext, req.headers.get("content-type"))) {
      return NextResponse.json(
        { error: "Binary documents must be saved through /api/documents/save" },
        { status: 415 }
      );
    }
    if (!isDir) {
      const mdPath = resolved + ".md";
      const mdxPath = resolved + ".mdx";
      if (await fileExists(mdPath)) {
        resolved = mdPath;
      } else if (await fileExists(mdxPath)) {
        resolved = mdxPath;
      }
    }
    if (isDir) {
      await fs.mkdir(/*turbopackIgnore: true*/ resolved, { recursive: true });
    } else {
      await fs.mkdir(
        /*turbopackIgnore: true*/ path.dirname(resolved),
        { recursive: true }
      );
      const body = await req.text();
      await fs.writeFile(/*turbopackIgnore: true*/ resolved, body, "utf-8");
    }
    
    invalidateTreeCache();
    autoCommit(virtualPath, isDir ? "Add" : "Update");
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof ReadOnlySourceError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: RouteParams) {
  try {
    const { path: segments } = await params;
    const virtualPath = segments.join("/");
    await assertWritablePath(virtualPath);
    let resolved = resolveContentPath(virtualPath);
    const mdPath = resolved + ".md";
    const mdxPath = resolved + ".mdx";
    if (await fileExists(mdPath)) {
      resolved = mdPath;
    } else if (await fileExists(mdxPath)) {
      resolved = mdxPath;
    }
    if (await fileExists(resolved)) {
      const stat = await fs.stat(/*turbopackIgnore: true*/ resolved);
      if (stat.isDirectory()) {
        await fs.rm(/*turbopackIgnore: true*/ resolved, { recursive: true, force: true });
      } else {
        await fs.unlink(/*turbopackIgnore: true*/ resolved);
      }
      invalidateTreeCache();
      autoCommit(virtualPath, "Delete");

      // Remove ordering info from parent sidecar
      const parentVirtual = segments.slice(0, -1).join("/");
      const name = segments[segments.length - 1];
      await removeSidecarEntry(parentVirtual, name).catch(() => {});
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof ReadOnlySourceError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
