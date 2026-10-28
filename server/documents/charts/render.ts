import { echarts } from "@/lib/charts/engine";
import { toEChartsOption } from "@/lib/charts/options";
import { validateChart } from "@/lib/charts/schema";
import { mapRegistrationId } from "@/lib/charts/snapshot";
import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";

import { chartRenderContext } from "./context";
import { isGlType } from "@/lib/charts/gallery-types";

export { chartRenderContext };

export function assertResolvedChart(chart: ResolvedChart): void {
  const result = validateChart(chart);
  if (!result.ok || !("data" in result.value) || result.value.data === undefined) {
    const detail = result.ok ? "unresolved chart input" : result.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new Error(`invalid chart: ${detail}`);
  }
}

export function renderChartSvgString(chart: ResolvedChart, context?: Partial<ChartRenderContext>): string {
  assertResolvedChart(chart);
  if (isGlType(chart.type)) throw new Error("WebGL charts support PNG snapshots, not SVG");
  const resolved = chartRenderContext(chart, context);
  if ("geometry" in chart.data) {
    echarts.registerMap(mapRegistrationId(chart.data.geometry), chart.data.geometry as never);
  }
  const instance = echarts.init(null, undefined, {
    renderer: "svg",
    ssr: true,
    width: resolved.width,
    height: resolved.height,
  });
  try {
    instance.setOption(toEChartsOption(chart, resolved));
    return instance.renderToSVGString();
  } finally {
    instance.dispose();
  }
}
