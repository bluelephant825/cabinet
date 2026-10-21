import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";

import { renderChartSvgString } from "./render";
import { sanitizeChartSvg } from "./svg-sanitize";

export { ChartSvgError, sanitizeChartSvg } from "./svg-sanitize";

export async function renderChartSvg(
  chart: ResolvedChart,
  context?: Partial<ChartRenderContext>,
): Promise<string> {
  return sanitizeChartSvg(renderChartSvgString(chart, context));
}
