import type { ResolvedChart } from "./types";

export function chartPresentation(chart: ResolvedChart) {
  return {
    altText: chart.altText ?? chart.title ?? chart.description ?? `${chart.type} chart`,
    caption: chart.caption ?? "",
    description: chart.description ?? "",
  };
}
