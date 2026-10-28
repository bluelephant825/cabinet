import type { ResolvedChart } from "@/lib/charts/types";
import { chartRenderContext } from "./context";

export function chartContentWidthPx(paperSize: "a4" | "letter", orientation: "portrait" | "landscape" | "auto"): number {
  const page = paperSize === "a4" ? { width: 11906, height: 16838 } : { width: 12240, height: 15840 };
  return Math.floor(((orientation === "landscape" ? page.height : page.width) - 2880) / 15);
}

export function chartDocumentContext(
  chart: ResolvedChart, height: number | undefined, format: string | undefined,
  paperSize: "a4" | "letter" = "a4", orientation: "portrait" | "landscape" | "auto" = "portrait",
) {
  if (format === "html" || format === undefined) {
    return chartRenderContext(chart, { width: Math.min(chart.options?.width ?? 720, 720), height: height ?? chart.options?.height ?? 360, theme: "light" });
  }
  const width = chartContentWidthPx(paperSize, orientation);
  return chartRenderContext(chart, { width, height: height ?? chart.options?.height ?? Math.round(width * 0.55), theme: "light" });
}
