import fs from "node:fs/promises";
import path from "node:path";

import JSZip from "jszip";

import type { PreparedChartDocument } from "@/lib/charts/document";
import { DocumentError } from "@/lib/documents/errors";

import type { ExportResult } from "../export-myst";

const BUNDLE_MAX_BYTES = 200 * 1024 * 1024;
const FILENAME_RE = /^[^\x00-\x1f\x7f/\\]{1,255}$/;

function zipPath(relativePath: string): string {
  const normalized = path.posix.normalize(relativePath);
  if (normalized.startsWith("..") || path.posix.isAbsolute(normalized) || normalized === "") {
    throw new DocumentError("invalid", "Bundle path escapes the archive root");
  }
  return normalized;
}

export async function renderMarkdownBundle(
  prepared: PreparedChartDocument,
  outputPath: string,
): Promise<ExportResult> {
  const documentFilename = prepared.documentFilename ?? "document.md";
  if (!FILENAME_RE.test(documentFilename)) {
    throw new DocumentError("invalid", "Prepared document name is malformed");
  }
  const zip = new JSZip();
  const body = prepared.frontmatter
    ? `${prepared.frontmatter}${prepared.markdown}`
    : prepared.markdown;
  let total = Buffer.byteLength(body, "utf8");
  if (total > BUNDLE_MAX_BYTES) {
    throw new DocumentError("too-large", "Export bundle exceeds the size limit");
  }
  zip.file(documentFilename, body);

  for (const asset of prepared.assets) {
    const rel = zipPath(asset.relativePath);
    const bytes = await fs.readFile(asset.inputPath);
    total += bytes.length;
    if (total > BUNDLE_MAX_BYTES) {
      throw new DocumentError("too-large", "Export bundle exceeds the size limit");
    }
    zip.file(rel, bytes);
  }
  for (const file of prepared.bundleFiles ?? []) {
    const rel = zipPath(file.relativePath);
    const bytes = await fs.readFile(file.inputPath);
    total += bytes.length;
    if (total > BUNDLE_MAX_BYTES) {
      throw new DocumentError("too-large", "Export bundle exceeds the size limit");
    }
    zip.file(rel, bytes);
  }

  const manifest = JSON.stringify({
    version: 1,
    snapshots: Object.fromEntries(prepared.charts.map((c) => [`chart-${c.index}`, c.snapshot])),
  }, null, 2);
  total += Buffer.byteLength(manifest, "utf8");
  if (total > BUNDLE_MAX_BYTES) {
    throw new DocumentError("too-large", "Export bundle exceeds the size limit");
  }
  zip.file("cabinetCharts.json", manifest);

  const output = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  if (output.length > BUNDLE_MAX_BYTES) {
    throw new DocumentError("too-large", "Export bundle exceeds the size limit");
  }
  await fs.writeFile(outputPath, output);
  const stem = documentFilename.replace(/\.[^.]+$/, "") || "document";
  return { filename: `${stem}.zip`, contentType: "application/zip", warnings: [] };
}
