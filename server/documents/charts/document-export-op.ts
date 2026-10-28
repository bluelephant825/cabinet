import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PreparedChartDocument } from "@/lib/charts/document";
import { DocumentError } from "@/lib/documents/errors";

import type { ExportResult } from "../export-myst";

export interface DocumentExportArgs {
  preparedPath: string;
  outputPath: string;
  format: "docx" | "pdf" | "tex" | "html" | "markdown";
  paperSize: "a4" | "letter";
  orientation: "portrait" | "landscape" | "auto";
  bundle: boolean;
}

function assertPrepared(value: unknown): asserts value is PreparedChartDocument {
  const doc = value as PreparedChartDocument;
  if (
    !doc || doc.version !== 1
    || typeof doc.title !== "string"
    || typeof doc.markdown !== "string"
    || !Array.isArray(doc.charts)
    || !Array.isArray(doc.assets)
  ) {
    throw new DocumentError("invalid", "Prepared document payload is malformed");
  }
  for (const chart of doc.charts) {
    const snap = chart?.snapshot;
    if (!snap || snap.version !== 1 || typeof snap.id !== "string" || snap.chart === undefined) {
      throw new DocumentError("invalid", "Prepared document chart snapshots are malformed");
    }
  }
  for (const asset of doc.assets) {
    if (!asset || typeof asset.inputPath !== "string" || typeof asset.relativePath !== "string") {
      throw new DocumentError("invalid", "Prepared document assets are malformed");
    }
  }
  if (doc.bundleFiles !== undefined) {
    if (!Array.isArray(doc.bundleFiles)
      || doc.bundleFiles.length > 4096
      || !doc.bundleFiles.every((f) => f
        && typeof f.inputPath === "string"
        && typeof f.relativePath === "string"
        && f.relativePath.length > 0
        && f.relativePath.length <= 512
        && !f.relativePath.startsWith("/")
        && !f.relativePath.split("/").includes(".."))) {
      throw new DocumentError("invalid", "Prepared document bundle files are malformed");
    }
  }
}

export async function documentExportOp(args: DocumentExportArgs): Promise<ExportResult> {
  const parsed: unknown = JSON.parse(await readFile(args.preparedPath, "utf8"));
  assertPrepared(parsed);
  const preparedDir = path.dirname(args.preparedPath);
  if (args.format === "html") {
    const { renderHtmlExport } = await import("../export-html");
    return renderHtmlExport(parsed, args.outputPath, preparedDir);
  }
  if (args.format === "markdown") {
    const { renderMarkdownBundle } = await import("./markdown-bundle");
    return renderMarkdownBundle(parsed, args.outputPath);
  }
  const { runMystExport } = await import("../export-myst");
  return runMystExport(parsed, {
    preparedDir,
    format: args.format,
    paperSize: args.paperSize,
    orientation: args.orientation,
    bundle: args.bundle,
    outputPath: args.outputPath,
  });
}
