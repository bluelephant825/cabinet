import fs from "node:fs/promises";
import path from "node:path";

import { validateChart } from "@/lib/charts/schema";
import { isGlType } from "@/lib/charts/gallery-types";
import { renderBrowserChart } from "./browser-backend";
import { canonicalizeChartJson, stableHashHex } from "@/lib/charts/snapshot";
import type {
  ChartInput, ChartRenderContext, ChartResolveRequest, ChartSnapshot, ChartSpec,
} from "@/lib/charts/types";
import { validateActor } from "@/lib/documents/actor";
import { DocumentError } from "@/lib/documents/errors";
import type { DocumentActor, JobResult } from "@/lib/documents/types";
import { fileExists } from "@/lib/storage/fs-operations";
import { CABINET_INTERNAL_DIR, DATA_DIR } from "@/lib/storage/path-utils";
import { normalizeVirtualPath } from "@/lib/virtual-paths";

import type { DocumentBroker, DocumentJob } from "../broker";
import { commitBytes } from "../persistence";
import type { DocumentChangeEvent } from "../service";
import { chartRenderContext } from "./context";
import {
  authorizeChartPath, chartRoomOf, createChartResolveSession, listRoomPaths,
  prospectiveChartContext, resolveChart, resolveChartDocumentPath,
  resolveChartSpecForFile,
} from "./resolve";

export const CHART_ARTIFACT_CACHE_DIR = path.join(CABINET_INTERNAL_DIR, "documents", "charts");
export const CHART_ARTIFACT_CACHE_MAX_BYTES = 200 * 1024 * 1024;
export const CHART_ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000;
const RENDER_DEADLINE_MS = 30_000;
const EXPORT_DEADLINE_MS = 120_000;

export interface ChartServiceOptions {
  renderDeadlineMs?: number;
  exportDeadlineMs?: number;
  now?: () => number;
  testDelayMs?: number;
  commitHook?: (job: DocumentJob) => Promise<void>;
  publishHook?: (key: string) => Promise<void>;
}

export interface ChartRenderRequest extends ChartResolveRequest {
  format: "svg" | "png";
  width?: number;
  height?: number;
  theme?: "light" | "dark";
}

export interface ChartExportRequest extends ChartRenderRequest {
  destinationVirtualPath: string;
  baseRevision?: string;
  actor?: DocumentActor;
}

interface ArtifactMeta {
  version: 1;
  key: string;
  format: "svg" | "png";
  snapshotId: string;
  width: number;
  height: number;
  documentPath: string;
  sources: { path: string; sha256: string }[];
  createdAt: string;
}

function artifactContentType(format: "svg" | "png"): string {
  return format === "svg" ? "image/svg+xml" : "image/png";
}

interface ArtifactScope {
  documentPath: string;
  root: string;
}

function artifactKeyOf(
  snapshotId: string,
  format: "svg" | "png",
  context: ChartRenderContext,
  scope: ArtifactScope,
): string {
  return stableHashHex(canonicalizeChartJson({
    snapshotId,
    format,
    context,
    documentPath: scope.documentPath,
    root: scope.root,
    renderer: "echarts-6.1.0-gallery-v1+echarts-gl-2.1.0-capture-v1",
  }));
}

async function realpathSafe(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

async function removeArtifactGroup(key: string): Promise<void> {
  await Promise.all([
    fs.rm(path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.svg`), { force: true }),
    fs.rm(path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.png`), { force: true }),
    fs.rm(path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.json`), { force: true }),
    fs.rm(path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.snapshot.json`), { force: true }),
  ]);
}

