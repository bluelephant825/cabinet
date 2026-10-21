import { CHART_LIMITS } from "@/lib/charts/schema";
import {
  CHART_STATIC_FONT_FAMILY, DEFAULT_CHART_HEIGHT, DEFAULT_CHART_WIDTH,
} from "@/lib/charts/themes";
import type { ChartRenderContext, ResolvedChart } from "@/lib/charts/types";

export function chartRenderContext(chart: ResolvedChart, partial?: Partial<ChartRenderContext>): ChartRenderContext {
  const width = partial?.width ?? chart.options?.width ?? DEFAULT_CHART_WIDTH;
  const height = partial?.height ?? chart.options?.height ?? DEFAULT_CHART_HEIGHT;
  if (typeof width !== "number" || !Number.isFinite(width) || width < 1 || width > CHART_LIMITS.maxWidth) {
    throw new Error(`render width must be a finite number between 1 and ${CHART_LIMITS.maxWidth}`);
  }
  if (typeof height !== "number" || !Number.isFinite(height) || height < 1 || height > CHART_LIMITS.maxHeight) {
    throw new Error(`render height must be a finite number between 1 and ${CHART_LIMITS.maxHeight}`);
  }
  const theme = partial?.theme ?? "light";
  if (theme !== "light" && theme !== "dark") {
    throw new Error('render theme must be "light" or "dark"');
  }
  const locale = partial?.locale ?? chart.options?.locale ?? "en";
  return {
    width,
    height,
    theme,
    locale,
    fontFamily: CHART_STATIC_FONT_FAMILY,
    mode: "static",
  };
}
