import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { initWasm, Resvg } from "@resvg/resvg-wasm";

import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";

import { docResourceDir } from "../resource-paths";
import { chartRenderContext } from "./context";
import { renderChartSvg } from "./svg";

const PIXEL_RATIO = 3;
const MAX_OUTPUT_PIXELS = 16_000_000;

const require = createRequire(import.meta.url);
let wasmReady: Promise<void> | null = null;

function ensureResvg(): Promise<void> {
  wasmReady ??= (async () => {
    const wasmPath = require.resolve("@resvg/resvg-wasm/index_bg.wasm");
    await initWasm(readFileSync(wasmPath));
  })();
  return wasmReady;
}

const CHART_FONT_FILES = [
  "LiberationSans-Regular.ttf",
  "LiberationSans-Bold.ttf",
  "LiberationSans-Italic.ttf",
  "LiberationSans-BoldItalic.ttf",
  "LiberationSerif-Regular.ttf",
  "LiberationMono-Regular.ttf",
];

let fontBuffers: Uint8Array[] | null = null;

function chartFonts(): Uint8Array[] {
  if (!fontBuffers) {
    const dir = docResourceDir("pdf-fonts");
    fontBuffers = CHART_FONT_FILES.map((file) => readFileSync(path.join(dir, file)));
  }
  return fontBuffers;
}

export async function renderChartPng(
  chart: ResolvedChart,
  context?: Partial<ChartRenderContext>,
): Promise<Uint8Array> {
  await ensureResvg();
  const resolved = chartRenderContext(chart, context);
  const svg = await renderChartSvg(chart, resolved);

  const logicalPixels = resolved.width * resolved.height;
  let zoom = Math.min(PIXEL_RATIO, Math.sqrt(MAX_OUTPUT_PIXELS / logicalPixels));
  while (zoom > 0 && Math.round(resolved.width * zoom) * Math.round(resolved.height * zoom) > MAX_OUTPUT_PIXELS) {
    zoom *= 0.999;
  }
  const resvg = new Resvg(svg, {
    fitTo: { mode: "zoom", value: zoom },
    background: resolved.theme === "dark" ? "#111827" : "#ffffff",
    font: {
      fontBuffers: chartFonts(),
      loadSystemFonts: false,
      defaultFontFamily: "Liberation Sans",
      sansSerifFamily: "Liberation Sans",
      serifFamily: "Liberation Serif",
      monospaceFamily: "Liberation Mono",
    },
  });
  try {
    const rendered = resvg.render();
    try {
      return rendered.asPng();
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
}