async function evictChartCache(now: () => number): Promise<void> {
  const re = /^([a-f0-9]{64})\.(svg|png|json|snapshot\.json)$/;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(CHART_ARTIFACT_CACHE_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  const groups = new Map<string, { size: number; mtimeMs: number }>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = re.exec(entry.name);
    if (!m) continue;
    const stat = await fs.stat(path.join(CHART_ARTIFACT_CACHE_DIR, entry.name)).catch(() => null);
    if (!stat) continue;
    const group = groups.get(m[1]!) ?? { size: 0, mtimeMs: 0 };
    group.size += stat.size;
    group.mtimeMs = Math.max(group.mtimeMs, stat.mtimeMs);
    groups.set(m[1]!, group);
  }
  const cutoff = now() - CHART_ARTIFACT_TTL_MS;
  const live: { key: string; size: number; mtimeMs: number }[] = [];
  for (const [key, group] of groups) {
    if (group.mtimeMs < cutoff) {
      await removeArtifactGroup(key);
    } else {
      live.push({ key, size: group.size, mtimeMs: group.mtimeMs });
    }
  }
  let total = live.reduce((sum, g) => sum + g.size, 0);
  if (total <= CHART_ARTIFACT_CACHE_MAX_BYTES) return;
  for (const g of live.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= CHART_ARTIFACT_CACHE_MAX_BYTES) break;
    await removeArtifactGroup(g.key);
    total -= g.size;
  }
}

export class ChartService {
  constructor(
    private readonly broker: DocumentBroker,
    private readonly onChanged: (event: DocumentChangeEvent) => void,
    private readonly opts: ChartServiceOptions = {},
  ) {}

  private get now(): () => number {
    return this.opts.now ?? (() => Date.now());
  }

  async resolve(request: ChartResolveRequest): Promise<ChartSnapshot> {
    return resolveChart(request);
  }

  async resolveBatch(input: {
    documentPath: string;
    documentContent?: string;
    inputs: ChartInput[];
  }): Promise<{ snapshots: ChartSnapshot[] }> {
    if (!Array.isArray(input.inputs)) {
      throw new DocumentError("invalid", "inputs must be an array of chart inputs");
    }
    if (input.inputs.length > 100) {
      throw new DocumentError("too-large", "Batch exceeds 100 chart inputs");
    }
    const session = await createChartResolveSession(input.documentPath);
    const snapshots: ChartSnapshot[] = [];
    let total = 0;
    for (const chartInput of input.inputs) {
      const snapshot = await session.resolve(chartInput, input.documentContent);
      total += Buffer.byteLength(JSON.stringify(snapshot), "utf8");
      if (total > 20 * 1024 * 1024) {
        throw new DocumentError("too-large", "Batch snapshots exceed the 20MB limit");
      }
      snapshots.push(snapshot);
    }
    return { snapshots };
  }

  private async resolveSpecForWrite(
    virtualPath: string,
    input: ChartInput,
  ): Promise<{ spec: ChartSpec; normalized: string; dest: { virtualPath: string; absPath: string } }> {
    const normalized = normalizeVirtualPath(virtualPath);
    if (!normalized || !normalized.toLowerCase().endsWith(".chart.json")) {
      throw new DocumentError("invalid", "Chart files must use the .chart.json suffix");
    }
    const rooms = await listRoomPaths();
    const roomPath = chartRoomOf(normalized, rooms);
    const result = validateChart(input);
    if (!result.ok) {
      throw new DocumentError("invalid", "Chart spec failed validation", { errors: result.errors });
    }
    if ("src" in result.value) {
      throw new DocumentError("invalid", "Chart files must contain a spec, not a reference");
    }
    const spec = result.value as ChartSpec;
    const dest = await authorizeChartPath(normalized, roomPath, rooms, { write: true });
    const ctx = prospectiveChartContext(normalized, dest.absPath, roomPath, rooms);
    await resolveChartSpecForFile(ctx, spec);
    return { spec, normalized, dest };
  }

  private async authorizedDestination(virtualPath: string, roomPath: string) {
    const rooms = await listRoomPaths();
    return authorizeChartPath(virtualPath, roomPath, rooms, { write: true });
  }

  async create(input: {
    virtualPath: string;
    spec: ChartInput;
    actor?: DocumentActor | null;
  }): Promise<{ virtualPath: string; revision: string; size: number }> {
    const actor = validateActor(input.actor);
    const { spec, normalized, dest } = await this.resolveSpecForWrite(input.virtualPath, input.spec);
    await fs.mkdir(path.dirname(dest.absPath), { recursive: true });
    const bytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
    const committed = await this.broker.withPathLock(dest.absPath, () =>
      commitBytes({
        absPath: dest.absPath,
        bytes,
        expectedRevision: null,
        signatureCheck: "json",
      }));
    await this.broker.recordCommit(dest.absPath, committed.revision, committed.size);
    this.onChanged({ virtualPath: normalized, revision: committed.revision, actor, op: "save" });
    return { virtualPath: normalized, revision: committed.revision, size: committed.size };
  }

