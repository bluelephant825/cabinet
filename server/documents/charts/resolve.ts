import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { listRooms } from "@/lib/cabinets/rooms";
import { ROOT_CABINET_PATH } from "@/lib/cabinets/paths";
import { validateChart } from "@/lib/charts/schema";
import {
  chartDataFromTable, jsonPointerSelect, tableFromCsv, tableFromJson, tableFromMarkdown,
} from "@/lib/charts/data";
import { applyChartQuery } from "@/lib/charts/query";
import { canonicalizeChartJson, stableHashHex } from "@/lib/charts/snapshot";
import type { ChartDataSource } from "@/lib/charts/source";
import type {
  ChartInput, ChartResolveRequest, ChartSnapshot, ChartSpec, ResolvedChart,
} from "@/lib/charts/types";
import { chartTextureSize } from "@/lib/charts/texture";
import { DocumentError } from "@/lib/documents/errors";
import { authorizeCompositionPath } from "@/lib/documents/policy";
import { DATA_DIR } from "@/lib/storage/path-utils";
import { normalizeVirtualPath } from "@/lib/virtual-paths";

export const CHART_SOURCE_MAX_BYTES = 5 * 1024 * 1024;
export const CHART_REF_MAX_BYTES = 1024 * 1024;
export const CHART_DOCUMENT_CONTENT_MAX_BYTES = 5 * 1024 * 1024;

const DOCUMENT_SUFFIXES = [".chart.json", ".pdf.source.json", ".mdx", ".md", ".docx"];
const ENGINE = { id: "echarts", version: "6.1.0" } as const;

interface AuthorizedSource {
  virtualPath: string;
  absPath: string;
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function realpathSafe(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

function roomOf(virtualPath: string, rooms: ReadonlySet<string>): string {
  const first = virtualPath.split("/")[0] ?? "";
  return rooms.has(first) && first !== ROOT_CABINET_PATH ? first : ROOT_CABINET_PATH;
}

export async function resolveChartDocumentPath(
  virtualPath: string,
): Promise<{ virtualPath: string; absPath: string; roomPath: string }> {
  const normalized = normalizeVirtualPath(virtualPath);
  if (!normalized) {
    throw new DocumentError("invalid", "Missing document path");
  }
  const rooms = new Set((await listRooms()).map((room) => room.path));
  const explicit = DOCUMENT_SUFFIXES.some((suffix) => normalized.toLowerCase().endsWith(suffix));

  let matched: AuthorizedSource | null = null;
  if (explicit) {
    const auth = await authorizeChartPath(normalized, roomOf(normalized, rooms), rooms, { write: false });
    const stat = await fs.stat(auth.absPath).catch(() => null);
    if (stat?.isFile()) matched = { virtualPath: normalized, absPath: auth.absPath };
  } else {
    for (const candidate of [`${normalized}.mdx`, `${normalized}.md`, `${normalized}/index.md`]) {
      const auth = await authorizeChartPath(candidate, roomOf(candidate, rooms), rooms, { write: false });
      const stat = await fs.stat(auth.absPath).catch(() => null);
      if (stat?.isFile()) {
        matched = { virtualPath: candidate, absPath: auth.absPath };
        break;
      }
    }
    const literal = await authorizeChartPath(normalized, roomOf(normalized, rooms), rooms, { write: false });
    const stat = await fs.stat(literal.absPath).catch(() => null);
    if (stat?.isFile()) {
      if (matched) {
        throw new DocumentError("invalid", `Document path is ambiguous: ${normalized}`);
      }
      matched = { virtualPath: normalized, absPath: literal.absPath };
    }
  }

  if (!matched) {
    throw new DocumentError("not-found", `Document not found: ${normalized}`);
  }
  return { ...matched, roomPath: roomOf(matched.virtualPath, rooms) };
}

function mapFsError(err: unknown, virtualPath: string): DocumentError {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new DocumentError("not-found", `Source not found: ${virtualPath}`);
  }
  if (code === "EACCES" || code === "EPERM") {
    return new DocumentError("unauthorized", `Source is not readable: ${virtualPath}`);
  }
  return new DocumentError("invalid", `Source could not be read: ${virtualPath}`);
}

export async function readBounded(absPath: string, maxBytes: number, virtualPath: string): Promise<Buffer> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(absPath, "r");
  } catch (err) {
    throw mapFsError(err, virtualPath);
  }
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new DocumentError("invalid", `Source is not a regular file: ${virtualPath}`);
    }
    if (before.size > maxBytes) {
      throw new DocumentError("too-large", `Source exceeds the ${maxBytes}-byte limit: ${virtualPath}`);
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      if (offset >= buf.length) break;
    }
    if (offset > maxBytes) {
      throw new DocumentError("too-large", `Source exceeds the ${maxBytes}-byte limit: ${virtualPath}`);
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
      throw new DocumentError("conflict", `Source changed while being read: ${virtualPath}`);
    }
    return buf.subarray(0, offset) as Buffer;
  } catch (err) {
    if (err instanceof DocumentError) throw err;
    throw mapFsError(err, virtualPath);
  } finally {
    await handle.close().catch(() => {});
  }
}

