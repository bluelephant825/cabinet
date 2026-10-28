/**
 * DocumentService — application-level document API for the daemon.
 *
 * Every write follows: authorizeDocumentPath(write) → path mutex → commitBytes.
 * Engine work happens in pooled worker processes via the broker; this layer
 * only orchestrates policy, revisions, sessions, and jobs.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { validateActor } from "../../src/lib/documents/actor";
import { authorizeCompositionPath, authorizeDocumentPath } from "../../src/lib/documents/policy";
import {
  migrateComposition,
  validateComposition,
  type PdfComposition,
  type PdfNode,
} from "../../src/lib/documents/pdf-composition";
import {
  PDFCN_CATALOG_VERSION,
  PDFCN_RENDERER,
  PDF_COMPONENTS,
  PDF_THEMES,
} from "../../src/lib/documents/pdf-component-catalog";
import { PDF_BLOCKS, PDF_BLOCK_SOURCE } from "../../src/lib/documents/pdf-block-catalog";
import type { PdfPreviewLayout } from "../../src/lib/documents/pdf-preview-layout";
import { CABINET_INTERNAL_DIR, virtualPathFromFs } from "../../src/lib/storage/path-utils";
import { DocumentError } from "../../src/lib/documents/errors";
import { fileExists } from "../../src/lib/storage/fs-operations";
import {
  commitBytes,
  readWithRevision,
  stageTempPathFor,
  setBeforeCommitHook,
  setCommitFailedHook,
} from "./persistence";
import {
  recoveryBeforeCommit,
  recoveryCommitFailed,
  noteSessionOpened,
  noteSessionClosed,
  listRecovery,
  readRecoveryBlob,
  saveDraft,
  clearDraft,
  evictIfNeeded,
  recoveryUsage,
} from "./recovery";
import { DocumentBroker, type DocumentSession } from "./broker";
import { ChartService, type ChartExportRequest, type ChartRenderRequest } from "./charts/service";
import { ChartInsertionService } from "./charts/insert";
import { DocumentExportService, type ExportMarkdownRequest } from "./charts/document-export";
import { createChartResolveSession } from "./charts/resolve";
import type { ChartInput, ChartResolveRequest, ChartSnapshot, PreparedChartImage } from "../../src/lib/charts/types";
import { isGlType } from "../../src/lib/charts/gallery-types";
import { collectChartPlacements, compositionChartPlacement, compositionPageSize } from "./charts/pdf-layout";
import { prepareChartImage } from "./charts/prepared-image";
import { selectOcrProvider } from "./ocr/registry";
import { xlsxSidecarAvailable } from "./xlsx-sidecar-path";
import type {
  ConvertPlanResult,
  ConvertRequest,
  FontListResult,
  ConvertTarget,
  InspectResult,
  JobInfo,
  JobResult,
  OpenRequest,
  OpenResult,
  PatchRequest,
  PatchResult,
  ReadResult,
  SaveCopyRequest,
  SaveCopyResult,
  SearchResult,
  DocumentActor,
  DocxDocumentModel,
  DocxLoadRequest,
  DocxSaveRequest,
  DocxSaveResult,
  PdfGeometryResult,
  XlsxDocumentModel,
  XlsxLoadRequest,
  XlsxSaveRequest,
  XlsxSaveResult,
  PptxDocumentModel,
  PptxLoadRequest,
  PptxSaveRequest,
  PptxSaveResult,
} from "../../src/lib/documents/types";

/** Cheap trailer/head scan for a PDF /Encrypt dictionary — good enough to
    gate the editor; PDFium gives the authoritative answer on load. */
function looksEncryptedPdf(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4096))).toString("latin1");
  const tail = Buffer.from(bytes.subarray(Math.max(0, bytes.length - 128 * 1024))).toString(
    "latin1",
  );
  return /\/Encrypt\b/.test(head) || /\/Encrypt\b/.test(tail);
}

const PDF_PREVIEW_CACHE_DIR = path.join(CABINET_INTERNAL_DIR, "documents", "preview-cache");
const PDF_GENERATION_META_DIR = path.join(CABINET_INTERNAL_DIR, "documents", "generation");

interface ResolvedTarget {
  session?: DocumentSession;
  virtualPath: string;
  absPath: string;
  format: "docx" | "pdf" | "xlsx" | "pptx";
}

export interface DocumentChangeEvent {
  virtualPath: string;
  revision: string;
  actor: DocumentActor;
  op: "patch" | "save" | "save-copy" | "convert" | "restore" | "generate";
}

export interface DocumentServiceCallbacks {
  onDocumentChanged?: (e: DocumentChangeEvent) => void;
  onJobChanged?: (job: JobInfo) => void;
  /**
   * Agent-actor commits only. The daemon wires this to history `recordMutation`
   * + a Next tree-cache invalidation, because agent calls (cabinet-documents)
   * bypass the Next routes that record user mutations. User-actor commits
   * never fire this — the Next route still records those.
   */
  onAgentMutation?: (e: DocumentChangeEvent & { actor: { kind: "agent"; id: string; runId?: string } }) => void;
}

