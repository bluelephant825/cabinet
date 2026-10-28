import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isGlType } from "@/lib/charts/gallery-types";
import type { ChartRenderContext, ChartSnapshot, PreparedChartImage } from "@/lib/charts/types";
import { DocumentError } from "@/lib/documents/errors";
import { renderBrowserChart } from "./browser-backend";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const invalid = () => new DocumentError("verification-failed", "Prepared chart image failed integrity or dimension validation");

function dimensions(bytes: Buffer, context: ChartRenderContext): { width: number; height: number } {
  if (bytes.length < 24 || bytes.length > 32_000_000 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a"
    || bytes.subarray(12, 16).toString("ascii") !== "IHDR") throw invalid();
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > 16_000_000 || width > context.width * 3 + 1 || height > context.height * 3 + 1
    || Math.abs(height - width * context.height / context.width) > 2) throw invalid();
  return { width, height };
}

export async function prepareChartImage(
  snapshot: ChartSnapshot, context: ChartRenderContext, inputPath: string, signal?: AbortSignal,
): Promise<PreparedChartImage | undefined> {
  if (!isGlType(snapshot.chart.type)) return undefined;
  signal?.throwIfAborted();
  const bytes = Buffer.from(await renderBrowserChart(snapshot.chart, context, signal));
  signal?.throwIfAborted();
  const size = dimensions(bytes, context);
  await fs.writeFile(inputPath, bytes, { flag: "wx" });
  return {
    snapshotId: snapshot.id, format: "png", mime: "image/png", inputPath, ...size,
    sha256: digest(bytes), context, rendererVersion: "echarts-gl-2.1.0-capture-v1",
    byteLength: bytes.byteLength,
  };
}

export async function readPreparedChartImage(
  image: PreparedChartImage, ownedDir: string, snapshotId: string, expected: ChartRenderContext,
): Promise<Uint8Array> {
  if (!image || image.format !== "png" || image.mime !== "image/png" || image.snapshotId !== snapshotId
    || image.rendererVersion !== "echarts-gl-2.1.0-capture-v1"
    || image.context?.width !== expected.width || image.context?.height !== expected.height
    || image.context?.theme !== expected.theme || image.context?.mode !== "static"
    || !/^[a-f0-9]{64}$/.test(image.sha256)) throw invalid();
  const root = await fs.realpath(ownedDir);
  const filename = await fs.realpath(image.inputPath);
  const relative = path.relative(root, filename);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw invalid();
  const stat = await fs.stat(filename);
  if (!stat.isFile() || stat.size > 32_000_000 || stat.size !== image.byteLength) throw invalid();
  const bytes = await fs.readFile(filename);
  const size = dimensions(bytes, expected);
  if (digest(bytes) !== image.sha256 || size.width !== image.width || size.height !== image.height) throw invalid();
  return bytes;
}