function decodeUtf8(bytes: Buffer, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DocumentError("invalid", `Source is not valid UTF-8: ${label}`);
  }
}

export async function listRoomPaths(): Promise<Set<string>> {
  return new Set((await listRooms()).map((room) => room.path));
}

export function chartRoomOf(virtualPath: string, rooms: ReadonlySet<string>): string {
  return roomOf(virtualPath, rooms);
}

export async function authorizeChartPath(
  virtualPath: string,
  roomPath: string,
  rooms: ReadonlySet<string>,
  opts: { write: boolean },
): Promise<AuthorizedSource> {
  const normalized = normalizeVirtualPath(virtualPath);
  if (!normalized) {
    throw new DocumentError("invalid", "Missing path");
  }
  if (roomOf(normalized, rooms) !== roomPath) {
    throw new DocumentError(
      "unauthorized",
      `Path leaves the document's room: ${virtualPath}`,
    );
  }
  const auth = await authorizeCompositionPath(normalized, { write: opts.write, cabinetPath: roomPath });
  const realData = (await realpathSafe(DATA_DIR)) ?? path.resolve(DATA_DIR);
  if (inside(auth.absPath, realData)) {
    if (roomPath === ROOT_CABINET_PATH) {
      for (const room of rooms) {
        if (room === ROOT_CABINET_PATH) continue;
        if (inside(auth.absPath, path.join(realData, room))) {
          throw new DocumentError(
            "unauthorized",
            `Path resolves into a named room: ${virtualPath}`,
          );
        }
      }
    } else if (!inside(auth.absPath, path.join(realData, roomPath))) {
      throw new DocumentError(
        "unauthorized",
        `Path resolves outside the document's room: ${virtualPath}`,
      );
    }
  }
  return { virtualPath: normalized, absPath: auth.absPath };
}

export async function resolveChartSourceReference(
  docVirtualPath: string,
  reference: string,
  roomPath: string,
  rooms: ReadonlySet<string>,
): Promise<AuthorizedSource> {
  const base = path.posix.dirname(docVirtualPath);
  const joined = normalizeVirtualPath(
    path.posix.normalize(path.posix.join(base === "." ? "" : base, reference)),
  );
  if (!joined || joined.startsWith("../") || joined === ".." || path.posix.isAbsolute(joined)) {
    throw new DocumentError("unauthorized", `Source path escapes the document directory: ${reference}`);
  }
  return authorizeChartPath(joined, roomPath, rooms, { write: false });
}

interface ResolutionContext {
  document: { virtualPath: string; absPath: string; roomPath: string };
  rooms: ReadonlySet<string>;
  documentContent?: string;
  sources: Map<string, { absPath: string; bytes: Buffer }>;
  readCache?: Map<string, { absPath: string; bytes: Buffer }>;
}

async function readSource(ctx: ResolutionContext, source: AuthorizedSource, maxBytes: number): Promise<Buffer> {
  const existing = ctx.sources.get(source.virtualPath);
  if (existing) return existing.bytes;
  const cached = ctx.readCache?.get(source.virtualPath);
  const bytes = cached?.bytes ?? await readBounded(source.absPath, maxBytes, source.virtualPath);
  const entry = { absPath: source.absPath, bytes };
  ctx.sources.set(source.virtualPath, entry);
  ctx.readCache?.set(source.virtualPath, entry);
  return bytes;
}