  async update(input: {
    virtualPath: string;
    spec: ChartInput;
    baseRevision: string;
    actor?: DocumentActor | null;
  }): Promise<{ virtualPath: string; revision: string; size: number }> {
    const actor = validateActor(input.actor);
    if (!input.baseRevision) {
      throw new DocumentError("invalid", "baseRevision is required");
    }
    const { spec, normalized, dest } = await this.resolveSpecForWrite(input.virtualPath, input.spec);
    if (!(await fileExists(dest.absPath))) {
      throw new DocumentError("not-found", `Chart file does not exist: ${normalized}`);
    }
    const bytes = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`, "utf8");
    const committed = await this.broker.withPathLock(dest.absPath, () =>
      commitBytes({
        absPath: dest.absPath,
        bytes,
        expectedRevision: input.baseRevision,
        signatureCheck: "json",
      }));
    await this.broker.recordCommit(dest.absPath, committed.revision, committed.size);
    this.onChanged({ virtualPath: normalized, revision: committed.revision, actor, op: "save" });
    return { virtualPath: normalized, revision: committed.revision, size: committed.size };
  }

  private async scopeFor(documentVirtualPath: string): Promise<ArtifactScope> {
    const doc = await resolveChartDocumentPath(documentVirtualPath);
    const root = (await realpathSafe(DATA_DIR)) ?? path.resolve(DATA_DIR);
    return { documentPath: doc.virtualPath, root: stableHashHex(root) };
  }

  private prepareRender(
    request: ChartRenderRequest,
    snapshot: ChartSnapshot,
    scope: ArtifactScope,
  ): { context: ChartRenderContext; key: string; ext: string } {
    if (request.format !== "svg" && request.format !== "png") {
      throw new DocumentError("invalid", 'Chart render format must be "svg" or "png"');
    }
    if (isGlType(snapshot.chart.type) && request.format !== "png") {
      throw new DocumentError("unsupported", "WebGL charts support PNG snapshots, not SVG");
    }
    let context: ChartRenderContext;
    try {
      context = chartRenderContext(snapshot.chart, {
        width: request.width,
        height: request.height,
        theme: request.theme,
      });
    } catch (err) {
      throw new DocumentError("invalid", err instanceof Error ? err.message : String(err));
    }
    const key = artifactKeyOf(snapshot.id, request.format, context, scope);
    return { context, key, ext: request.format };
  }

  private publishLocks = new Map<string, Promise<void>>();

  private async withPublishLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.publishLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const chained = prior.then(() => gate);
    this.publishLocks.set(key, chained);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.publishLocks.get(key) === chained) this.publishLocks.delete(key);
    }
  }

  private async publishArtifact(args: {
    key: string;
    format: "svg" | "png";
    width: number;
    height: number;
    snapshot: ChartSnapshot;
    documentPath: string;
    from: string;
    move?: boolean;
  }): Promise<void> {
    const meta: ArtifactMeta = {
      version: 1,
      key: args.key,
      format: args.format,
      snapshotId: args.snapshot.id,
      width: args.width,
      height: args.height,
      documentPath: args.documentPath,
      sources: args.snapshot.sources,
      createdAt: new Date(this.now()).toISOString(),
    };
    await fs.mkdir(CHART_ARTIFACT_CACHE_DIR, { recursive: true });
    await this.withPublishLock(args.key, async () => {
      const artTmp = path.join(CHART_ARTIFACT_CACHE_DIR, `.${args.key}.${args.format}.tmp`);
      const snapTmp = path.join(CHART_ARTIFACT_CACHE_DIR, `.${args.key}.snap.tmp`);
      const metaTmp = path.join(CHART_ARTIFACT_CACHE_DIR, `.${args.key}.meta.tmp`);
      try {
        if (args.move) {
          try {
            await fs.rename(args.from, artTmp);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
            await fs.copyFile(args.from, artTmp);
            await fs.rm(args.from, { force: true });
          }
        } else {
          await fs.copyFile(args.from, artTmp);
        }
        await fs.writeFile(snapTmp, JSON.stringify(args.snapshot));
        await fs.writeFile(metaTmp, JSON.stringify(meta));
        await this.opts.publishHook?.(args.key);
        await fs.rename(artTmp, path.join(CHART_ARTIFACT_CACHE_DIR, `${args.key}.${args.format}`));
        await fs.rename(snapTmp, path.join(CHART_ARTIFACT_CACHE_DIR, `${args.key}.snapshot.json`));
        await fs.rename(metaTmp, path.join(CHART_ARTIFACT_CACHE_DIR, `${args.key}.json`));
      } catch (err) {
        await Promise.all([
          fs.rm(artTmp, { force: true }),
          fs.rm(snapTmp, { force: true }),
          fs.rm(metaTmp, { force: true }),
        ]).catch(() => {});
        throw err;
      }
    });
    await evictChartCache(this.now);
  }

  private async commitArtifact(
    job: DocumentJob,
    meta: { format: "svg" | "png"; width: number; height: number; byteLength: number },
    staged: string,
    key: string,
    snapshot: ChartSnapshot,
    documentPath: string,
  ): Promise<JobResult> {
    if (job.status === "cancelled") {
      throw new DocumentError("cancelled", "Job cancelled");
    }
    await this.publishArtifact({
      key,
      format: meta.format,
      width: meta.width,
      height: meta.height,
      snapshot,
      documentPath,
      from: staged,
      move: true,
    });
    if (this.broker.jobs.get(job.jobId)?.status === "cancelled") {
      throw new DocumentError("cancelled", "Job cancelled");
    }
    return {
      chartArtifactKey: key,
      snapshotId: snapshot.id,
      format: meta.format,
      width: meta.width,
      height: meta.height,
      size: meta.byteLength,
    };
  }

  private async runRenderJob(
    job: DocumentJob,
    snapshotPath: string,
    outputPath: string,
    format: "svg" | "png",
    context: ChartRenderContext,
    testDelayMs?: number,
  ): Promise<{ format: "svg" | "png"; width: number; height: number; byteLength: number }> {
    const snapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8")) as ChartSnapshot;
    if (isGlType(snapshot.chart.type)) {
      const controller = new AbortController();
      job.onCancel = () => controller.abort();
      if (job.status === "cancelled") controller.abort();
      try {
        const bytes = await renderBrowserChart(snapshot.chart, context, controller.signal);
        controller.signal.throwIfAborted();
        await fs.writeFile(outputPath, bytes);
        return { format, width: context.width, height: context.height, byteLength: bytes.byteLength };
      } finally {
        job.onCancel = undefined;
      }
    }
    return this.broker.run(
      "chartRender",
      { inputPath: snapshotPath, outputPath, format, context, testDelayMs },
      job,
    ) as Promise<{ format: "svg" | "png"; width: number; height: number; byteLength: number }>;
  }

  private jobFailure(err: unknown): DocumentError {
    if (err instanceof DocumentError) return err;
    return new DocumentError("worker-failed", "Chart render worker failed");
  }

  async render(request: ChartRenderRequest): Promise<{ jobId: string }> {
    const snapshot = await resolveChart(request);
    const scope = await this.scopeFor(request.documentPath);
    const { context, key } = this.prepareRender(request, snapshot, scope);
    if (await this.cachedArtifact(key)) {
      const job = this.broker.createJob("chart-render", []);
      job.status = "done";
      job.result = {
        chartArtifactKey: key,
        snapshotId: snapshot.id,
        format: request.format,
        width: context.width,
        height: context.height,
        cached: true,
      };
      this.broker.onJobChange?.(job);
      return { jobId: job.jobId };
    }
    const snapshotPath = this.broker.scratchTempPath(".json");
    const staged = this.broker.scratchTempPath(`.${request.format}`);
    const scratch = [snapshotPath, staged];
    const job = this.broker.createJob("chart-render", scratch);
    this.broker.onJobChange?.(job);
    const deadlineMs = this.opts.renderDeadlineMs ?? RENDER_DEADLINE_MS;
    void (async () => {
      const timer = setTimeout(() => this.broker.cancelJob(job.jobId), deadlineMs);
      try {
        await fs.writeFile(snapshotPath, JSON.stringify(snapshot));
        const meta = await this.runRenderJob(job, snapshotPath, staged, request.format, context, this.opts.testDelayMs);
        job.result = await this.commitArtifact(job, meta, staged, key, snapshot, scope.documentPath);
        job.status = "done";
        this.broker.onJobChange?.(job);
      } catch (err) {
        if (job.status === "cancelled") return;
        job.status = "failed";
        const e = this.jobFailure(err);
        job.error = { code: e.code, message: e.message, details: e.details };
        this.broker.onJobChange?.(job);
      } finally {
        clearTimeout(timer);
        await Promise.all(scratch.map((p) => fs.rm(p, { force: true }).catch(() => {})));
      }
    })();
    return { jobId: job.jobId };
  }

  async export(request: ChartExportRequest): Promise<{ jobId: string }> {
    const actor = validateActor(request.actor);
    const snapshot = await resolveChart(request);
    const scope = await this.scopeFor(request.documentPath);
    const { context, key } = this.prepareRender(request, snapshot, scope);
    const document = await resolveChartDocumentPath(request.documentPath);
    const destVirtual = normalizeVirtualPath(request.destinationVirtualPath);
    const suffix = request.format === "png" ? ".png" : ".svg";
    if (!destVirtual.toLowerCase().endsWith(suffix)) {
      throw new DocumentError("invalid", `Chart export destination must be a ${suffix} path`);
    }
    const dest = await this.authorizedDestination(destVirtual, document.roomPath);
    const snapshotPath = this.broker.scratchTempPath(".json");
    const outputPath = this.broker.scratchTempPath(suffix);
    const scratch = [snapshotPath, outputPath];
    const job = this.broker.createJob("chart-export", scratch);
    this.broker.onJobChange?.(job);
    const deadlineMs = this.opts.exportDeadlineMs ?? EXPORT_DEADLINE_MS;
    void (async () => {
      const timer = setTimeout(() => this.broker.cancelJob(job.jobId), deadlineMs);
      try {
        await fs.writeFile(snapshotPath, JSON.stringify(snapshot));
        const meta = await this.runRenderJob(job, snapshotPath, outputPath, request.format, context, this.opts.testDelayMs);
        if (job.status === "cancelled") return;
        await this.broker.withPathLock(dest.absPath, async () => {
          if (job.status === "cancelled") return;
          job.committing = true;
          clearTimeout(timer);
          try {
            let expectedRevision: string | null = null;
            if (await fileExists(dest.absPath)) {
              if (!request.baseRevision) {
                throw new DocumentError("conflict", "Destination exists; supply baseRevision to overwrite", {});
              }
              expectedRevision = request.baseRevision;
            }
            await fs.mkdir(path.dirname(dest.absPath), { recursive: true });
            const committed = await commitBytes({
              absPath: dest.absPath,
              tempPath: outputPath,
              expectedRevision,
              signatureCheck: request.format,
            });
            await this.opts.commitHook?.(job);
            try {
              await this.publishArtifact({
                key,
                format: meta.format,
                width: meta.width,
                height: meta.height,
                snapshot,
                documentPath: scope.documentPath,
                from: dest.absPath,
              });
            } catch (cacheErr) {
              console.warn("[charts] artifact cache publication failed", cacheErr);
            }
            await this.broker.recordCommit(dest.absPath, committed.revision, committed.size);
            this.onChanged({
              virtualPath: dest.virtualPath,
              revision: committed.revision,
              actor,
              op: "generate",
            });
            job.result = {
              chartArtifactKey: key,
              snapshotId: snapshot.id,
              format: meta.format,
              width: meta.width,
              height: meta.height,
              createdPaths: [dest.virtualPath],
              revision: committed.revision,
              size: committed.size,
              mutationRecorded: actor.kind === "agent",
            };
            job.status = "done";
            this.broker.onJobChange?.(job);
          } finally {
            job.committing = false;
          }
        });
      } catch (err) {
        if (job.status === "cancelled") return;
        job.status = "failed";
        const e = this.jobFailure(err);
        job.error = { code: e.code, message: e.message, details: e.details };
        this.broker.onJobChange?.(job);
      } finally {
        clearTimeout(timer);
        await Promise.all(scratch.map((p) => fs.rm(p, { force: true }).catch(() => {})));
      }
    })();
    return { jobId: job.jobId };
  }

  private async reauthorizeArtifact(meta: ArtifactMeta): Promise<void> {
    const document = await resolveChartDocumentPath(meta.documentPath);
    const rooms = await listRoomPaths();
    for (const source of meta.sources) {
      await authorizeChartPath(source.path, document.roomPath, rooms, { write: false });
    }
  }

  private validateArtifactMeta(meta: unknown, key: string): ArtifactMeta {
    const m = meta as Partial<ArtifactMeta> | null;
    const sourcesOk = Array.isArray(m?.sources)
      && m.sources.every(
        (s) => typeof s === "object" && s !== null
          && typeof (s as { path?: unknown }).path === "string"
          && typeof (s as { sha256?: unknown }).sha256 === "string",
      );
    if (
      !m || m.version !== 1 || m.key !== key
      || (m.format !== "svg" && m.format !== "png")
      || typeof m.snapshotId !== "string" || m.snapshotId.length !== 64
      || typeof m.width !== "number" || !Number.isFinite(m.width) || m.width <= 0
      || typeof m.height !== "number" || !Number.isFinite(m.height) || m.height <= 0
      || typeof m.documentPath !== "string" || !m.documentPath
      || typeof m.createdAt !== "string"
      || !sourcesOk
    ) {
      throw new DocumentError("invalid", "Chart artifact metadata is malformed");
    }
    return m as ArtifactMeta;
  }

  private async loadArtifactMeta(key: string): Promise<{ meta: ArtifactMeta; artifactPath: string }> {
    if (!/^[a-f0-9]{64}$/.test(key)) {
      throw new DocumentError("invalid", "Malformed chart artifact key");
    }
    const metaPath = path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.json`);
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(metaPath, "utf8"));
    } catch {
      throw new DocumentError("not-found", "Chart artifact not found or expired");
    }
    const meta = this.validateArtifactMeta(raw, key);
    const artifactPath = path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.${meta.format}`);
    const stat = await fs.stat(artifactPath).catch(() => null);
    if (!stat?.isFile() || stat.mtimeMs < this.now() - CHART_ARTIFACT_TTL_MS) {
      throw new DocumentError("not-found", "Chart artifact not found or expired");
    }
    if (!(await fileExists(path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.snapshot.json`)))) {
      throw new DocumentError("not-found", "Chart artifact not found or expired");
    }
    return { meta, artifactPath };
  }

  private async cachedArtifact(key: string): Promise<boolean> {
    try {
      await this.loadArtifactMeta(key);
      return true;
    } catch {
      return false;
    }
  }

  async artifact(key: string): Promise<{
    absPath: string;
    contentType: string;
    format: "svg" | "png";
    snapshotId: string;
    width: number;
    height: number;
  }> {
    const { meta, artifactPath } = await this.loadArtifactMeta(key);
    await this.reauthorizeArtifact(meta);
    return {
      absPath: artifactPath,
      contentType: artifactContentType(meta.format),
      format: meta.format,
      snapshotId: meta.snapshotId,
      width: meta.width,
      height: meta.height,
    };
  }

  async artifactSnapshot(key: string): Promise<ChartSnapshot> {
    const { meta } = await this.loadArtifactMeta(key);
    await this.reauthorizeArtifact(meta);
    const snapshotPath = path.join(CHART_ARTIFACT_CACHE_DIR, `${key}.snapshot.json`);
    let snapshot: ChartSnapshot;
    try {
      snapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8")) as ChartSnapshot;
    } catch {
      throw new DocumentError("not-found", "Chart artifact snapshot not found or expired");
    }
    return snapshot;
  }
}
