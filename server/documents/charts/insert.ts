import fs from "node:fs/promises";

import type { DocumentActor } from "@/lib/documents/types";
import { validateActor } from "@/lib/documents/actor";
import { DocumentError } from "@/lib/documents/errors";
import {
  migrateComposition, newNodeId, validateComposition, type PdfComposition,
} from "@/lib/documents/pdf-composition";
import {
  inspectCompositionNodes, inspectHeadings, insertCompositionChart,
  markdownChartInsertion, serializeChartBlock, validateChartInspectRequest,
  validateChartInsertRequest,
} from "@/lib/charts/insertion";
import type {
  ChartInspection, ChartInsertRequest, ChartInsertResult,
} from "@/lib/charts/insertion";
import { extractDocumentCharts, ChartDocumentError } from "@/lib/charts/document";
import { validateChart } from "@/lib/charts/schema";
import type { ChartSpec } from "@/lib/charts/types";
import { normalizeVirtualPath } from "@/lib/virtual-paths";
import { revisionOf } from "@/lib/documents/revision";

import type { DocumentBroker, DocumentJob } from "../broker";
import type { DocumentChangeEvent } from "../service";
import { commitBytes, maxDocumentBytes } from "../persistence";
import {
  authorizeChartPath, chartRoomOf, createChartResolveSession, listRoomPaths,
  readBounded, resolveChartDocumentPath,
} from "./resolve";

const INSERT_DEADLINE_MS = 120_000;
const COMPOSITION_BYTES_LIMIT = 5 * 1024 * 1024;
const MARKDOWN_BYTES_LIMIT = 5 * 1024 * 1024;

type TargetFormat = "chart" | "md" | "mdx" | "docx" | "composition";

function formatForTarget(virtualPath: string): TargetFormat {
  const lower = virtualPath.toLowerCase();
  if (lower.endsWith(".chart.json")) return "chart";
  if (lower.endsWith(".pdf.source.json")) return "composition";
  if (lower.endsWith(".docx")) return "docx";
  if (lower.endsWith(".mdx")) return "mdx";
  if (lower.endsWith(".md")) return "md";
  throw new DocumentError("unsupported", `Charts cannot be inserted into '${virtualPath}'`);
}

function decodeUtf8(bytes: Buffer, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DocumentError("invalid", `Document is not valid UTF-8: ${label}`);
  }
}

function asChartError(err: unknown): DocumentError {
  if (err instanceof DocumentError) return err;
  if (err instanceof ChartDocumentError) {
    return new DocumentError("invalid", err.message);
  }
  return new DocumentError("invalid", err instanceof Error ? err.message : String(err));
}

export class ChartInsertionService {
  constructor(
    private readonly broker: DocumentBroker,
    private readonly onChanged: (event: DocumentChangeEvent) => void,
  ) {}

  private async authorizeTarget(
    virtualPath: string,
    documentPath: string | undefined,
    write: boolean,
  ): Promise<{ virtualPath: string; absPath: string; roomPath: string }> {
    const normalized = normalizeVirtualPath(virtualPath);
    if (!normalized) throw new DocumentError("invalid", "Missing document path");
    const resolved = await resolveChartDocumentPath(normalized);
    const rooms = await listRoomPaths();
    let roomPath = chartRoomOf(resolved.virtualPath, rooms);
    if (documentPath !== undefined) {
      const container = await resolveChartDocumentPath(documentPath);
      roomPath = container.roomPath;
    }
    const auth = await authorizeChartPath(resolved.virtualPath, roomPath, rooms, { write });
    return { virtualPath: auth.virtualPath, absPath: auth.absPath, roomPath };
  }

  private async readTarget(target: { virtualPath: string; absPath: string }) {
    const format = formatForTarget(target.virtualPath);
    const limit = format === "docx" ? maxDocumentBytes()
      : format === "chart" ? 1024 * 1024
      : format === "composition" ? COMPOSITION_BYTES_LIMIT : MARKDOWN_BYTES_LIMIT;
    const bytes = await readBounded(target.absPath, limit, target.virtualPath);
    return { bytes, revision: revisionOf(bytes) };
  }

