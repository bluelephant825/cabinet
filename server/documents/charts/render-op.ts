import fs from "node:fs/promises";

import type { ChartRenderContext, ChartSnapshot } from "@/lib/charts/types";

import { chartRenderContext } from "./context";
import { renderChartPng } from "./png";
import { renderChartSvg } from "./svg";

const SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;

export interface ChartRenderOpArgs {
  inputPath: string;
  outputPath: string;
  format: "svg" | "png";
  context?: Partial<ChartRenderContext>;
  testDelayMs?: number;
}

export async function chartRenderOp(args: ChartRenderOpArgs): Promise<{
  format: "svg" | "png";
  width: number;
  height: number;
  byteLength: number;
}> {
  if (process.env.CABINET_DOC_TEST_OPS === "1" && typeof args.testDelayMs === "number" && args.testDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, args.testDelayMs));
  }
  const stat = await fs.stat(args.inputPath);
  if (!stat.isFile() || stat.size > SNAPSHOT_MAX_BYTES) {
    throw new Error("chart snapshot input is missing or exceeds the size limit");
  }
  const raw = await fs.readFile(args.inputPath, "utf8");
  const snapshot = JSON.parse(raw) as ChartSnapshot;
  if (!snapshot || snapshot.version !== 1 || !snapshot.chart) {
    throw new Error("chart snapshot input is malformed");
  }
  const context = chartRenderContext(snapshot.chart, args.context);
  let bytes: Uint8Array;
  if (args.format === "png") {
    bytes = await renderChartPng(snapshot.chart, args.context);
  } else if (args.format === "svg") {
    bytes = Buffer.from(await renderChartSvg(snapshot.chart, args.context), "utf8");
  } else {
    throw new Error('chart format must be "svg" or "png"');
  }
  await fs.writeFile(args.outputPath, bytes);
  return { format: args.format, width: context.width, height: context.height, byteLength: bytes.byteLength };
}
