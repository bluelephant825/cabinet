import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import matter from "gray-matter";

import {
  ChartDocumentError, continuationPrefix, extractDocumentAssets, extractDocumentCharts,
  indentBlock,
} from "@/lib/charts/document";
import type { PreparedChartDocument } from "@/lib/charts/document";
import { serializeChartMdx } from "@/lib/charts/mdx";
import { validateChart } from "@/lib/charts/schema";
import type { ChartInput, ChartSnapshot } from "@/lib/charts/types";
import { DocumentError } from "@/lib/documents/errors";
import { sanitizeChartSvg } from "./svg";
import { DATA_DIR } from "@/lib/storage/path-utils";
import { normalizeVirtualPath } from "@/lib/virtual-paths";

import type { DocumentBroker } from "../broker";

import {
  EXPORT_ARTIFACT_TTL_MS, EXPORT_CACHE_DIR, getExportArtifact, getExportManifest,
  publishExportArtifact,
} from "./export-cache";
import {
  CHART_DOCUMENT_CONTENT_MAX_BYTES,
  authorizeChartPath, createChartResolveSession, listRoomPaths, readBounded,
  resolveChartSourceReference,
} from "./resolve";
import type { ChartResolveSession } from "./resolve";
import { chartDocumentContext } from "./export-layout";
import { prepareChartImage } from "./prepared-image";

export { EXPORT_CACHE_DIR, EXPORT_ARTIFACT_TTL_MS };

export const EXPORT_MAX_CHARTS = 100;
export const EXPORT_MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
export const EXPORT_MAX_ASSET_BYTES = 5 * 1024 * 1024;
export const EXPORT_MAX_ASSET_TOTAL_BYTES = 50 * 1024 * 1024;
export const EXPORT_MAX_TITLE_CHARS = 500;
export const EXPORT_MAX_RUNNING = 2;
export const EXPORT_MAX_QUEUED = 8;
const EXPORT_DEADLINE_MS = 120_000;

export const EXPORT_FORMATS = ["docx", "pdf", "tex", "html", "markdown"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type ExportSourceMode = "references" | "snapshot";

export interface ExportMarkdownRequest {
  documentPath: string;
  content?: string;
  title?: string;
  format: ExportFormat;
  paperSize: "a4" | "letter";
  orientation: "portrait" | "landscape" | "auto";
  bundle?: boolean;
  includeChartDataTables?: boolean;
  sourceMode?: ExportSourceMode;
}

export interface ExportArtifactMeta {
  version: 1;
  key: string;
  filename: string;
  contentType: string;
  format: ExportFormat;
  documentPath: string;
  roomPath: string;
  rootIdentity: string;
  dependencies: string[];
  createdAt: string;
  expiresAt: string;
  artifactSha256: string;
  artifactBytes: number;
  snapshotsSha256: string;
  snapshotsBytes: number;
}

export interface ExportSnapshotManifest {
  version: 1;
  snapshots: Record<string, ChartSnapshot>;
}

export interface DocumentExportServiceOptions {
  now?: () => number;
  deadlineMs?: number;
  cacheMaxBytes?: number;
  beforePublish?: () => Promise<void>;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};

export function isExternalAssetUrl(source: string): boolean {
  const s = source.trim().toLowerCase();
  return s.startsWith("http://") || s.startsWith("https://") || s.startsWith("//");
}

export function isDataUrl(source: string): boolean {
  return source.trim().toLowerCase().startsWith("data:");
}

const DATA_IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
};

export function decodeDataImage(source: string): { mime: string; bytes: Buffer; ext: string } {
  const trimmed = source.trim();
  const comma = trimmed.indexOf(",");
  if (comma < 0) {
    throw new DocumentError("invalid", "Image data URL is malformed");
  }
  const header = trimmed.slice(5, comma).toLowerCase();
  const mime = header.split(";")[0] ?? "";
  if (!Object.prototype.hasOwnProperty.call(DATA_IMAGE_EXT, mime) || !header.includes("base64")) {
    throw new DocumentError("invalid", "Image data URL uses an unsupported media type");
  }
  const payload = trimmed.slice(comma + 1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
    throw new DocumentError("invalid", "Image data URL is not valid base64");
  }
  const bytes = Buffer.from(payload, "base64");
  if (bytes.length === 0) {
    throw new DocumentError("invalid", "Image data URL has no content");
  }
  if (bytes.length > EXPORT_MAX_ASSET_BYTES) {
    throw new DocumentError("too-large", `Image data exceeds the ${EXPORT_MAX_ASSET_BYTES}-byte limit`);
  }
  return { mime, bytes, ext: DATA_IMAGE_EXT[mime]! };
}