  private async reauthorizeTarget(target: { virtualPath: string; absPath: string; roomPath: string }) {
    const current = await this.authorizeTarget(target.virtualPath, undefined, true);
    if (current.absPath !== target.absPath || current.roomPath !== target.roomPath) {
      throw new DocumentError("conflict", "Document location changed during chart insertion");
    }
  }

  async inspect(request: unknown): Promise<ChartInspection> {
    const req = validateChartInspectRequest(request);
    const target = await this.authorizeTarget(req.virtualPath, req.documentPath, false);
    const format = formatForTarget(target.virtualPath);
    const { bytes, revision } = await this.readTarget(target);
    const inspection: ChartInspection = {
      virtualPath: target.virtualPath,
      revision,
      format,
    };
    if (format === "chart") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(decodeUtf8(bytes, target.virtualPath));
      } catch (err) {
        throw asChartError(err);
      }
      const result = validateChart(parsed);
      if (!result.ok) {
        throw new DocumentError("invalid", "Chart file failed validation", { errors: result.errors });
      }
      if ("src" in result.value) {
        throw new DocumentError("invalid", "Chart files must contain a spec, not a reference");
      }
      inspection.spec = result.value as ChartSpec;
      return inspection;
    }
    if (format === "md" || format === "mdx") {
      const markdown = decodeUtf8(bytes, target.virtualPath);
      try {
        inspection.headings = inspectHeadings(markdown);
        inspection.charts = extractDocumentCharts(markdown).map((c) => ({
          index: c.index,
          input: c.input,
        }));
      } catch (err) {
        throw asChartError(err);
      }
      return inspection;
    }
    if (format === "docx") {
      const inputPath = this.broker.scratchTempPath(".docx");
      try {
        await fs.writeFile(inputPath, bytes);
        const found = (await this.broker.run("inspect", {
          inputPath,
          format: "docx",
        })) as { paragraphs?: Array<{ id: string; text: string; kind: string }> };
        inspection.blocks = (found.paragraphs ?? []).map((p) => ({
          id: p.id,
          text: p.text,
          kind: p.kind,
        }));
      } finally {
        await fs.rm(inputPath, { force: true });
      }
      return inspection;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeUtf8(bytes, target.virtualPath));
    } catch (err) {
      throw asChartError(err);
    }
    const validated = validateComposition(migrateComposition(parsed));
    if (!validated.ok) {
      throw new DocumentError("invalid", "Composition failed validation", { errors: validated.errors });
    }
    inspection.nodes = inspectCompositionNodes(validated.value as PdfComposition);
    return inspection;
  }

  async insert(request: unknown): Promise<ChartInsertResult> {
    const validatedRequest = validateChartInsertRequest(request);
    const resolved = await this.authorizeTarget(validatedRequest.virtualPath, undefined, true);
    const req: ChartInsertRequest = { ...validatedRequest, virtualPath: resolved.virtualPath };
    const actor = validateActor(req.actor);
    const format = formatForTarget(req.virtualPath);
    if (format === "chart") {
      throw new DocumentError("unsupported", "Use charts/update to change reusable chart files");
    }
    const spec = validateChart(req.input);
    if (!spec.ok) {
      throw new DocumentError("invalid", "Chart input failed validation", { errors: spec.errors });
    }
    const input = JSON.parse(JSON.stringify(spec.value)) as ChartInsertRequest["input"];

    if (format === "md" || format === "mdx") {
      if (req.includeDataTable === true) {
        throw new DocumentError(
          "unsupported",
          "includeDataTable is not supported for Markdown/MDX insertion",
        );
      }
      const placement = req.placement;
      if (placement.kind !== "heading" && placement.kind !== "chart" && placement.kind !== "end") {
        throw new DocumentError(
          "unsupported",
          `Markdown targets accept heading, chart or end placement, not '${placement.kind}'`,
        );
      }
      return this.insertMarkdown(req, input, format, actor);
    }
    if (format === "docx") {
      if (req.placement.kind !== "docx-block") {
        throw new DocumentError("unsupported", "DOCX targets accept docx-block placement");
      }
      return this.insertDocx(req, input, actor);
    }
    if (req.placement.kind !== "composition") {
      throw new DocumentError("unsupported", "Composition targets accept composition placement");
    }
    return this.insertComposition(req, input, actor);
  }

  private async resolveSnapshot(
    virtualPath: string,
    input: ChartInsertRequest["input"],
    savedContent?: string,
  ) {
    const session = await createChartResolveSession(virtualPath);
    return session.resolve(input, savedContent);
  }

  private async insertMarkdown(
    req: ChartInsertRequest,
    input: ChartInsertRequest["input"],
    format: "md" | "mdx",
    actor: DocumentActor,
  ): Promise<ChartInsertResult> {
    const target = await this.authorizeTarget(req.virtualPath, undefined, true);
    return this.broker.withPathLock(target.absPath, async () => {
      const current = await this.readTarget(target);
      if (current.bytes.length > MARKDOWN_BYTES_LIMIT) {
        throw new DocumentError("too-large", "Document exceeds the insertion size limit");
      }
      if (current.revision !== req.baseRevision) {
        throw new DocumentError("conflict", "Document changed since the supplied revision", {
          currentRevision: current.revision,
        });
      }
      const markdown = decodeUtf8(current.bytes, target.virtualPath);
      const snapshot = await this.resolveSnapshot(target.virtualPath, input, markdown);
      const block = serializeChartBlock(snapshot.input, format);
      const insertion = markdownChartInsertion(markdown, req.placement as never, block);
      const next = markdown.slice(0, insertion.start) + insertion.text + markdown.slice(insertion.end);
      try {
        extractDocumentCharts(next);
      } catch (err) {
        throw asChartError(err);
      }
      await this.reauthorizeTarget(target);
      const bytes = Buffer.from(next, "utf8");
      const committed = await commitBytes({
        absPath: target.absPath,
        bytes,
        expectedRevision: req.baseRevision,
        signatureCheck: "utf8",
      });
      await this.broker.recordCommit(target.absPath, committed.revision, committed.size);
      this.onChanged({
        virtualPath: target.virtualPath,
        revision: committed.revision,
        actor,
        op: "save",
      });
      return {
        virtualPath: target.virtualPath,
        revision: committed.revision,
        size: committed.size,
        snapshotId: snapshot.id,
        createdPaths: [target.virtualPath],
      };
    });
  }

  private async insertDocx(
    req: ChartInsertRequest,
    input: ChartInsertRequest["input"],
    actor: DocumentActor,
  ): Promise<ChartInsertResult> {
    const placement = req.placement as Extract<
      ChartInsertRequest["placement"], { kind: "docx-block" }
    >;
    const target = await this.authorizeTarget(req.virtualPath, undefined, true);
    return this.broker.withPathLock(target.absPath, async () => {
      const current = await this.readTarget(target);
      if (current.revision !== req.baseRevision) {
        throw new DocumentError("conflict", "Document changed since the supplied revision", {
          currentRevision: current.revision,
        });
      }
      const snapshot = await this.resolveSnapshot(target.virtualPath, input, undefined);
      const snapshotPath = this.broker.tempPathFor(target.absPath);
      const outputPath = this.broker.tempPathFor(target.absPath);
      const inputPath = this.broker.scratchTempPath(".docx");
      const job: DocumentJob = this.broker.createJob("chart-insert", [inputPath, outputPath, snapshotPath]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await fs.writeFile(snapshotPath, JSON.stringify(snapshot));
        await fs.writeFile(inputPath, current.bytes);
        await this.reauthorizeTarget(target);
        const work = this.broker.run(
          "chartDocxInsert",
          {
            inputPath,
            outputPath,
            snapshotPath,
            placement: { id: placement.id, side: placement.side },
            includeDataTable: req.includeDataTable === true,
          },
          job,
        );
        await Promise.race([
          work,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              this.broker.cancelJob(job.jobId);
              reject(new DocumentError("busy", "Chart insertion timed out"));
            }, INSERT_DEADLINE_MS);
          }),
        ]);
        if (this.broker.jobInfo(job.jobId).status === "cancelled") {
          throw new DocumentError("cancelled", "Chart insertion cancelled");
        }
        await this.reauthorizeTarget(target);
        if (this.broker.jobInfo(job.jobId).status === "cancelled") {
          throw new DocumentError("cancelled", "Chart insertion cancelled");
        }
        job.committing = true;
        clearTimeout(timer);
        const committed = await commitBytes({
          absPath: target.absPath,
          tempPath: outputPath,
          expectedRevision: req.baseRevision,
        });
        await this.broker.recordCommit(target.absPath, committed.revision, committed.size);
        this.onChanged({
          virtualPath: target.virtualPath,
          revision: committed.revision,
          actor,
          op: "save",
        });
        job.status = "done";
        this.broker.onJobChange?.(job);
        return {
          virtualPath: target.virtualPath,
          revision: committed.revision,
          size: committed.size,
          snapshotId: snapshot.id,
          createdPaths: [target.virtualPath],
        };
      } catch (err) {
        if (job.status !== "done" && job.status !== "cancelled") {
          job.status = "failed";
          const e = asChartError(err);
          job.error = { code: e.code, message: e.message };
        }
        throw err;
      } finally {
        job.committing = false;
        clearTimeout(timer);
        await fs.rm(inputPath, { force: true }).catch(() => {});
        await fs.rm(snapshotPath, { force: true }).catch(() => {});
        await fs.rm(outputPath, { force: true }).catch(() => {});
      }
    });
  }

  private async insertComposition(
    req: ChartInsertRequest,
    input: ChartInsertRequest["input"],
    actor: DocumentActor,
  ): Promise<ChartInsertResult> {
    const placement = req.placement as Extract<
      ChartInsertRequest["placement"], { kind: "composition" }
    >;
    const target = await this.authorizeTarget(req.virtualPath, undefined, true);
    return this.broker.withPathLock(target.absPath, async () => {
      const current = await this.readTarget(target);
      if (current.bytes.length > COMPOSITION_BYTES_LIMIT) {
        throw new DocumentError("too-large", "Composition exceeds the insertion size limit");
      }
      if (current.revision !== req.baseRevision) {
        throw new DocumentError("conflict", "Document changed since the supplied revision", {
          currentRevision: current.revision,
        });
      }
      const snapshot = await this.resolveSnapshot(target.virtualPath, input, undefined);
      let parsed: unknown;
      try {
        parsed = JSON.parse(decodeUtf8(current.bytes, target.virtualPath));
      } catch (err) {
        throw asChartError(err);
      }
      const validated = validateComposition(migrateComposition(parsed));
      if (!validated.ok) {
        throw new DocumentError("invalid", "Composition failed validation", {
          errors: validated.errors,
        });
      }
      const nodeId = newNodeId("chart");
      const inserted = insertCompositionChart(
        validated.value as PdfComposition,
        placement,
        input,
        nodeId,
        req.includeDataTable === true,
      );
      const revalidated = validateComposition(inserted.composition);
      if (!revalidated.ok) {
        throw new DocumentError("invalid", "Composition failed validation after insert", {
          errors: revalidated.errors,
        });
      }
      await this.reauthorizeTarget(target);
      const bytes = Buffer.from(`${JSON.stringify(revalidated.value, null, 2)}\n`, "utf8");
      const committed = await commitBytes({
        absPath: target.absPath,
        bytes,
        expectedRevision: req.baseRevision,
        signatureCheck: "json",
      });
      await this.broker.recordCommit(target.absPath, committed.revision, committed.size);
      this.onChanged({
        virtualPath: target.virtualPath,
        revision: committed.revision,
        actor,
        op: "save",
      });
      return {
        virtualPath: target.virtualPath,
        revision: committed.revision,
        size: committed.size,
        snapshotId: snapshot.id,
        createdPaths: [target.virtualPath],
        nodeId: inserted.nodeId,
      };
    });
  }
}
