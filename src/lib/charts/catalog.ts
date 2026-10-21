import type { ChartType } from "./types";

export type ChartDataKind = "category" | "scatter" | "radar" | "heatmap" | "treemap" | "map";

export interface ChartTypeInfo {
  type: ChartType;
  label: string;
  dataKind: ChartDataKind;
  cartesian: boolean;
  supportsStacked: boolean;
  supportsOrientation: boolean;
  supportsZoom: boolean;
}

export const CHART_TYPES: readonly ChartType[] = [
  "bar", "line", "area", "pie", "donut",
  "scatter", "radar", "heatmap", "treemap", "map",
];

export const CHART_CATALOG: Record<ChartType, ChartTypeInfo> = {
  bar: { type: "bar", label: "Bar", dataKind: "category", cartesian: true, supportsStacked: true, supportsOrientation: true, supportsZoom: true },
  line: { type: "line", label: "Line", dataKind: "category", cartesian: true, supportsStacked: false, supportsOrientation: false, supportsZoom: true },
  area: { type: "area", label: "Area", dataKind: "category", cartesian: true, supportsStacked: true, supportsOrientation: false, supportsZoom: true },
  pie: { type: "pie", label: "Pie", dataKind: "category", cartesian: false, supportsStacked: false, supportsOrientation: false, supportsZoom: false },
  donut: { type: "donut", label: "Donut", dataKind: "category", cartesian: false, supportsStacked: false, supportsOrientation: false, supportsZoom: false },
  scatter: { type: "scatter", label: "Scatter", dataKind: "scatter", cartesian: true, supportsStacked: false, supportsOrientation: false, supportsZoom: true },
  radar: { type: "radar", label: "Radar", dataKind: "radar", cartesian: false, supportsStacked: false, supportsOrientation: false, supportsZoom: false },
  heatmap: { type: "heatmap", label: "Heatmap", dataKind: "heatmap", cartesian: true, supportsStacked: false, supportsOrientation: false, supportsZoom: false },
  treemap: { type: "treemap", label: "Treemap", dataKind: "treemap", cartesian: false, supportsStacked: false, supportsOrientation: false, supportsZoom: false },
  map: { type: "map", label: "Map", dataKind: "map", cartesian: false, supportsStacked: false, supportsOrientation: false, supportsZoom: false },
};

export function isChartType(value: unknown): value is ChartType {
  return typeof value === "string" && (CHART_TYPES as readonly string[]).includes(value);
}