async function resolveSourceTable(
  ctx: ResolutionContext,
  dataSource: ChartDataSource,
  baseVirtualPath: string,
): Promise<Buffer> {
  const target = await resolveChartSourceReference(baseVirtualPath, dataSource.path, ctx.document.roomPath, ctx.rooms);
  if (
    dataSource.kind === "markdown-table"
    && target.virtualPath === ctx.document.virtualPath
    && ctx.documentContent !== undefined
  ) {
    const bytes = Buffer.from(ctx.documentContent, "utf8");
    ctx.sources.set(target.virtualPath, { absPath: target.absPath, bytes });
    return bytes;
  }
  return readSource(ctx, target, CHART_SOURCE_MAX_BYTES);
}

async function resolveSpec(
  ctx: ResolutionContext,
  spec: ChartSpec,
  baseVirtualPath: string,
): Promise<ResolvedChart> {
  const chart = await resolveSpecData(ctx, spec, baseVirtualPath);
  if (chart.type === "globe" && chart.data.texture && "path" in chart.data.texture) {
    const reference = chart.data.texture.path;
    const target = await resolveChartSourceReference(baseVirtualPath, reference, ctx.document.roomPath, ctx.rooms);
    const bytes = await readSource(ctx, target, 600_000);
    const png = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    const jpeg = bytes.subarray(0, 3).toString("hex") === "ffd8ff";
    if (!png && !jpeg) throw new DocumentError("invalid", "Globe textures must contain PNG or JPEG bytes");
    try { chartTextureSize(bytes); } catch (error) {
      throw new DocumentError("invalid", error instanceof Error ? error.message : "Invalid globe texture");
    }
    chart.data.texture = { dataUrl: `data:image/${png ? "png" : "jpeg"};base64,${bytes.toString("base64")}` };
    const result = validateChart(chart);
    if (!result.ok) throw new DocumentError("too-large", "Resolved globe texture exceeds chart limits");
  }
  return chart;
}

