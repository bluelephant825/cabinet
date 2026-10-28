import { CHART_CATALOG, CHART_OPTION_TYPES, CHART_TYPES } from "./catalog";
import { validateChart } from "./schema";
import { createChartSpec } from "./templates";
import type { ChartOptions, ChartType, ResolvedChart } from "./types";

export function filterChartTypes(query: string): ChartType[] {
  const terms = query.trim().toLowerCase().split(/\s+/);
  return CHART_TYPES.filter((type) => {
    const text = `${type} ${CHART_CATALOG[type].label} ${CHART_CATALOG[type].dataKind}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function changeChartType(current: ResolvedChart, type: ChartType): {
  value: ResolvedChart;
  replacesData: boolean;
} {
  if (current.type === type) return { value: current, replacesData: false };
  const options = { ...current.options };
  for (const [key, types] of Object.entries(CHART_OPTION_TYPES)) {
    if (!types.includes(type)) delete (options as Record<string, unknown>)[key];
  }
  const dataCompatible = CHART_CATALOG[current.type].dataKind === CHART_CATALOG[type].dataKind
    && validateChart({ version: 1, type, data: current.data }).ok;
  const metadata = Object.fromEntries(
    (["id", "title", "description", "caption", "altText"] as const)
      .flatMap((key) => current[key] === undefined ? [] : [[key, current[key]]]),
  );
  const value = dataCompatible
    ? { ...current, type, options }
    : {
      ...createChartSpec(type),
      ...metadata,
      options,
    };
  return { value: value as ResolvedChart, replacesData: !dataCompatible };
}

export interface ChartPreset {
  id: string;
  type: ChartType;
  options: ChartOptions;
}

export const CHART_PRESETS: readonly ChartPreset[] = [
  { id: "smoothLine", type: "line", options: { smooth: true } },
  { id: "stepLine", type: "line", options: { step: "end" } },
  { id: "stackedLine", type: "line", options: { stacked: true } },
  { id: "smoothArea", type: "area", options: { smooth: true } },
  { id: "stackedArea", type: "area", options: { stacked: true } },
  { id: "stackedBar", type: "bar", options: { stacked: true } },
  { id: "horizontalBar", type: "bar", options: { orientation: "horizontal" } },
  { id: "rosePie", type: "pie", options: { rose: "radius" } },
  { id: "roseDonut", type: "donut", options: { rose: "area" } },
  { id: "radialTree", type: "tree", options: { treeLayout: "radial" } },
  { id: "circularGraph", type: "graph", options: { layout: "circular" } },
  { id: "pictorialPeople", type: "pictorialBar", options: { symbol: "pin" } },
];

export function applyChartPreset(current: ResolvedChart, id: string): ResolvedChart {
  const preset = CHART_PRESETS.find((entry) => entry.id === id);
  if (!preset || current.type !== preset.type) throw new Error("Preset does not match the chart type");
  const options = { ...current.options };
  if (preset.options.smooth !== undefined) delete options.step;
  if (preset.options.step !== undefined) delete options.smooth;
  return { ...current, options: { ...options, ...preset.options } };
}