function sanitizeSvgAsset(bytes: Buffer, source: string): Buffer {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DocumentError("invalid", `Image is not valid UTF-8 SVG: ${source.slice(0, 80)}`);
  }
  try {
    return Buffer.from(sanitizeChartSvg(text), "utf8");
  } catch (err) {
    throw new DocumentError(
      "invalid",
      `SVG image is not safe to embed: ${source.slice(0, 80)}`,
      { detail: err instanceof Error ? err.message : String(err) },
    );
  }
}

function decodeAssetSource(source: string, label: string): string {
  if (!source.includes("%")) return source;
  try {
    return decodeURIComponent(source);
  } catch {
    throw new DocumentError("invalid", `Image source is not valid URL encoding: ${label}`);
  }
}

function hasScheme(source: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(source.trim());
}

function safeAssetName(source: string): string {
  const base = path.posix.basename(source.split(/[?#]/)[0]).replace(/[^\w.-]+/g, "-");
  return base || "image";
}

export interface ChartDocumentPrepareInput {
  documentPath: string;
  documentContent?: string;
  stagingDir: string;
  title?: string;
  includeChartDataTables?: boolean;
  session?: ChartResolveSession;
  signal?: AbortSignal;
  format?: ExportFormat;
  paperSize?: "a4" | "letter";
  orientation?: "portrait" | "landscape" | "auto";
  sourceMode?: ExportSourceMode;
}

const EXPORT_BUNDLE_CAPTURE_MAX_BYTES = 50 * 1024 * 1024;

function safeZipPartName(name: string): string {
  const base = name.replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return base || "file";
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function bundleDocumentMarkdown(chart: PreparedChartDocument["charts"][number], spec: ChartInput): string {
  if (chart.format === "mdx") {
    return serializeChartMdx(spec, chart.height);
  }
  return `\`\`\`echarts\n${JSON.stringify(spec, null, 2)}\n\`\`\``;
}

interface BundlePlanResult {
  markdown: string;
  bundleFiles: Array<{ relativePath: string; inputPath: string }>;
}

async function planMarkdownBundle(
  prepared: PreparedChartDocument,
  session: ChartResolveSession,
  rooms: ReadonlySet<string>,
  stagingDir: string,
  mode: ExportSourceMode,
  signal: AbortSignal | undefined,
): Promise<BundlePlanResult> {
  const bundleDir = path.join(stagingDir, "bundle");
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const bundleFiles: BundlePlanResult["bundleFiles"] = [];
  const staged = new Map<string, string>();

  const stageBytes = async (relativePath: string, bytes: Buffer): Promise<void> => {
    if (path.posix.normalize(relativePath).startsWith("..")
      || path.posix.isAbsolute(relativePath)
      || relativePath.split("/").includes("..")) {
      throw new DocumentError("invalid", "Bundle path escapes the archive root");
    }
    const inputPath = path.join(bundleDir, relativePath);
    await fs.mkdir(path.dirname(inputPath), { recursive: true });
    await fs.writeFile(inputPath, bytes);
    bundleFiles.push({ relativePath, inputPath });
  };

  const captured = new Map<string, { absPath: string; bytes: Buffer }>();
  let capturedTotal = 0;
  for (const source of session.capturedSources()) {
    capturedTotal += source.bytes.length;
    if (!captured.has(source.virtualPath)) {
      captured.set(source.virtualPath, { absPath: source.absPath, bytes: source.bytes });
    }
  }
  if (capturedTotal > EXPORT_BUNDLE_CAPTURE_MAX_BYTES) {
    throw new DocumentError("too-large", "Chart sources exceed the export bundle limit");
  }

  const capturedBytes = (virtualPath: string): Buffer => {
    const entry = captured.get(virtualPath);
    if (!entry) {
      throw new DocumentError("invalid", `Chart source was not captured: ${virtualPath}`);
    }
    return entry.bytes;
  };

  const stageData = async (virtualPath: string): Promise<string> => {
    const existing = staged.get(virtualPath);
    if (existing) return existing;
    const bytes = capturedBytes(virtualPath);
    const name = `data/${sha256Hex(virtualPath).slice(0, 16)}-${safeZipPartName(path.posix.basename(virtualPath))}`;
    await stageBytes(name, bytes);
    staged.set(virtualPath, name);
    return name;
  };

  const rewriteDataSource = async (
    spec: Record<string, unknown>,
    baseVirtualPath: string,
    zipBaseDir: string,
  ): Promise<void> => {
    const data = spec.data as Record<string, unknown> | undefined;
    const texture = data?.texture as { path?: string } | undefined;
    if (texture?.path) {
      const target = await resolveChartSourceReference(baseVirtualPath, texture.path, session.document.roomPath, rooms);
      texture.path = path.posix.relative(zipBaseDir || ".", await stageData(target.virtualPath));
    }
    const dataSource = spec.dataSource as Record<string, unknown> | undefined;
    if (!dataSource || typeof dataSource !== "object") return;
    if (typeof dataSource.path === "string" && dataSource.path) {
      const target = await resolveChartSourceReference(
        baseVirtualPath, dataSource.path, session.document.roomPath, rooms,
      );
      const rel = await stageData(target.virtualPath);
      dataSource.path = path.posix.relative(zipBaseDir || ".", rel);
    }
    const geometry = dataSource.geometry as Record<string, unknown> | undefined;
    if (geometry && typeof geometry.path === "string" && geometry.path) {
      const target = await resolveChartSourceReference(
        baseVirtualPath, geometry.path, session.document.roomPath, rooms,
      );
      const rel = await stageData(target.virtualPath);
      geometry.path = path.posix.relative(zipBaseDir || ".", rel);
    }
  };

  if (mode === "snapshot") {
    for (const chart of prepared.charts) {
      signal?.throwIfAborted();
      const spec = JSON.parse(JSON.stringify(chart.snapshot.chart)) as ChartInput;
      const prefix = continuationPrefix(prepared.markdown, chart.start);
      edits.push({
        start: chart.start,
        end: chart.end,
        text: indentBlock(bundleDocumentMarkdown(chart, spec), prefix),
      });
    }
  } else {
    const chartFileNames = new Map<string, string>();
    for (const chart of prepared.charts) {
      signal?.throwIfAborted();
      const input = chart.input;
      if ("src" in input && typeof input.src === "string") {
        const target = await resolveChartSourceReference(
          session.document.virtualPath, input.src, session.document.roomPath, rooms,
        );
        const raw = capturedBytes(target.virtualPath);
        let spec: unknown;
        try {
          spec = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
        } catch {
          throw new DocumentError("invalid", `Chart file is not valid JSON: ${input.src}`);
        }
        const validated = validateChart(spec);
        if (!validated.ok) {
          throw new DocumentError("invalid", `Chart file failed validation: ${input.src}`);
        }
        if ("src" in validated.value) {
          throw new DocumentError("unsupported", `Nested chart references are not supported: ${input.src}`);
        }
        let chartName = chartFileNames.get(target.virtualPath);
        if (!chartName) {
          chartName = `charts/${sha256Hex(target.virtualPath).slice(0, 16)}-${safeZipPartName(path.posix.basename(target.virtualPath))}`;
          const cloned = JSON.parse(JSON.stringify(validated.value)) as Record<string, unknown>;
          await rewriteDataSource(cloned, target.virtualPath, "charts");
          await stageBytes(chartName, Buffer.from(JSON.stringify(cloned, null, 2), "utf8"));
          chartFileNames.set(target.virtualPath, chartName);
        }
        const spec2 = { version: 1, src: `./${chartName}` } as ChartInput;
        const prefix = continuationPrefix(prepared.markdown, chart.start);
        edits.push({
          start: chart.start,
          end: chart.end,
          text: indentBlock(bundleDocumentMarkdown(chart, spec2), prefix),
        });
        continue;
      }
      const cloned = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
      await rewriteDataSource(cloned, session.document.virtualPath, "");
      const prefix = continuationPrefix(prepared.markdown, chart.start);
      edits.push({
        start: chart.start,
        end: chart.end,
        text: indentBlock(bundleDocumentMarkdown(chart, cloned as unknown as ChartInput), prefix),
      });
    }
  }

  const assets = extractDocumentAssets(prepared.markdown);
  let index = 0;
  for (const ref of assets) {
    const asset = prepared.assets[index++];
    if (!asset || asset.source !== ref.source.trim()) {
      throw new DocumentError("invalid", "Staged image assets are inconsistent with the document");
    }
    for (const edit of edits) {
      if (ref.start < edit.end && ref.end > edit.start) {
        throw new DocumentError("invalid", "Document rewrite ranges overlap");
      }
    }
    edits.push({ start: ref.start, end: ref.end, text: asset.relativePath });
  }

  let markdown = prepared.markdown;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    markdown = markdown.slice(0, edit.start) + edit.text + markdown.slice(edit.end);
  }
  return { markdown, bundleFiles };
}

export async function prepareChartDocument(
  input: ChartDocumentPrepareInput,
): Promise<PreparedChartDocument> {
  const session = input.session ?? await createChartResolveSession(input.documentPath);
  input.signal?.throwIfAborted();
  let raw: string;
  if (input.documentContent !== undefined) {
    if (typeof input.documentContent !== "string") {
      throw new DocumentError("invalid", "content must be a string");
    }
    if (Buffer.byteLength(input.documentContent, "utf8") > CHART_DOCUMENT_CONTENT_MAX_BYTES) {
      throw new DocumentError("too-large", "Document content exceeds the export limit");
    }
    raw = input.documentContent;
  } else {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(
      await readBounded(session.document.absPath, CHART_DOCUMENT_CONTENT_MAX_BYTES, session.document.virtualPath),
    );
  }
  input.signal?.throwIfAborted();

  const parsed = matter(raw);
  const body = parsed.content;
  const title = input.title
    ?? (typeof parsed.data?.title === "string" && parsed.data.title.trim() ? parsed.data.title.trim() : undefined)
    ?? path.basename(session.document.virtualPath).replace(/\.(mdx?|markdown)$/i, "");

  let charts;
  try {
    charts = extractDocumentCharts(body);
  } catch (err) {
    if (err instanceof ChartDocumentError) {
      throw new DocumentError("invalid", err.message, err.detail ? { detail: err.detail } : {});
    }
    throw err;
  }
  if (charts.length > EXPORT_MAX_CHARTS) {
    throw new DocumentError("too-large", `Document has ${charts.length} charts; maximum is ${EXPORT_MAX_CHARTS}`);
  }

  const prepared: PreparedChartDocument["charts"] = [];
  let snapshotBytes = 0;
  let preparedImageBytes = 0;
  for (const chart of charts) {
    input.signal?.throwIfAborted();
    const snapshot = await session.resolve(chart.input, raw);
    input.signal?.throwIfAborted();
    snapshotBytes += Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    if (snapshotBytes > EXPORT_MAX_SNAPSHOT_BYTES) {
      throw new DocumentError("too-large", "Chart snapshots exceed the export limit");
    }
    const image = input.format === "markdown" ? undefined : await prepareChartImage(
      snapshot, chartDocumentContext(snapshot.chart, chart.height, input.format, input.paperSize, input.orientation),
      path.join(input.stagingDir, `chart-${chart.index}.png`), input.signal,
    );
    preparedImageBytes += image?.byteLength ?? 0;
    if (preparedImageBytes > EXPORT_MAX_ASSET_TOTAL_BYTES) throw new DocumentError("too-large", "Prepared chart images exceed the 50MB export budget");
    prepared.push({ ...chart, snapshot, ...(image ? { image } : {}) });
  }

  const rooms = await listRoomPaths();
  const assetsDir = path.join(input.stagingDir, "assets");
  const stagedByKey = new Map<string, { relativePath: string; mime: string; inputPath: string }>();
  const assets: PreparedChartDocument["assets"] = [];
  let aggregate = 0;
  let counter = 0;
  for (const ref of extractDocumentAssets(body)) {
    input.signal?.throwIfAborted();
    const source = ref.source.trim();
    if (isDataUrl(source)) {
      const decoded = decodeDataImage(source);
      let bytes = decoded.bytes;
      const mime = decoded.mime;
      if (mime === "image/svg+xml") {
        bytes = sanitizeSvgAsset(bytes, source);
      }
      const stagedKey = `data:${sha256Hex(source)}`;
      let staged = stagedByKey.get(stagedKey);
      if (!staged) {
        aggregate += bytes.length;
        if (aggregate > EXPORT_MAX_ASSET_TOTAL_BYTES) {
          throw new DocumentError("too-large", "Image assets exceed the export limit");
        }
        const relativePath = `assets/${String(counter).padStart(2, "0")}-inline.${decoded.ext}`;
        const inputPath = path.join(assetsDir, path.basename(relativePath));
        await fs.mkdir(path.dirname(inputPath), { recursive: true });
        await fs.writeFile(inputPath, bytes);
        staged = { relativePath, mime, inputPath };
        stagedByKey.set(stagedKey, staged);
        counter += 1;
      }
      assets.push({ source, ...staged, sourceVirtualPath: "" });
      continue;
    }
    if (isExternalAssetUrl(source)) {
      throw new DocumentError(
        "invalid",
        `External image '${source.slice(0, 120)}' requires network access and cannot be embedded in an offline export`,
      );
    }
    if (hasScheme(source)) {
      throw new DocumentError(
        "invalid",
        `Image source uses an unsupported URL scheme: ${source.slice(0, 80)}`,
      );
    }
    const resolved = await resolveChartSourceReference(
      session.document.virtualPath,
      decodeAssetSource(source, source.slice(0, 80)),
      session.document.roomPath,
      rooms,
    );
    input.signal?.throwIfAborted();
    let staged = stagedByKey.get(resolved.absPath);
    if (!staged) {
      let bytes = await readBounded(resolved.absPath, EXPORT_MAX_ASSET_BYTES, resolved.virtualPath);
      input.signal?.throwIfAborted();
      const mime = MIME_BY_EXT[path.extname(resolved.virtualPath).toLowerCase()];
      if (!mime) {
        throw new DocumentError(
          "invalid",
          `Image source has an unsupported file type: ${source.slice(0, 80)}`,
        );
      }
      if (mime === "image/svg+xml") {
        bytes = sanitizeSvgAsset(bytes, source);
      }
      aggregate += bytes.length;
      if (aggregate > EXPORT_MAX_ASSET_TOTAL_BYTES) {
        throw new DocumentError("too-large", "Image assets exceed the export limit");
      }
      const relativePath = `assets/${String(counter).padStart(2, "0")}-${safeAssetName(source)}`;
      const inputPath = path.join(assetsDir, path.basename(relativePath));
      await fs.mkdir(path.dirname(inputPath), { recursive: true });
      await fs.writeFile(inputPath, bytes);
      staged = { relativePath, mime, inputPath };
      stagedByKey.set(resolved.absPath, staged);
      counter += 1;
    }
    assets.push({ source, ...staged, sourceVirtualPath: resolved.virtualPath });
  }

  const result: PreparedChartDocument = {
    version: 1,
    title,
    markdown: body,
    includeChartDataTables: input.includeChartDataTables === true,
    charts: prepared,
    assets,
  };

  if (input.format === "markdown") {
    result.documentFilename = path.posix.basename(session.document.virtualPath);
    const frontmatterLength = raw.length - parsed.content.length;
    if (frontmatterLength > 0) {
      result.frontmatter = raw.slice(0, frontmatterLength);
    }
    const plan = await planMarkdownBundle(
      result,
      session,
      rooms,
      input.stagingDir,
      input.sourceMode ?? "references",
      input.signal,
    );
    result.markdown = plan.markdown;
    result.bundleFiles = plan.bundleFiles;
  }

  return result;
}

export class DocumentExportService {
  private running = 0;
  private waiters: Array<{ jobId: string; grant: () => void; drop: () => void }> = [];
  private readonly jobAbort = new Map<string, AbortController>();

  constructor(
    private readonly broker: DocumentBroker,
    private readonly opts: DocumentExportServiceOptions = {},
  ) {
    const prior = broker.onJobChange;
    broker.onJobChange = (job) => {
      prior?.(job);
      if (job.status === "cancelled") {
        this.jobAbort.get(job.jobId)?.abort();
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          if (this.waiters[i]!.jobId === job.jobId) {
            this.waiters.splice(i, 1)[0]!.drop();
          }
        }
      }
    };
  }

  private async rootIdentity(): Promise<string> {
    const real = await fs.realpath(DATA_DIR).catch(() => path.resolve(DATA_DIR));
    return crypto.createHash("sha256").update(real).digest("hex");
  }

  private grantSlot(jobId: string): Promise<void> | null {
    if (this.running < EXPORT_MAX_RUNNING) {
      this.running += 1;
      return null;
    }
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({
        jobId,
        grant: resolve,
        drop: () => reject(new DocumentError("cancelled", "Cancelled")),
      });
    });
  }

  private releaseSlot(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (this.broker.jobs.get(waiter.jobId)?.status === "cancelled") continue;
      waiter.grant();
      return;
    }
    this.running = Math.max(0, this.running - 1);
  }

  private cancelled(job: { status: string }): boolean {
    return job.status === "cancelled";
  }

  private async authorizeArtifact(meta: ExportArtifactMeta): Promise<boolean> {
    if (meta.rootIdentity !== await this.rootIdentity()) return false;
    const session = await createChartResolveSession(meta.documentPath).catch(() => null);
    if (!session) return false;
    if (session.document.virtualPath !== meta.documentPath
      || session.document.roomPath !== meta.roomPath) {
      return false;
    }
    const rooms = await listRoomPaths();
    for (const dependency of meta.dependencies) {
      const auth = await authorizeChartPath(dependency, meta.roomPath, rooms, { write: false })
        .catch(() => null);
      if (!auth) return false;
      const stat = await fs.stat(auth.absPath).catch(() => null);
      if (!stat?.isFile()) return false;
    }
    return true;
  }

  async artifact(key: string): Promise<{ absPath: string; filename: string; contentType: string } | null> {
    const entry = await getExportArtifact(key, this.opts);
    if (!entry || !await this.authorizeArtifact(entry.meta)) return null;
    return { absPath: entry.absPath, filename: entry.meta.filename, contentType: entry.meta.contentType };
  }

  async artifactSnapshot(key: string): Promise<ExportSnapshotManifest | null> {
    const entry = await getExportManifest(key, this.opts);
    if (!entry || !await this.authorizeArtifact(entry.meta)) return null;
    return entry.manifest;
  }

  async exportMarkdown(request: ExportMarkdownRequest): Promise<{ jobId: string }> {
    if (typeof request !== "object" || request === null || Array.isArray(request)) {
      throw new DocumentError("invalid", "Missing export request");
    }
    const format = request.format;
    if (!EXPORT_FORMATS.includes(format)) {
      throw new DocumentError("invalid", `Unsupported export format: ${String(format)}`);
    }
    if (request.paperSize !== "a4" && request.paperSize !== "letter") {
      throw new DocumentError("invalid", "paperSize must be 'a4' or 'letter'");
    }
    if (!["portrait", "landscape", "auto"].includes(request.orientation)) {
      throw new DocumentError("invalid", "orientation must be 'portrait', 'landscape' or 'auto'");
    }
    for (const flag of ["bundle", "includeChartDataTables"] as const) {
      if (request[flag] !== undefined && typeof request[flag] !== "boolean") {
        throw new DocumentError("invalid", `${flag} must be a boolean`);
      }
    }
    if (request.sourceMode !== undefined) {
      if (format !== "markdown") {
        throw new DocumentError("invalid", "sourceMode only applies to markdown bundle exports");
      }
      if (request.sourceMode !== "references" && request.sourceMode !== "snapshot") {
        throw new DocumentError("invalid", "sourceMode must be 'references' or 'snapshot'");
      }
    }
    if (request.title !== undefined
      && (typeof request.title !== "string" || !request.title.trim()
        || request.title.length > EXPORT_MAX_TITLE_CHARS)) {
      throw new DocumentError("invalid", "title must be a non-empty string of at most 500 characters");
    }
    if (request.content !== undefined
      && (typeof request.content !== "string"
        || Buffer.byteLength(request.content, "utf8") > CHART_DOCUMENT_CONTENT_MAX_BYTES)) {
      throw new DocumentError("too-large", "Document content exceeds the export limit");
    }
    if (typeof request.documentPath !== "string" || !normalizeVirtualPath(request.documentPath)) {
      throw new DocumentError("invalid", "Missing document path");
    }
    const session = await createChartResolveSession(request.documentPath);

    if (this.running >= EXPORT_MAX_RUNNING && this.waiters.length >= EXPORT_MAX_QUEUED) {
      throw new DocumentError("busy", "Too many document exports are already pending");
    }
    const job = this.broker.createJob("document-export", []);
    const deadlineMs = this.opts.deadlineMs ?? EXPORT_DEADLINE_MS;

    void (async () => {
      const controller = new AbortController();
      this.jobAbort.set(job.jobId, controller);
      let timer: ReturnType<typeof setTimeout> | undefined =
        setTimeout(() => this.broker.cancelJob(job.jobId), deadlineMs);
      let holdsSlot = false;
      let scratchDir: string | undefined;
      try {
        const wait = this.grantSlot(job.jobId);
        if (wait) await wait;
        holdsSlot = true;
        if (this.cancelled(job)) return;
        scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), `cabinet-export-${process.pid}-`));
        const preparedPath = path.join(scratchDir, "prepared.json");
        const outputPath = path.join(scratchDir, "export.bin");
        job.outputPaths = [outputPath];
        job.status = "running";
        this.broker.onJobChange?.(job);
        const prepared = await prepareChartDocument({
          documentPath: request.documentPath,
          documentContent: request.content,
          stagingDir: scratchDir,
          title: request.title,
          includeChartDataTables: request.includeChartDataTables === true,
          session,
          signal: controller.signal,
          format,
          sourceMode: request.sourceMode,
          paperSize: request.paperSize,
          orientation: request.orientation,
        });
        if (this.cancelled(job)) return;
        await fs.writeFile(preparedPath, JSON.stringify(prepared));
        const meta = await this.broker.run("documentExport", {
          preparedPath,
          outputPath,
          format,
          paperSize: request.paperSize,
          orientation: request.orientation,
          bundle: request.bundle === true,
        }, job) as { filename: string; contentType: string; warnings?: string[] };
        if (this.cancelled(job)) return;
        const outputStat = await fs.stat(outputPath).catch(() => null);
        if (!outputStat?.isFile()) {
          throw new DocumentError("worker-failed", "Export worker produced no output");
        }
        const manifest: ExportSnapshotManifest = {
          version: 1,
          snapshots: Object.fromEntries(
            prepared.charts.map((c) => [`chart-${c.index}`, c.snapshot]),
          ),
        };
        const snapshots = Buffer.from(JSON.stringify(manifest), "utf8");
        const dependencies = [...new Set([
          session.document.virtualPath,
          ...prepared.charts.flatMap((c) => c.snapshot.sources.map((s) => s.path)),
          ...prepared.assets.map((a) => a.sourceVirtualPath).filter(Boolean),
        ])].sort();
        const key = crypto.randomBytes(16).toString("hex");
        await this.opts.beforePublish?.();
        if (this.cancelled(job)) return;
        job.committing = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        try {
          await publishExportArtifact({
            key,
            format,
            filename: meta.filename,
            contentType: meta.contentType,
            documentPath: session.document.virtualPath,
            roomPath: session.document.roomPath,
            rootIdentity: await this.rootIdentity(),
            dependencies,
            artifactPath: outputPath,
            snapshots,
          }, this.opts);
        } finally {
          job.committing = false;
        }
        if (this.cancelled(job)) return;
        job.result = {
          exportArtifactKey: key,
          exportSnapshotKey: key,
          filename: meta.filename,
          contentType: meta.contentType,
          warnings: meta.warnings ?? [],
          snapshotIds: prepared.charts.map((c) => c.snapshot.id),
        };
        job.status = "done";
        this.broker.onJobChange?.(job);
      } catch (err) {
        if (this.cancelled(job)) return;
        job.status = "failed";
        const e = err instanceof DocumentError
          ? err
          : new DocumentError("worker-failed", "Document export worker failed");
        job.error = { code: e.code, message: e.message, details: e.details };
        this.broker.onJobChange?.(job);
      } finally {
        if (timer) clearTimeout(timer);
        this.jobAbort.delete(job.jobId);
        if (holdsSlot) this.releaseSlot();
        if (scratchDir) await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      }
    })();
    return { jobId: job.jobId };
  }
}