async function resolveSpecData(
  ctx: ResolutionContext,
  spec: ChartSpec,
  baseVirtualPath: string,
): Promise<ResolvedChart> {
  if ("data" in spec && spec.data !== undefined) {
    return JSON.parse(JSON.stringify(spec)) as ResolvedChart;
  }
  const dataSource = spec.dataSource;
  if (!dataSource) {
    throw new DocumentError("invalid", "Chart spec must carry data or dataSource");
  }
  const tableBytes = await resolveSourceTable(ctx, dataSource, baseVirtualPath);
  if (dataSource.kind === "json-data") {
    let selected: unknown;
    try {
      selected = jsonPointerSelect(JSON.parse(decodeUtf8(tableBytes, dataSource.path)), dataSource.pointer ?? "");
    } catch (err) {
      if (err instanceof DocumentError) throw err;
      throw new DocumentError(
        "invalid",
        `JSON data source could not be parsed: ${dataSource.path} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    const jsonCandidate = { ...(spec as unknown as Record<string, unknown>) };
    delete jsonCandidate.dataSource;
    jsonCandidate.data = selected;
    const jsonResult = validateChart(jsonCandidate);
    if (!jsonResult.ok || !("data" in jsonResult.value)) {
      const detail = jsonResult.ok
        ? "unresolved chart input"
        : jsonResult.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
      throw new DocumentError("invalid", `Resolved chart failed validation: ${detail}`, {
        errors: jsonResult.ok ? [] : jsonResult.errors,
      });
    }
    return jsonResult.value as unknown as ResolvedChart;
  }
  const table = (() => {
    try {
      if (dataSource.kind === "csv") return tableFromCsv(decodeUtf8(tableBytes, dataSource.path));
      if (dataSource.kind === "json") {
        return tableFromJson(JSON.parse(decodeUtf8(tableBytes, dataSource.path)), dataSource.pointer ?? "");
      }
      return tableFromMarkdown(decodeUtf8(tableBytes, dataSource.path), dataSource.heading, dataSource.tableIndex ?? 0);
    } catch (err) {
      if (err instanceof DocumentError) throw err;
      throw new DocumentError(
        "invalid",
        `Source could not be parsed: ${dataSource.path} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  })();
  let filtered;
  try {
    filtered = applyChartQuery(table, dataSource.query);
  } catch (err) {
    throw new DocumentError(
      "invalid",
      `Source query failed for ${dataSource.path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let geometry: Record<string, unknown> | undefined;
  if (dataSource.geometry) {
    const target = await resolveChartSourceReference(baseVirtualPath, dataSource.geometry.path, ctx.document.roomPath, ctx.rooms);
    const bytes = await readSource(ctx, target, CHART_SOURCE_MAX_BYTES);
    try {
      geometry = JSON.parse(decodeUtf8(bytes, dataSource.geometry.path)) as Record<string, unknown>;
    } catch (err) {
      if (err instanceof DocumentError) throw err;
      throw new DocumentError("invalid", `Geometry is not valid JSON: ${dataSource.geometry.path}`);
    }
  }
  let data: ResolvedChart["data"];
  try {
    data = chartDataFromTable(
      spec.type, filtered, dataSource.bindings, geometry, dataSource.geometry?.nameProperty,
    );
  } catch (err) {
    throw new DocumentError(
      "invalid",
      `Source bindings failed for ${dataSource.path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const candidate = { ...(spec as unknown as Record<string, unknown>) };
  delete candidate.dataSource;
  candidate.data = data;
  const result = validateChart(candidate);
  if (!result.ok || !("data" in result.value)) {
    const detail = result.ok
      ? "unresolved chart input"
      : result.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new DocumentError("invalid", `Resolved chart failed validation: ${detail}`, {
      errors: result.ok ? [] : result.errors,
    });
  }
  return result.value as unknown as ResolvedChart;
}

async function resolveInput(ctx: ResolutionContext, input: ChartInput, baseVirtualPath: string): Promise<ResolvedChart> {
  if ("src" in input && typeof input.src === "string") {
    const target = await resolveChartSourceReference(baseVirtualPath, input.src, ctx.document.roomPath, ctx.rooms);
    const bytes = await readSource(ctx, target, CHART_REF_MAX_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeUtf8(bytes, input.src));
    } catch (err) {
      if (err instanceof DocumentError) throw err;
      throw new DocumentError("invalid", `Chart file is not valid JSON: ${input.src}`);
    }
    const result = validateChart(parsed);
    if (!result.ok) {
      throw new DocumentError("invalid", `Chart file failed validation: ${input.src}`, {
        errors: result.errors,
      });
    }
    if ("src" in result.value) {
      throw new DocumentError("unsupported", `Nested chart references are not supported: ${input.src}`);
    }
    return resolveSpec(ctx, result.value as ChartSpec, target.virtualPath);
  }
  return resolveSpec(ctx, input as ChartSpec, baseVirtualPath);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

export function prospectiveChartContext(
  chartVirtualPath: string,
  absPath: string,
  roomPath: string,
  rooms: ReadonlySet<string>,
): ResolutionContext {
  return {
    document: { virtualPath: chartVirtualPath, absPath, roomPath },
    rooms,
    sources: new Map(),
  };
}

export async function resolveChartSpecForFile(ctx: ResolutionContext, spec: ChartSpec): Promise<ResolvedChart> {
  return resolveSpec(ctx, spec, ctx.document.virtualPath);
}

function checkedDocumentContent(documentContent: string | undefined): string | undefined {
  if (documentContent === undefined) return undefined;
  const size = Buffer.byteLength(documentContent, "utf8");
  if (size > CHART_DOCUMENT_CONTENT_MAX_BYTES) {
    throw new DocumentError(
      "too-large",
      `documentContent exceeds the ${CHART_DOCUMENT_CONTENT_MAX_BYTES}-byte limit`,
    );
  }
  return documentContent;
}

export interface CapturedChartSource {
  virtualPath: string;
  absPath: string;
  bytes: Buffer;
}

async function snapshotInput(
  document: { virtualPath: string; absPath: string; roomPath: string },
  rooms: ReadonlySet<string>,
  input: ChartInput,
  documentContent: string | undefined,
  readCache?: Map<string, { absPath: string; bytes: Buffer }>,
  capture?: Map<string, CapturedChartSource>,
): Promise<ChartSnapshot> {
  const ctx: ResolutionContext = {
    document,
    rooms,
    documentContent,
    sources: new Map(),
    readCache,
  };
  const chart = await resolveInput(ctx, input, document.virtualPath);
  if (capture) {
    for (const [virtualPath, entry] of ctx.sources) {
      if (!capture.has(virtualPath)) {
        capture.set(virtualPath, { virtualPath, absPath: entry.absPath, bytes: entry.bytes });
      }
    }
  }
  const sources = [...ctx.sources.entries()]
    .map(([p, entry]) => ({ path: p, sha256: createHash("sha256").update(entry.bytes).digest("hex") }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const snapshot: ChartSnapshot = {
    version: 1,
    input,
    chart,
    sources,
    id: stableHashHex(canonicalizeChartJson({
      chart, sources, engine: ENGINE, converterVersion: 1,
    })),
    createdAt: new Date().toISOString(),
    engine: ENGINE,
    converterVersion: 1,
  };
  return deepFreeze(snapshot);
}

export async function resolveChart(request: ChartResolveRequest): Promise<ChartSnapshot> {
  if (typeof request?.input !== "object" || request.input === null) {
    throw new DocumentError("invalid", "Missing chart input");
  }
  if (typeof request.documentPath !== "string" || !request.documentPath) {
    throw new DocumentError("invalid", "Missing document path");
  }
  if (request.documentContent !== undefined && typeof request.documentContent !== "string") {
    throw new DocumentError("invalid", "documentContent must be a string");
  }
  const result = validateChart(request.input);
  if (!result.ok) {
    throw new DocumentError("invalid", "Chart input failed validation", { errors: result.errors });
  }
  const input = JSON.parse(JSON.stringify(result.value)) as ChartInput;
  const document = await resolveChartDocumentPath(request.documentPath);
  const rooms = new Set((await listRooms()).map((room) => room.path));
  return snapshotInput(document, rooms, input, checkedDocumentContent(request.documentContent));
}

export interface ChartResolveSession {
  readonly document: { virtualPath: string; absPath: string; roomPath: string };
  resolve(input: ChartInput, documentContent?: string): Promise<ChartSnapshot>;
  capturedSources(): readonly CapturedChartSource[];
}

export async function createChartResolveSession(documentPath: string): Promise<ChartResolveSession> {
  if (typeof documentPath !== "string" || !documentPath) {
    throw new DocumentError("invalid", "Missing document path");
  }
  const document = await resolveChartDocumentPath(documentPath);
  const rooms = new Set((await listRooms()).map((room) => room.path));
  const readCache = new Map<string, { absPath: string; bytes: Buffer }>();
  const captured = new Map<string, CapturedChartSource>();
  const byInput = new Map<string, Promise<ChartSnapshot>>();
  return {
    document,
    resolve(input, documentContent) {
      if (typeof input !== "object" || input === null) {
        return Promise.reject(new DocumentError("invalid", "Missing chart input"));
      }
      if (documentContent !== undefined && typeof documentContent !== "string") {
        return Promise.reject(new DocumentError("invalid", "documentContent must be a string"));
      }
      const result = validateChart(input);
      if (!result.ok) {
        return Promise.reject(new DocumentError("invalid", "Chart input failed validation", { errors: result.errors }));
      }
      const cloned = JSON.parse(JSON.stringify(result.value)) as ChartInput;
      const content = checkedDocumentContent(documentContent);
      const key = stableHashHex(canonicalizeChartJson({
        input: cloned,
        documentContentHash: content === undefined ? null : createHash("sha256").update(content, "utf8").digest("hex"),
      }));
      const pending = byInput.get(key);
      if (pending) return pending;
      const task = snapshotInput(document, rooms, cloned, content, readCache, captured);
      byInput.set(key, task);
      task.catch(() => {
        if (byInput.get(key) === task) byInput.delete(key);
      });
      return task;
    },
    capturedSources() {
      return [...captured.values()].map((entry) => ({
        virtualPath: entry.virtualPath,
        absPath: entry.absPath,
        bytes: Buffer.from(entry.bytes),
      }));
    },
  };
}