export class DocumentService {
  private importQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly broker = new DocumentBroker(),
    private readonly callbacks: DocumentServiceCallbacks = {},
  ) {
    this.broker.start();
    // Step 3: recovery copies ride the persistence hooks.
    setBeforeCommitHook(recoveryBeforeCommit);
    setCommitFailedHook(recoveryCommitFailed);
    this.broker.onJobChange = (job) => this.callbacks.onJobChanged?.(this.broker.jobInfo(job.jobId));
    void evictIfNeeded();
  }

  private changed(ev: DocumentChangeEvent): void {
    try {
      this.callbacks.onDocumentChanged?.(ev);
    } catch {
      /* subscriber errors must not fail the commit */
    }
    if (ev.actor.kind === "agent") {
      try {
        this.callbacks.onAgentMutation?.(
          ev as DocumentChangeEvent & { actor: { kind: "agent"; id: string; runId?: string } },
        );
      } catch {
        /* history/notify failures must not fail the commit */
      }
    }
  }

  // ── open / sessions ───────────────────────────────────────────────────

  async open(input: OpenRequest): Promise<OpenResult> {
    validateActor(input.actor);
    const auth = await authorizeDocumentPath(input.virtualPath, { write: false });
    const { bytes, revision } = await readWithRevision(auth.absPath);
    if (auth.format === "xlsx" && xlsxSidecarAvailable()) {
      await this.broker.run("xlsxPrewarm", {});
    }
    const session = this.broker.openSession({
      virtualPath: input.virtualPath,
      absPath: auth.absPath,
      format: auth.format,
      revision,
    });
    noteSessionOpened(auth.absPath, session.sessionId);
    // Encrypted PDFs can't be edited by the PDFium patch path — flag them
    // read-only up front so hosts render the fallback viewer instead of
    // letting the user produce saves that will fail.
    const readOnlyReason =
      auth.readOnlyReason ??
      (auth.format === "pdf" && looksEncryptedPdf(bytes)
        ? "PDF is encrypted or password-protected"
        : auth.format === "xlsx" && !xlsxSidecarAvailable()
          ? `XLSX editing helper is unavailable for ${process.platform}-${process.arch}`
          : undefined);
    return {
      sessionId: session.sessionId,
      virtualPath: input.virtualPath,
      format: auth.format,
      revision,
      size: bytes.byteLength,
      capabilities: { edit: !readOnlyReason, convert: auth.format === "pdf" },
      readOnlyReason,
    };
  }

  close(sessionId: string): { closed: true } {
    const session = this.broker.sessions.get(sessionId);
    this.broker.closeSession(sessionId);
    if (session) void noteSessionClosed(session.absPath, sessionId);
    return { closed: true };
  }

  private async resolveTarget(input: {
    sessionId?: string;
    virtualPath?: string;
  }): Promise<ResolvedTarget> {
    if (input.sessionId) {
      const session = this.broker.touchSession(input.sessionId);
      return {
        session,
        virtualPath: session.virtualPath,
        absPath: session.absPath,
        format: session.format,
      };
    }
    if (!input.virtualPath) {
      throw new DocumentError("invalid", "Provide sessionId or virtualPath");
    }
    const auth = await authorizeDocumentPath(input.virtualPath, { write: false });
    return { virtualPath: input.virtualPath, absPath: auth.absPath, format: auth.format };
  }

  // ── read-side ops (serialized on the same mutex for a consistent read) ──

  async inspect(input: { sessionId?: string; virtualPath?: string }): Promise<InspectResult> {
    const t = await this.resolveTarget(input);
    return this.broker.withPathLock(t.absPath, () =>
      this.broker.run("inspect", { inputPath: t.absPath, format: t.format }),
    ) as Promise<InspectResult>;
  }

  async read(input: {
    sessionId?: string;
    virtualPath?: string;
    page?: number;
    paragraphRange?: [number, number];
  }): Promise<ReadResult> {
    const t = await this.resolveTarget(input);
    return this.broker.withPathLock(t.absPath, () =>
      this.broker.run("read", {
        inputPath: t.absPath,
        format: t.format,
        page: input.page,
        paragraphRange: input.paragraphRange,
      }),
    ) as Promise<ReadResult>;
  }

  async pdfPageGeometry(input: {
    sessionId?: string;
    virtualPath?: string;
    pages?: number[];
  }): Promise<PdfGeometryResult> {
    const t = await this.resolveTarget(input);
    if (t.format !== "pdf") {
      throw new DocumentError("unsupported", "Geometry is only available for PDF documents");
    }
    return this.broker.withPathLock(t.absPath, () =>
      this.broker.run("pdfPageGeometry", { inputPath: t.absPath, pages: input.pages }),
    ) as Promise<PdfGeometryResult>;
  }

  /** Installed-font inventory for the editor font pickers — sessionless. */
  async listFonts(): Promise<FontListResult> {
    return this.broker.run("listFonts", {}) as Promise<FontListResult>;
  }

  async search(input: {
    sessionId?: string;
    virtualPath?: string;
    query: string;
  }): Promise<SearchResult> {
    const t = await this.resolveTarget(input);
    return this.broker.withPathLock(t.absPath, () =>
      this.broker.run("search", { inputPath: t.absPath, format: t.format, query: input.query }),
    ) as Promise<SearchResult>;
  }

  // ── mutations ─────────────────────────────────────────────────────────

  async applyPatch(input: PatchRequest): Promise<PatchResult> {
    validateActor(input.actor);
    const session = this.broker.touchSession(input.sessionId);
    if (!input.baseRevision) {
      throw new DocumentError("invalid", "baseRevision is required");
    }
    await authorizeDocumentPath(session.virtualPath, { write: true });
    return this.broker.withPathLock(session.absPath, async () => {
      const current = await readWithRevision(session.absPath);
      if (current.revision !== input.baseRevision) {
        throw new DocumentError("conflict", "Document changed since baseRevision", {
          currentRevision: current.revision,
        });
      }
      const outputPath = this.broker.tempPathFor(session.absPath);
      const result = (await this.broker.run("applyPatch", {
        inputPath: session.absPath,
        outputPath,
        format: session.format,
        ops: input.ops,
      })) as { applied: number; diagnostics: { index: number; code: string; message: string }[] };
      try {
        const committed = await commitBytes({
          absPath: session.absPath,
          tempPath: outputPath,
          expectedRevision: input.baseRevision,
        });
        session.revision = committed.revision;
        session.lastSeenAt = new Date();
        await this.broker.recordCommit(session.absPath, committed.revision, committed.size);
        this.changed({
          virtualPath: session.virtualPath,
          revision: committed.revision,
          actor: validateActor(input.actor),
          op: "patch",
        });
        return {
          revision: committed.revision,
          applied: result.applied,
          diagnostics: result.diagnostics,
          virtualPath: session.virtualPath,
        };
      } finally {
        await fs.rm(outputPath, { force: true }).catch(() => {});
      }
    });
  }

  // ── DOCX editor model / save plan (Step 4) ─────────────────────────────

  async docxLoad(input: DocxLoadRequest): Promise<DocxDocumentModel> {
    const session = this.broker.touchSession(input.sessionId);
    if (session.format !== "docx") {
      throw new DocumentError("unsupported", "docx load is only available for .docx sessions");
    }
    return this.broker.withPathLock(session.absPath, () =>
      this.broker.run("docxLoad", { inputPath: session.absPath }),
    ) as Promise<DocxDocumentModel>;
  }

  async docxSave(input: DocxSaveRequest): Promise<DocxSaveResult> {
    const actor = validateActor(input.actor);
    const session = this.broker.touchSession(input.sessionId);
    if (session.format !== "docx") {
      throw new DocumentError("unsupported", "docx save is only available for .docx sessions");
    }
    if (!input.baseRevision) {
      throw new DocumentError("invalid", "baseRevision is required");
    }
    await authorizeDocumentPath(session.virtualPath, { write: true });
    return this.broker.withPathLock(session.absPath, async () => {
      const outputPath = this.broker.tempPathFor(session.absPath);
      // The worker re-parses inputPath and applies the plan to CURRENT bytes;
      // commitBytes then rejects the write if they no longer match baseRevision.
      await this.broker.run("docxSave", {
        inputPath: session.absPath,
        outputPath,
        plan: input.plan,
      });
      try {
        const committed = await commitBytes({
          absPath: session.absPath,
          tempPath: outputPath,
          expectedRevision: input.baseRevision,
        });
        session.revision = committed.revision;
        session.lastSeenAt = new Date();
        await this.broker.recordCommit(session.absPath, committed.revision, committed.size);
        this.changed({
          virtualPath: session.virtualPath,
          revision: committed.revision,
          actor,
          op: "save",
        });
        return { revision: committed.revision, virtualPath: session.virtualPath };
      } finally {
        await fs.rm(outputPath, { force: true }).catch(() => {});
      }
    });
  }

  // ── XLSX editor model / save plan ──────────────────────────────────────

  async xlsxLoad(input: XlsxLoadRequest): Promise<XlsxDocumentModel> {
    const session = this.broker.touchSession(input.sessionId);
    if (session.format !== "xlsx") {
      throw new DocumentError("unsupported", "xlsx load is only available for .xlsx sessions");
    }
    return this.broker.withPathLock(session.absPath, () =>
      this.broker.run("xlsxLoad", { inputPath: session.absPath }),
    ) as Promise<XlsxDocumentModel>;
  }

  async xlsxSave(input: XlsxSaveRequest): Promise<XlsxSaveResult> {
    const actor = validateActor(input.actor);
    const session = this.broker.touchSession(input.sessionId);
    if (session.format !== "xlsx") {
      throw new DocumentError("unsupported", "xlsx save is only available for .xlsx sessions");
    }
    if (!input.baseRevision) throw new DocumentError("invalid", "baseRevision is required");
    await authorizeDocumentPath(session.virtualPath, { write: true });
    return this.broker.withPathLock(session.absPath, async () => {
      const outputPath = this.broker.tempPathFor(session.absPath);
      await this.broker.run("xlsxSave", {
        inputPath: session.absPath,
        outputPath,
        plan: input.plan,
      });
      try {
        const committed = await commitBytes({
          absPath: session.absPath,
          tempPath: outputPath,
          expectedRevision: input.baseRevision,
        });
        session.revision = committed.revision;
        session.lastSeenAt = new Date();
        await this.broker.recordCommit(session.absPath, committed.revision, committed.size);
        this.changed({
          virtualPath: session.virtualPath,
          revision: committed.revision,
          actor,
          op: "save",
        });
        return { revision: committed.revision, virtualPath: session.virtualPath };
      } finally {
        await fs.rm(outputPath, { force: true }).catch(() => {});
      }
    });
  }

  async pptxLoad(input: PptxLoadRequest): Promise<PptxDocumentModel> {
    const session = this.broker.touchSession(input.sessionId);
    if (session.format !== "pptx") {
      throw new DocumentError("unsupported", "pptx load is only available for .pptx sessions");
    }
    return this.broker.withPathLock(session.absPath, () =>
      this.broker.run("pptxLoad", { inputPath: session.absPath }),
    ) as Promise<PptxDocumentModel>;
  }

  async pptxSave(input: PptxSaveRequest): Promise<PptxSaveResult> {
    const actor = validateActor(input.actor);
    const session = this.broker.touchSession(input.sessionId);
    if (session.format !== "pptx") {
      throw new DocumentError("unsupported", "pptx save is only available for .pptx sessions");
    }
    if (!input.baseRevision) throw new DocumentError("invalid", "baseRevision is required");
    await authorizeDocumentPath(session.virtualPath, { write: true });
    return this.broker.withPathLock(session.absPath, async () => {
      const outputPath = this.broker.tempPathFor(session.absPath);
      await this.broker.run("pptxSave", {
        inputPath: session.absPath,
        outputPath,
        plan: input.plan,
      });
      try {
        const committed = await commitBytes({
          absPath: session.absPath,
          tempPath: outputPath,
          expectedRevision: input.baseRevision,
        });
        session.revision = committed.revision;
        session.lastSeenAt = new Date();
        await this.broker.recordCommit(session.absPath, committed.revision, committed.size);
        this.changed({
          virtualPath: session.virtualPath,
          revision: committed.revision,
          actor,
          op: "save",
        });
        return { revision: committed.revision, virtualPath: session.virtualPath };
      } finally {
        await fs.rm(outputPath, { force: true }).catch(() => {});
      }
    });
  }

  /** Stage path for an upload body — caller streams bytes here, then calls `save`. */
  async prepareSaveTarget(virtualPath: string): Promise<{ absPath: string; tempPath: string }> {
    const auth = await authorizeDocumentPath(virtualPath, { write: true });
    return { absPath: auth.absPath, tempPath: stageTempPathFor(auth.absPath) };
  }

  /** Commit a body previously streamed to `tempPath` (from prepareSaveTarget). */
  async save(input: {
    virtualPath: string;
    baseRevision: string | null;
    tempPath: string;
    actor?: DocumentActor;
  }): Promise<{ revision: string; size: number }> {
    validateActor(input.actor);
    const auth = await authorizeDocumentPath(input.virtualPath, { write: true });
    const committed = await this.broker.withPathLock(auth.absPath, () =>
      commitBytes({
        absPath: auth.absPath,
        tempPath: input.tempPath,
        expectedRevision: input.baseRevision,
      }),
    );
    await this.broker.recordCommit(auth.absPath, committed.revision, committed.size);
    this.changed({
      virtualPath: input.virtualPath,
      revision: committed.revision,
      actor: validateActor(input.actor),
      op: "save",
    });
    return committed;
  }

  private async withImportQueue<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.importQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.importQueue = previous.then(() => gate);
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }

  async importStaged(input: {
    destinationVirtualPath: string;
    tempPath: string;
    actor?: DocumentActor;
  }): Promise<SaveCopyResult> {
    return this.withImportQueue(async () => {
      const actor = validateActor(input.actor);
      const dest = await this.collisionFreePath(input.destinationVirtualPath);
      await fs.mkdir(path.dirname(dest.absPath), { recursive: true });
      const committed = await this.broker.withPathLock(dest.absPath, () =>
        commitBytes({ absPath: dest.absPath, tempPath: input.tempPath, expectedRevision: null }),
      );
      await this.broker.recordCommit(dest.absPath, committed.revision, committed.size);
      this.changed({ virtualPath: dest.virtualPath, revision: committed.revision, actor, op: "save-copy" });
      return { virtualPath: dest.virtualPath, revision: committed.revision, size: committed.size };
    });
  }

  async importText(input: {
    destinationVirtualPath: string;
    bytes: Uint8Array;
    actor?: DocumentActor;
  }): Promise<SaveCopyResult> {
    return this.withImportQueue(async () => {
      const actor = validateActor(input.actor);
      const dest = await this.collisionFreeCompositionPath(input.destinationVirtualPath);
      await fs.mkdir(path.dirname(dest.absPath), { recursive: true });
      const committed = await this.broker.withPathLock(dest.absPath, () =>
        commitBytes({ absPath: dest.absPath, bytes: input.bytes, expectedRevision: null, signatureCheck: "utf8" }),
      );
      await this.broker.recordCommit(dest.absPath, committed.revision, committed.size);
      this.changed({ virtualPath: dest.virtualPath, revision: committed.revision, actor, op: "save-copy" });
      return { virtualPath: dest.virtualPath, revision: committed.revision, size: committed.size };
    });
  }

  async saveCopy(input: SaveCopyRequest): Promise<SaveCopyResult> {
    validateActor(input.actor);
    const src = await authorizeDocumentPath(input.virtualPath, { write: false });
    const { bytes, revision } = await readWithRevision(src.absPath);
    if (input.baseRevision !== revision) {
      throw new DocumentError("conflict", "Document changed since baseRevision", {
        currentRevision: revision,
      });
    }
    const dest = await this.collisionFreePath(input.destinationVirtualPath);
    const committed = await this.broker.withPathLock(dest.absPath, () =>
      commitBytes({ absPath: dest.absPath, bytes, expectedRevision: null }),
    );
    await this.broker.recordCommit(dest.absPath, committed.revision, committed.size);
    this.changed({
      virtualPath: dest.virtualPath,
      revision: committed.revision,
      actor: validateActor(input.actor),
      op: "save-copy",
    });
    return { virtualPath: dest.virtualPath, revision: committed.revision, size: committed.size };
  }

  /**
   * Next free path for `virtualPath`: if taken, inserts ` (2)`, ` (3)`… before
   * the extension. The returned path has already passed write authorization.
   */
  private async collisionFreePath(virtualPath: string): Promise<{ virtualPath: string; absPath: string }> {
    const ext = path.posix.extname(virtualPath);
    const stem = virtualPath.slice(0, virtualPath.length - ext.length);
    for (let i = 0; i < 1000; i++) {
      const candidate = i === 0 ? virtualPath : `${stem} (${i + 1})${ext}`;
      const auth = await authorizeDocumentPath(candidate, { write: true });
      if (!(await fileExists(auth.absPath))) {
        return { virtualPath: candidate, absPath: auth.absPath };
      }
    }
    throw new DocumentError("invalid", "Could not find a free destination name");
  }

  private async collisionFreeCompositionPath(virtualPath: string): Promise<{ virtualPath: string; absPath: string }> {
    const ext = path.posix.extname(virtualPath);
    const stem = virtualPath.slice(0, virtualPath.length - ext.length);
    for (let i = 0; i < 1000; i++) {
      const candidate = i === 0 ? virtualPath : `${stem} (${i + 1})${ext}`;
      const auth = await authorizeCompositionPath(candidate, { write: true });
      if (!(await fileExists(auth.absPath))) return { virtualPath: candidate, absPath: auth.absPath };
    }
    throw new DocumentError("invalid", "Could not find a free destination name");
  }

  // ── convert job ─────────────────────────────────────────────────────────

  /** pdf→docx|md|mdx, docx→md|mdx — everything else is unsupported. */
  private static assertConvertible(sourceFormat: string, target: ConvertTarget): void {
    const ok =
      (sourceFormat === "pdf" && (target === "docx" || target === "md" || target === "mdx")) ||
      (sourceFormat === "docx" && (target === "md" || target === "mdx"));
    if (!ok) {
      throw new DocumentError(
        "unsupported",
        `Cannot convert ${sourceFormat} to ${target} — supported: pdf→docx, pdf→md, pdf→mdx, docx→md, docx→mdx`,
      );
    }
  }

  async convert(input: ConvertRequest): Promise<{ jobId: string }> {
    const actor = validateActor(input.actor);
    const target: ConvertTarget = input.target ?? "docx";
    const src = await authorizeDocumentPath(input.virtualPath, { write: false });
    DocumentService.assertConvertible(src.format, target);
    const { revision } = await readWithRevision(src.absPath);
    if (input.baseRevision !== revision) {
      throw new DocumentError("conflict", "Document changed since baseRevision", {
        currentRevision: revision,
      });
    }
    const srcExt = path.posix.extname(input.virtualPath);
    const stem = input.virtualPath.slice(0, input.virtualPath.length - srcExt.length);
    // Read-only source (gdrive:/read-only mount): the sibling can't be written,
    // so the destination defaults to a Converted/ folder at the cabinet root.
    const roStem = `Converted/${stem.split("/").pop()}`;

    if (target === "docx") {
      const defaultDest = src.readOnlyReason ? `${roStem}.docx` : `${stem}.docx`;
      const dest = await this.collisionFreePath(input.destinationVirtualPath ?? defaultDest);
      const outputPath = this.broker.tempPathFor(dest.absPath);
      const job = this.broker.createJob("convert-pdf-docx", [outputPath]);
      this.broker.onJobChange?.(job); // queued
      void this.runConvertJob(job.jobId, src.absPath, outputPath, dest, actor, {
        languageHints: input.languageHints,
        acknowledgeDegraded: input.acknowledgeDegraded,
      });
      return { jobId: job.jobId };
    }

    // Markdown targets: the .md/.mdx plus a sibling `<stem>-assets/` folder are
    // picked as a pair (`<stem>-1`, `<stem>-2`, … on collision) because the
    // document embeds the folder name in its image refs.
    const baseStem = src.readOnlyReason ? roStem : stem;
    const pair = await this.pickMarkdownDest(baseStem, target, input.destinationVirtualPath);
    const outputPath = this.broker.tempPathFor(pair.dest.absPath);
    const assetsTempDir = this.broker.tempPathFor(pair.assets.absPath);
    const job = this.broker.createJob(
      src.format === "pdf" ? "convert-pdf-markdown" : "convert-docx-markdown",
      [outputPath, assetsTempDir],
    );
    this.broker.onJobChange?.(job); // queued
    void this.runMarkdownConvertJob(
      job.jobId,
      { absPath: src.absPath, format: src.format, virtualPath: input.virtualPath },
      target,
      outputPath,
      pair,
      assetsTempDir,
      actor,
      {
        languageHints: input.languageHints,
        acknowledgeDegraded: input.acknowledgeDegraded,
      },
    );
    return { jobId: job.jobId };
  }

  /** Destination + scan preview for the convert dialog. */
  async convertPlan(virtualPath: string, target: ConvertTarget = "docx"): Promise<ConvertPlanResult> {
    const src = await authorizeDocumentPath(virtualPath, { write: false });
    DocumentService.assertConvertible(src.format, target);
    const srcExt = path.posix.extname(virtualPath);
    const stem = virtualPath.slice(0, virtualPath.length - srcExt.length);
    const roStem = `Converted/${stem.split("/").pop()}`;
    const ocr = await this.ocrCapabilities();

    if (target === "docx") {
      const wanted = src.readOnlyReason ? `${roStem}.docx` : `${stem}.docx`;
      const dest = await this.collisionFreePath(wanted);
      const scan = (await this.broker.run("pdfConvertPlan", {
        inputPath: src.absPath,
      })) as { pageCount: number; scannedPages: number[] };
      return {
        destinationVirtualPath: dest.virtualPath,
        target,
        sourceFormat: src.format,
        pageCount: scan.pageCount,
        scannedPages: scan.scannedPages,
        ocr,
      };
    }

    const baseStem = src.readOnlyReason ? roStem : stem;
    const pair = await this.pickMarkdownDest(baseStem, target);
    if (src.format !== "pdf") {
      return {
        destinationVirtualPath: pair.dest.virtualPath,
        target,
        sourceFormat: src.format,
        assetsVirtualPath: pair.assets.virtualPath,
        pageCount: 0,
        scannedPages: [],
        ocr,
      };
    }
    const scan = (await this.broker.run("pdfConvertPlan", {
      inputPath: src.absPath,
    })) as { pageCount: number; scannedPages: number[] };
    return {
      destinationVirtualPath: pair.dest.virtualPath,
      target,
      sourceFormat: src.format,
      assetsVirtualPath: pair.assets.virtualPath,
      pageCount: scan.pageCount,
      scannedPages: scan.scannedPages,
      ocr,
    };
  }

  /**
   * Collision-free `<stem>.<ext>` + `<stem>-assets/` pair for markdown
   * targets. Both names advance together (`stem-1`, `stem-2`, …) so the
   * assets folder always matches the document stem. Not format-gated: md
   * destinations go through the same path authorizer as other non-document
   * files.
   */
  private async pickMarkdownDest(
    stem: string,
    ext: "md" | "mdx",
    explicit?: string,
  ): Promise<{
    dest: { virtualPath: string; absPath: string };
    assets: { virtualPath: string; absPath: string };
  }> {
    if (explicit) {
      const explicitExt = path.posix.extname(explicit);
      const explicitStem = explicit.slice(0, explicit.length - explicitExt.length);
      const destAuth = await authorizeCompositionPath(explicit, { write: true });
      const assetsAuth = await authorizeCompositionPath(`${explicitStem}-assets`, { write: true });
      if ((await fileExists(destAuth.absPath)) || (await fileExists(assetsAuth.absPath))) {
        return this.pickMarkdownDest(explicitStem, ext);
      }
      return {
        dest: { virtualPath: explicit, absPath: destAuth.absPath },
        assets: { virtualPath: `${explicitStem}-assets`, absPath: assetsAuth.absPath },
      };
    }
    for (let i = 0; i < 1000; i++) {
      const candidate = i === 0 ? stem : `${stem}-${i}`;
      const destAuth = await authorizeCompositionPath(`${candidate}.${ext}`, { write: true });
      const assetsAuth = await authorizeCompositionPath(`${candidate}-assets`, { write: true });
      if (!(await fileExists(destAuth.absPath)) && !(await fileExists(assetsAuth.absPath))) {
        return {
          dest: { virtualPath: `${candidate}.${ext}`, absPath: destAuth.absPath },
          assets: { virtualPath: `${candidate}-assets`, absPath: assetsAuth.absPath },
        };
      }
    }
    throw new DocumentError("invalid", "Could not find a free destination name");
  }

  async ocrCapabilities() {
    return selectOcrProvider().capabilities();
  }

  private async runConvertJob(
    jobId: string,
    inputPath: string,
    outputPath: string,
    dest: { virtualPath: string; absPath: string },
    actor: DocumentActor,
    opts: { languageHints?: string[]; acknowledgeDegraded?: boolean } = {},
  ): Promise<void> {
    const job = this.broker.jobs.get(jobId)!;
    try {
      const meta = (await this.broker.run(
        "convert",
        {
          inputPath,
          outputPath,
          languageHints: opts.languageHints,
          acknowledgeDegraded: opts.acknowledgeDegraded,
        },
        job,
      )) as {
        pageCount: number;
        scannedDocument: boolean;
        warnings: string[];
        pageResults?: unknown[];
        ocr?: { provider: string; version: string } | null;
        degraded?: boolean;
      };
      if (job.status === "cancelled") return;
      // Commit under the destination lock; if the name was taken meanwhile,
      // fall through to the next collision-free name.
      await this.broker.withPathLock(dest.absPath, async () => {
        let target = dest;
        if (await fileExists(dest.absPath)) {
          target = await this.collisionFreePath(dest.virtualPath);
        }
        const committed = await commitBytes({
          absPath: target.absPath,
          tempPath: outputPath,
          expectedRevision: null,
        });
        job.result = {
          virtualPath: target.virtualPath,
          revision: committed.revision,
          size: committed.size,
          pageCount: meta.pageCount,
          pageResults: meta.pageResults as JobResult["pageResults"],
          scannedDocument: meta.scannedDocument,
          warnings: meta.warnings,
          ocr: meta.ocr ?? null,
          degraded: meta.degraded,
          // Agent-actor converts are recorded daemon-side via onAgentMutation —
          // mark them so a Next job poll doesn't record a second mutation.
          mutationRecorded: actor.kind === "agent",
        };
        job.status = "done";
        await this.broker.recordCommit(target.absPath, committed.revision, committed.size);
        this.changed({
          virtualPath: target.virtualPath,
          revision: committed.revision,
          actor,
          op: "convert",
        });
        this.broker.onJobChange?.(job);
      });
    } catch (err) {
      if (job.status === "cancelled") return;
      job.status = "failed";
      const e = err instanceof DocumentError ? err : new DocumentError("worker-failed", String(err));
      job.error = { code: e.code, message: e.message, details: e.details };
      this.broker.onJobChange?.(job);
      await fs.rm(outputPath, { force: true }).catch(() => {});
    }
  }

  /**
   * Markdown conversion: the worker writes the .md/.mdx to `outputPath` and
   * images into `assetsTempDir` (only when ≥1 image). The document references
   * images as `./<assets-folder-name>/<file>` — that token is the only place
   * the folder name appears, so a late collision renames are a string rewrite.
   */
  private async runMarkdownConvertJob(
    jobId: string,
    src: { absPath: string; format: string; virtualPath: string },
    target: "md" | "mdx",
    outputPath: string,
    planned: {
      dest: { virtualPath: string; absPath: string };
      assets: { virtualPath: string; absPath: string };
    },
    assetsTempDir: string,
    actor: DocumentActor,
    opts: { languageHints?: string[]; acknowledgeDegraded?: boolean } = {},
  ): Promise<void> {
    const job = this.broker.jobs.get(jobId)!;
    try {
      const meta = (await this.broker.run(
        "convertMarkdown",
        {
          inputPath: src.absPath,
          sourceFormat: src.format,
          target,
          outputPath,
          assetsTempDir,
          assetsRelPrefix: `./${path.basename(planned.assets.absPath)}/`,
          sourceVirtualPath: src.virtualPath,
          languageHints: opts.languageHints,
          acknowledgeDegraded: opts.acknowledgeDegraded,
        },
        job,
      )) as {
        warnings: string[];
        imageFiles?: string[];
        pageCount?: number;
        pageResults?: unknown[];
        scannedDocument?: boolean;
        ocr?: { provider: string; version: string } | null;
        degraded?: boolean;
      };
      if (job.status === "cancelled") return;

      await this.broker.withPathLock(planned.dest.absPath, async () => {
        // Late collision: re-pick the name pair and rewrite the folder token.
        let pair = planned;
        if (
          (await fileExists(planned.dest.absPath)) ||
          (await fileExists(planned.assets.absPath))
        ) {
          const ext = path.posix.extname(planned.dest.virtualPath);
          const stem = planned.dest.virtualPath.slice(
            0,
            planned.dest.virtualPath.length - ext.length,
          );
          pair = await this.pickMarkdownDest(stem, target);
          const oldPrefix = `./${path.basename(planned.assets.absPath)}/`;
          const newPrefix = `./${path.basename(pair.assets.absPath)}/`;
          const md = await fs.readFile(outputPath);
          const rewritten = Buffer.from(
            md.toString("utf8").split(oldPrefix).join(newPrefix),
            "utf8",
          );
          await fs.writeFile(outputPath, rewritten);
        }
        const committed = await commitBytes({
          absPath: pair.dest.absPath,
          tempPath: outputPath,
          expectedRevision: null,
          signatureCheck: "utf8",
        });

        // Move the extracted images into the final sibling folder. The worker
        // only creates assetsTempDir when there is at least one image.
        const createdPaths: string[] = [pair.dest.virtualPath];
        const created: { virtualPath: string; absPath: string }[] = [
          { virtualPath: pair.dest.virtualPath, absPath: pair.dest.absPath },
        ];
        let assetsVirtualPath: string | undefined;
        if (await fileExists(assetsTempDir)) {
          await fs.mkdir(path.dirname(pair.assets.absPath), { recursive: true });
          await fs.rename(assetsTempDir, pair.assets.absPath);
          assetsVirtualPath = pair.assets.virtualPath;
          const files = (meta.imageFiles ?? (await fs.readdir(pair.assets.absPath))).sort();
          for (const file of files) {
            const assetAbs = path.join(pair.assets.absPath, file);
            const assetVirtual = `${pair.assets.virtualPath}/${file}`;
            createdPaths.push(assetVirtual);
            created.push({ virtualPath: assetVirtual, absPath: assetAbs });
          }
        }

        job.result = {
          virtualPath: pair.dest.virtualPath,
          revision: committed.revision,
          size: committed.size,
          createdPaths,
          ...(assetsVirtualPath ? { assetsVirtualPath } : {}),
          warnings: meta.warnings,
          ...(src.format === "pdf"
            ? {
                pageCount: meta.pageCount,
                pageResults: meta.pageResults as JobResult["pageResults"],
                scannedDocument: meta.scannedDocument,
                ocr: meta.ocr ?? null,
                degraded: meta.degraded,
              }
            : {}),
          // Agent-actor converts are recorded daemon-side via onAgentMutation —
          // mark them so a Next job poll doesn't record a second mutation.
          mutationRecorded: actor.kind === "agent",
        };
        job.status = "done";
        for (const file of created) {
          const { bytes, revision } = await readWithRevision(file.absPath);
          await this.broker.recordCommit(file.absPath, revision, bytes.byteLength);
          this.changed({
            virtualPath: file.virtualPath,
            revision,
            actor,
            op: "convert",
          });
        }
        this.broker.onJobChange?.(job);
      });
    } catch (err) {
      if (job.status === "cancelled") return;
      job.status = "failed";
      const e = err instanceof DocumentError ? err : new DocumentError("worker-failed", String(err));
      job.error = { code: e.code, message: e.message, details: e.details };
      this.broker.onJobChange?.(job);
      await fs.rm(outputPath, { force: true }).catch(() => {});
      await fs.rm(assetsTempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  jobStatus(jobId: string): JobInfo {
    return this.broker.jobInfo(jobId);
  }

  // ── pdf composition (Step 7a / PDFCN) ─────────────────────────────────

  /** Component/theme catalog for the UI palette and `pdf-catalog` agent cmd. */
  pdfCompositionCatalog() {
    return {
      catalogVersion: PDFCN_CATALOG_VERSION,
      themes: [...PDF_THEMES],
      components: PDF_COMPONENTS,
      blocks: PDF_BLOCKS,
      blockSource: PDF_BLOCK_SOURCE,
    };
  }

  pdfCompositionValidate(input: { composition?: unknown; virtualPath?: string }) {
    if (typeof input.virtualPath === "string" && input.virtualPath) {
      return this.pdfCompositionValidatePath(input.virtualPath);
    }
    return validateComposition(migrateComposition(input.composition));
  }

  private async pdfCompositionValidatePath(virtualPath: string) {
    const auth = await authorizeCompositionPath(virtualPath, { write: false });
    const { bytes } = await readWithRevision(auth.absPath);
    try {
      return validateComposition(migrateComposition(JSON.parse(bytes.toString("utf8"))));
    } catch {
      return {
        ok: false as const,
        errors: [{ path: "$", code: "shape" as const, message: "file is not valid JSON" }],
      };
    }
  }

  private async requireCompositionSource(virtualPath: string) {
    if (typeof virtualPath !== "string" || !virtualPath.endsWith(".pdf.source.json")) {
      throw new DocumentError("invalid", "Composition sources must end in .pdf.source.json");
    }
    const auth = await authorizeCompositionPath(virtualPath, { write: false });
    const { bytes, revision } = await readWithRevision(auth.absPath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new DocumentError("invalid", "Composition source is not valid JSON");
    }
    const validated = validateComposition(migrateComposition(parsed));
    if (!validated.ok) {
      throw new DocumentError("invalid", "Composition failed validation", {
        errors: validated.errors,
      });
    }
    return { auth, sourceRevision: revision, composition: validated.value as PdfComposition };
  }

  /**
   * Validate + commit a `.pdf.source.json` through the daemon so agents never
   * hand-write JSON that later fails validation. `baseRevision` optional;
   * create uses expectedRevision null, update uses the current revision.
   */
  async pdfCompositionSaveSource(input: {
    virtualPath: string;
    composition: unknown;
    baseRevision?: string;
    actor?: DocumentActor;
  }): Promise<{ revision: string; size: number }> {
    const actor = validateActor(input.actor);
    if (typeof input.virtualPath !== "string" || !input.virtualPath.endsWith(".pdf.source.json")) {
      throw new DocumentError("invalid", "Composition sources must end in .pdf.source.json");
    }
    const validated = validateComposition(migrateComposition(input.composition));
    if (!validated.ok) {
      throw new DocumentError("invalid", "Composition failed validation", {
        errors: validated.errors,
      });
    }
    const auth = await authorizeCompositionPath(input.virtualPath, { write: true });
    const text = JSON.stringify(validated.value, null, 2) + "\n";
    await fs.mkdir(path.dirname(auth.absPath), { recursive: true });
    return this.broker.withPathLock(auth.absPath, async () => {
      const exists = await fileExists(auth.absPath);
      let expected: string | null = null;
      if (exists) {
        const current = await readWithRevision(auth.absPath);
        expected = current.revision;
        if (input.baseRevision !== undefined && input.baseRevision !== current.revision) {
          throw new DocumentError("conflict", "Document changed since baseRevision", {
            currentRevision: current.revision,
          });
        }
      }
      const tempPath = this.broker.tempPathFor(auth.absPath);
      await fs.writeFile(tempPath, text);
      const committed = await commitBytes({
        absPath: auth.absPath,
        tempPath,
        expectedRevision: expected,
        signatureCheck: "json",
      });
      await this.broker.recordCommit(auth.absPath, committed.revision, committed.size);
      this.changed({
        virtualPath: input.virtualPath,
        revision: committed.revision,
        actor,
        op: "save",
      });
      return committed;
    });
  }

  /**
   * Render a `.pdf.source.json` composition to PDF.
   * mode=preview → PDF lands in the render cache; result carries `previewKey`.
   * mode=publish → commits `<stem>.pdf` next to the source and records
   * generation metadata; refuses to clobber a hand-modified output unless
   * `replace` (overwrite) or `saveAsCopy` (collision-free copy) is passed.
   */
  async pdfCompositionRender(input: {
    sourceVirtualPath: string;
    mode: "preview" | "publish";
    actor?: DocumentActor;
    replace?: boolean;
    saveAsCopy?: boolean;
    destinationVirtualPath?: string;
  }): Promise<{ jobId: string }> {
    const actor = validateActor(input.actor);
    const { auth, sourceRevision, composition } = await this.requireCompositionSource(
      input.sourceVirtualPath,
    );
    const assetsDir = path.dirname(auth.absPath);
    // Authorize declared assets up front: each must resolve inside the
    // source's folder (the worker enforces the same boundary) and be inside
    // an authorized root; escapes fail here as `unauthorized`, not warnings.
    const assetStats: string[] = [];
    for (const [key, asset] of Object.entries(composition.assets ?? {})) {
      const abs = path.resolve(assetsDir, asset.path);
      if (abs !== assetsDir && !abs.startsWith(assetsDir + path.sep)) {
        throw new DocumentError("unauthorized", `Asset "${key}" escapes the source folder`);
      }
      await authorizeCompositionPath(virtualPathFromFs(abs), { write: false });
      const stat = await fs.stat(abs).catch(() => null);
      assetStats.push(`${key}:${abs}:${stat?.size ?? 0}:${stat?.mtimeMs ?? 0}`);
    }
    assetStats.sort();

    const chartNodes: PdfNode[] = [];
    const collectCharts = (nodes: PdfNode[] | undefined): void => {
      for (const n of nodes ?? []) {
        if (n.type === "chart") chartNodes.push(n);
        if (n.children) collectCharts(n.children);
      }
    };
    for (const region of [composition.header, composition.body, composition.footer]) {
      collectCharts(region);
    }
    let chartSnapshotsPath: string | undefined;
    const chartSnapshotIds: string[] = [];
    if (chartNodes.length > 0) {
      if (chartNodes.length > 100) {
        throw new DocumentError("too-large", "Composition exceeds 100 chart nodes");
      }
      const session = await createChartResolveSession(input.sourceVirtualPath);
      const snapshots: Record<string, ChartSnapshot> = {};
      let totalBytes = 0;
      try {
        for (const node of chartNodes) {
          const snapshot = await session.resolve(node.data as unknown as ChartInput);
          totalBytes += Buffer.byteLength(JSON.stringify(snapshot), "utf8");
          if (totalBytes > 20 * 1024 * 1024) {
            throw new DocumentError("too-large", "Captured chart snapshots exceed the 20MB limit");
          }
          snapshots[node.id] = snapshot;
          chartSnapshotIds.push(snapshot.id);
        }
        chartSnapshotsPath = this.broker.scratchTempPath(".chart-snapshots.json");
        await fs.writeFile(chartSnapshotsPath, JSON.stringify(snapshots));
      } catch (err) {
        if (chartSnapshotsPath) {
          await fs.rm(chartSnapshotsPath, { force: true }).catch(() => {});
        }
        throw err;
      }
    }

    const previewKey = createHash("sha256")
      .update(
        [
          sourceRevision,
          PDFCN_CATALOG_VERSION,
          PDFCN_RENDERER.version,
          "echarts-6.1.0-gallery-v1+echarts-gl-2.1.0-capture-v1",
          composition.theme,
          ...assetStats,
          ...chartSnapshotIds,
        ].join("\n"),
      )
      .digest("hex");

    if (input.mode === "preview") {
      const cacheFile = path.join(PDF_PREVIEW_CACHE_DIR, `${previewKey}.pdf`);
      if (await fileExists(cacheFile)) {
        const metadata = await fs.readFile(`${cacheFile}.json`, "utf8").then((s) => JSON.parse(s)).catch(() => null);
        if (metadata?.sourceRevision === sourceRevision && metadata.layout) {
          if (chartSnapshotsPath) {
            await fs.rm(chartSnapshotsPath, { force: true }).catch(() => {});
          }
          const job = this.broker.createJob("pdf-render", []);
          job.status = "done";
          job.result = { ...metadata, previewKey, cached: true };
          this.broker.onJobChange?.(job);
          return { jobId: job.jobId };
        }
      }
      // outputPaths includes the cache file so a cancelled render doesn't
      // leave a truncated PDF behind to be served as a later cache hit.
      const temporary = `${cacheFile}.${crypto.randomUUID()}.tmp`;
      const job = this.broker.createJob("pdf-render", [temporary, `${temporary}.json`, ...(chartSnapshotsPath ? [chartSnapshotsPath] : [])]);
      this.broker.onJobChange?.(job);
      void this.runPdfRenderJob(job.jobId, composition, assetsDir, temporary, {
        mode: "preview",
        actor,
        sourceVirtualPath: input.sourceVirtualPath,
        sourceRevision,
        previewKey,
        chartSnapshotsPath,
        chartSnapshotIds,
      });
      return { jobId: job.jobId };
    }

    // publish
    const stem = input.sourceVirtualPath.slice(
      0,
      input.sourceVirtualPath.length - ".source.json".length,
    );
    const destVirtual = input.destinationVirtualPath ?? stem;
    if (!destVirtual.toLowerCase().endsWith(".pdf")) {
      throw new DocumentError("invalid", "Publish destination must be a .pdf path");
    }
    const dest = await authorizeDocumentPath(destVirtual, { write: true });
    const outputPath = this.broker.tempPathFor(dest.absPath);
    const job = this.broker.createJob("pdf-render", [outputPath, ...(chartSnapshotsPath ? [chartSnapshotsPath] : [])]);
    this.broker.onJobChange?.(job);
    void this.runPdfRenderJob(job.jobId, composition, assetsDir, outputPath, {
      mode: "publish",
      actor,
      sourceVirtualPath: input.sourceVirtualPath,
      sourceRevision,
      dest: { virtualPath: dest.virtualPath, absPath: dest.absPath },
      replace: input.replace === true,
      saveAsCopy: input.saveAsCopy === true,
      chartSnapshotsPath,
      chartSnapshotIds,
    });
    return { jobId: job.jobId };
  }

  /** Streamed preview bytes for GET /documents/preview/:key (hex sha256 only). */
  async pdfPreviewFile(key: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(key)) {
      throw new DocumentError("invalid", "Malformed preview key");
    }
    const p = path.join(PDF_PREVIEW_CACHE_DIR, `${key}.pdf`);
    if (!(await fileExists(p))) {
      throw new DocumentError("not-found", "Preview not found or expired");
    }
    return p;
  }

  private async runPdfRenderJob(
    jobId: string,
    composition: PdfComposition,
    assetsDir: string,
    outputPath: string,
    ctx: {
      mode: "preview" | "publish";
      actor: DocumentActor;
      sourceVirtualPath: string;
      sourceRevision: string;
      previewKey?: string;
      dest?: { virtualPath: string; absPath: string };
      replace?: boolean;
      saveAsCopy?: boolean;
      chartSnapshotsPath?: string;
      chartSnapshotIds?: string[];
    },
  ): Promise<void> {
    const job = this.broker.jobs.get(jobId)!;
    let chartImageDir: string | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    job.onCancel = () => controller.abort();
    if (job.status === "cancelled") controller.abort();
    try {
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      let chartImagesPath: string | undefined;
      if (ctx.chartSnapshotsPath) {
        const snapshots = JSON.parse(await fs.readFile(ctx.chartSnapshotsPath, "utf8")) as Record<string, ChartSnapshot>;
        if (Object.values(snapshots).some((snapshot) => isGlType(snapshot.chart.type))) {
          deadline = setTimeout(() => this.broker.cancelJob(jobId), 120_000);
          chartImageDir = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-chart-images-"));
          chartImagesPath = path.join(chartImageDir, "images.json");
          const placements = new Map<string, { node: PdfNode; widthPt: number }>();
          const page = compositionPageSize(composition);
          const width = Math.max(0, page.width - composition.page.margins.left - composition.page.margins.right);
          for (const region of [composition.body, composition.header, composition.footer]) collectChartPlacements(region, width, placements);
          const images: Record<string, PreparedChartImage> = {};
          let imageBytes = 0;
          for (const [id, { node, widthPt }] of placements) {
            const snapshot = snapshots[id];
            if (!snapshot || !isGlType(snapshot.chart.type)) continue;
            controller.signal.throwIfAborted();
            const image = await prepareChartImage(snapshot, compositionChartPlacement(composition, node, widthPt, snapshot.chart).context,
              path.join(chartImageDir, `${id}.png`), controller.signal);
            if (image) {
              imageBytes += image.byteLength;
              if (imageBytes > 50 * 1024 * 1024) throw new DocumentError("too-large", "Prepared chart images exceed the 50MB composition budget");
              images[id] = image;
            }
          }
          controller.signal.throwIfAborted();
          await fs.writeFile(chartImagesPath, JSON.stringify(images));
        }
      }
      controller.signal.throwIfAborted();
      const meta = (await this.broker.run(
        "pdfCompositionRender",
        { composition, assetsDir, outputPath, mode: ctx.mode, chartSnapshotsPath: ctx.chartSnapshotsPath, chartImagesPath },
        job,
      )) as {
        pageCount: number;
        pages: { index: number; widthPt: number; heightPt: number }[];
        warnings: { nodeId?: string; code: string; message: string }[];
        renderer: { id: string; version: string };
        byteLength: number;
        layout?: PdfPreviewLayout;
      };
      if (job.status === "cancelled") return;

      if (ctx.mode === "preview") {
        job.result = {
          previewKey: ctx.previewKey,
          cached: false,
          pageCount: meta.pageCount,
          warnings: meta.warnings.map((w) => w.message),
          compositionWarnings: meta.warnings,
          layout: meta.layout,
          sourceRevision: ctx.sourceRevision,
          chartSnapshotIds: ctx.chartSnapshotIds,
        };
        const cacheFile = path.join(PDF_PREVIEW_CACHE_DIR, `${ctx.previewKey}.pdf`);
        await fs.writeFile(`${outputPath}.json`, JSON.stringify(job.result));
        if (this.broker.jobs.get(jobId)?.status === "cancelled") return;
        await fs.rename(outputPath, cacheFile);
        await fs.rename(`${outputPath}.json`, `${cacheFile}.json`);
        await this.evictPreviewCache();
        job.status = "done";
        this.broker.onJobChange?.(job);
        return;
      }

      const dest = ctx.dest!;
      await this.broker.withPathLock(dest.absPath, async () => {
        let target = dest;
        let expectedRevision: string | null = null;
        if (await fileExists(dest.absPath)) {
          const current = await readWithRevision(dest.absPath);
          const meta2 = await this.readGenerationMeta(ctx.sourceVirtualPath);
          const currentHash = createHash("sha256").update(current.bytes).digest("hex");
          const generated = meta2?.outputVirtualPath === dest.virtualPath && meta2.outputHash === currentHash;
          if (!generated) {
            if (ctx.saveAsCopy) {
              target = await this.collisionFreePath(dest.virtualPath);
            } else if (!ctx.replace) {
              throw new DocumentError(
                "conflict",
                "Output PDF was modified outside the generator — use replace or copy",
                { reason: "output-modified", currentRevision: current.revision },
              );
            } else {
              expectedRevision = current.revision;
            }
          } else {
            expectedRevision = current.revision;
          }
        }
        const committed = await commitBytes({
          absPath: target.absPath,
          tempPath: outputPath,
          expectedRevision,
        });
        const outBytes = await fs.readFile(target.absPath);
        const outputHash = createHash("sha256").update(outBytes).digest("hex");
        job.result = {
          virtualPath: target.virtualPath,
          revision: committed.revision,
          size: committed.size,
          pageCount: meta.pageCount,
          warnings: meta.warnings.map((w) => w.message),
          mutationRecorded: ctx.actor.kind === "agent",
          chartSnapshotIds: ctx.chartSnapshotIds,
        };
        job.status = "done";
        await this.broker.recordCommit(target.absPath, committed.revision, committed.size);
        // Metadata AFTER the commit; a crash between them is detected on the
        // next publish via the outputHash mismatch (output → unknown →
        // conflict/copy/replace).
        await this.writeGenerationMeta({
          documentId: composition.documentId,
          sourceVirtualPath: ctx.sourceVirtualPath,
          outputVirtualPath: target.virtualPath,
          sourceRevision: ctx.sourceRevision,
          outputRevision: committed.revision,
          outputHash,
          catalogVersion: PDFCN_CATALOG_VERSION,
          rendererVersion: meta.renderer.version,
          renderedAt: new Date().toISOString(),
          chartSnapshotIds: ctx.chartSnapshotIds ?? [],
        });
        this.changed({
          virtualPath: target.virtualPath,
          revision: committed.revision,
          actor: ctx.actor,
          op: "generate",
        });
        this.broker.onJobChange?.(job);
      });
    } catch (err) {
      if (job.status === "cancelled") return;
      job.status = "failed";
      const e = err instanceof DocumentError ? err : new DocumentError("worker-failed", String(err));
      job.error = { code: e.code, message: e.message, details: e.details };
      this.broker.onJobChange?.(job);
      await fs.rm(outputPath, { force: true }).catch(() => {});
    } finally {
      job.onCancel = undefined;
      if (deadline) clearTimeout(deadline);
      if (chartImageDir) await fs.rm(chartImageDir, { recursive: true, force: true }).catch(() => {});
      if (ctx.chartSnapshotsPath) {
        await fs.rm(ctx.chartSnapshotsPath, { force: true }).catch(() => {});
      }
    }
  }

  /** Staleness/modification report for a composition source + its output. */
  async pdfCompositionStatus(virtualPath: string): Promise<{
    sourceRevision: string;
    output?: {
      virtualPath: string;
      revision: string;
      stale: boolean;
      modified: boolean;
    };
  }> {
    const { sourceRevision } = await this.requireCompositionSource(virtualPath);
    const meta = await this.readGenerationMeta(virtualPath);
    if (!meta) return { sourceRevision };
    let outAuth;
    try {
      outAuth = await authorizeDocumentPath(meta.outputVirtualPath, { write: false });
    } catch {
      return { sourceRevision };
    }
    if (!(await fileExists(outAuth.absPath))) return { sourceRevision };
    const current = await readWithRevision(outAuth.absPath);
    const hash = createHash("sha256").update(current.bytes).digest("hex");
    return {
      sourceRevision,
      output: {
        virtualPath: meta.outputVirtualPath,
        revision: current.revision,
        stale: meta.sourceRevision !== sourceRevision,
        modified: hash !== meta.outputHash,
      },
    };
  }

  /**
   * Reverse lookup for the PDF viewer's "Edit source" action: find the
   * generation metadata that produced this output PDF, then report the same
   * shape as pdfCompositionStatus plus the source path.
   */
  async pdfCompositionStatusByOutput(outputVirtualPath: string): Promise<
    | ({ sourceVirtualPath: string } & Awaited<ReturnType<DocumentService["pdfCompositionStatus"]>>)
    | null
  > {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(PDF_GENERATION_META_DIR);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      try {
        const m = JSON.parse(await fs.readFile(path.join(PDF_GENERATION_META_DIR, name), "utf8"));
        if (m?.outputVirtualPath !== outputVirtualPath || typeof m?.sourceVirtualPath !== "string") {
          continue;
        }
        const status = await this.pdfCompositionStatus(m.sourceVirtualPath);
        return { sourceVirtualPath: m.sourceVirtualPath, ...status };
      } catch {
        continue;
      }
    }
    return null;
  }

  private generationMetaPath(sourceVirtualPath: string): string {
    const key = createHash("sha256").update(sourceVirtualPath).digest("hex");
    return path.join(PDF_GENERATION_META_DIR, `${key}.json`);
  }

  private async readGenerationMeta(sourceVirtualPath: string): Promise<{
    documentId: string;
    sourceVirtualPath: string;
    outputVirtualPath: string;
    sourceRevision: string;
    outputRevision: string;
    outputHash: string;
  } | null> {
    try {
      const raw = await fs.readFile(this.generationMetaPath(sourceVirtualPath), "utf8");
      const m = JSON.parse(raw);
      return m && m.sourceVirtualPath === sourceVirtualPath ? m : null;
    } catch {
      return null;
    }
  }

  private async writeGenerationMeta(meta: Record<string, unknown>): Promise<void> {
    await fs.mkdir(PDF_GENERATION_META_DIR, { recursive: true });
    const p = this.generationMetaPath(String(meta.sourceVirtualPath));
    const tmp = `${p}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(meta, null, 2));
    await fs.rename(tmp, p);
  }

  private async evictPreviewCache(): Promise<void> {
    const CAP = 200 * 1024 * 1024;
    try {
      const entries = await fs.readdir(PDF_PREVIEW_CACHE_DIR, { withFileTypes: true });
      const files: { p: string; size: number; mtimeMs: number }[] = [];
      let total = 0;
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith(".pdf")) continue;
        const p = path.join(PDF_PREVIEW_CACHE_DIR, e.name);
        const s = await fs.stat(p).catch(() => null);
        if (!s) continue;
        total += s.size;
        files.push({ p, size: s.size, mtimeMs: s.mtimeMs });
      }
      if (total <= CAP) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of files) {
        if (total <= CAP) break;
        await fs.rm(f.p, { force: true }).catch(() => {});
        await fs.rm(`${f.p}.json`, { force: true }).catch(() => {});
        total -= f.size;
      }
    } catch {
      /* cache hygiene must not fail renders */
    }
  }

  // ── revision refresh ──────────────────────────────────────────────────

  async revision(virtualPath: string): Promise<{ revision: string; size: number; mtimeMs: number }> {
    const auth = await authorizeDocumentPath(virtualPath, { write: false });
    return this.broker.revisionFor(auth.absPath);
  }

  // ── recovery copies & drafts ──────────────────────────────────────────

  async listRecovery(virtualPath: string) {
    const auth = await authorizeDocumentPath(virtualPath, { write: false });
    return listRecovery(auth.absPath);
  }

  async restoreRecovery(input: {
    virtualPath: string;
    revision: string;
    baseRevision: string;
    actor?: DocumentActor;
  }): Promise<{ revision: string; size: number }> {
    const actor = validateActor(input.actor);
    const auth = await authorizeDocumentPath(input.virtualPath, { write: true });
    const bytes = await readRecoveryBlob(auth.absPath, input.revision);
    const committed = await this.broker.withPathLock(auth.absPath, () =>
      commitBytes({
        absPath: auth.absPath,
        bytes,
        expectedRevision: input.baseRevision,
      }),
    );
    await this.broker.recordCommit(auth.absPath, committed.revision, committed.size);
    this.changed({
      virtualPath: input.virtualPath,
      revision: committed.revision,
      actor,
      op: "restore",
    });
    return committed;
  }

  /** Stage a draft body (caller streams to tempPath, then calls saveDraft). */
  async prepareDraftTarget(virtualPath: string): Promise<{ absPath: string; tempPath: string }> {
    const auth = await authorizeDocumentPath(virtualPath, { write: false });
    return { absPath: auth.absPath, tempPath: stageTempPathFor(auth.absPath) };
  }

  async saveDraft(input: {
    virtualPath: string;
    tempPath: string;
    sessionId?: string;
    baseRevision?: string;
  }): Promise<{ revision: string; size: number }> {
    const auth = await authorizeDocumentPath(input.virtualPath, { write: false });
    return saveDraft({
      absPath: auth.absPath,
      virtualPath: input.virtualPath,
      tempPath: input.tempPath,
      sessionId: input.sessionId,
      baseRevision: input.baseRevision,
    });
  }

  async clearDraft(virtualPath: string): Promise<{ cleared: true }> {
    const auth = await authorizeDocumentPath(virtualPath, { write: false });
    await clearDraft(auth.absPath);
    return { cleared: true };
  }



  private chartService?: ChartService;

  private charts(): ChartService {
    this.chartService ??= new ChartService(this.broker, (event) => this.changed(event));
    return this.chartService;
  }

  chartResolve(request: ChartResolveRequest): Promise<ChartSnapshot> {
    return this.charts().resolve(request);
  }

  chartResolveBatch(input: {
    documentPath: string;
    documentContent?: string;
    inputs: ChartInput[];
  }): Promise<{ snapshots: ChartSnapshot[] }> {
    return this.charts().resolveBatch(input);
  }

  chartRender(request: ChartRenderRequest): Promise<{ jobId: string }> {
    return this.charts().render(request);
  }

  chartCreate(input: { virtualPath: string; spec: ChartInput; actor?: DocumentActor }) {
    return this.charts().create(input);
  }

  chartUpdate(input: { virtualPath: string; spec: ChartInput; baseRevision: string; actor?: DocumentActor }) {
    return this.charts().update(input);
  }

  chartExport(request: ChartExportRequest): Promise<{ jobId: string }> {
    return this.charts().export(request);
  }

  private chartInserter?: ChartInsertionService;

  private chartInsertions(): ChartInsertionService {
    this.chartInserter ??= new ChartInsertionService(this.broker, (event) => this.changed(event));
    return this.chartInserter;
  }

  chartInspect(request: unknown) {
    return this.chartInsertions().inspect(request);
  }

  chartInsert(request: unknown) {
    return this.chartInsertions().insert(request);
  }

  chartArtifact(key: string) {
    return this.charts().artifact(key);
  }

  chartArtifactSnapshot(key: string) {
    return this.charts().artifactSnapshot(key);
  }

  private exportService?: DocumentExportService;

  private exports(): DocumentExportService {
    this.exportService ??= new DocumentExportService(this.broker);
    return this.exportService;
  }

  exportMarkdown(request: ExportMarkdownRequest): Promise<{ jobId: string }> {
    return this.exports().exportMarkdown(request);
  }

  exportArtifact(key: string) {
    return this.exports().artifact(key);
  }

  exportArtifactSnapshot(key: string) {
    return this.exports().artifactSnapshot(key);
  }

  markJobRecorded(jobId: string): JobInfo {
    return this.broker.markJobRecorded(jobId);
  }

  cancel(jobId: string): JobInfo {
    return this.broker.cancelJob(jobId);
  }

  /** Test/diagnostic hook: run a raw op on the worker pool. */
  runWorkerOp(op: string, args: Record<string, unknown>): Promise<unknown> {
    return this.broker.run(op, args);
  }

  async health(): Promise<{
    workers: number;
    sessions: number;
    jobs: number;
    queue: number;
    recoveryBytes: number;
    recoveryDocuments: number;
  }> {
    const usage = await recoveryUsage();
    return { ...this.broker.stats(), recoveryBytes: usage.bytes, recoveryDocuments: usage.documents };
  }

  async shutdown(): Promise<void> {
    await this.broker.shutdown();
  }
}
