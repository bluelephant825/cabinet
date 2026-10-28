import type { ChartType } from "./types";
import { GALLERY_TYPES, GL_TYPES, isGlType, type GalleryType } from "./gallery-types";

export type ChartDataKind =
  | "category" | "scatter" | "radar" | "heatmap" | "treemap" | "map"
  | "ohlc" | "boxplot" | "graph" | "lines" | "parallel" | "gauge" | "themeRiver" | GalleryType;

export interface ChartTypeInfo {
  type: ChartType;
  label: string;
  dataKind: ChartDataKind;
  cartesian: boolean;
  supportsStacked: boolean;
  supportsOrientation: boolean;
  supportsZoom: boolean;
  renderer: "svg" | "webgl";
  staticFormats: readonly ("svg" | "png")[];
  supportsCamera: boolean;
}

export const CHART_TYPES: readonly ChartType[] = [
  "bar", "line", "area", "pie", "donut",
  "scatter", "radar", "heatmap", "treemap", "map",
  "candlestick", "boxplot", "graph", "lines", "tree", "sunburst",
  "parallel", "sankey", "chord", "funnel", "gauge",
  "pictorialBar", "themeRiver", "effectScatter",
  ...GALLERY_TYPES,
];

export const LEGACY_CHART_TYPES: readonly ChartType[] = [
  "bar", "line", "area", "pie", "donut",
  "scatter", "radar", "heatmap", "treemap", "map",
];

export const CHART_OPTION_TYPES: Record<string, readonly ChartType[]> = {
  layout: ["graph"],
  treeLayout: ["tree"],
  symbol: ["pictorialBar", "scatter", "effectScatter"],
  smooth: ["line", "area"],
  step: ["line", "area"],
  rose: ["pie", "donut"],
  coordinate: ["bar", "line", "area", "scatter", "effectScatter", "pictorialBar", "bubble"],
  camera: ["bar3D", "scatter3D", "line3D", "surface", "map3D", "globe", "lines3D"],
  lineWidth: ["line3D", "lines3D", "linesGL", "lines"],
  brush: ["bar", "line", "area", "scatter", "effectScatter", "heatmap", "candlestick", "boxplot", "bubble"],
};

export const CHART_GROUPS: { id: string; types: readonly ChartType[] }[] = [
  { id: "comparison", types: ["bar", "line", "area", "pictorialBar"] },
  { id: "distribution", types: ["pie", "donut", "scatter", "effectScatter", "boxplot", "heatmap"] },
  { id: "financial", types: ["candlestick"] },
  { id: "relationships", types: ["graph", "sankey", "chord", "lines"] },
  { id: "hierarchy", types: ["tree", "treemap", "sunburst"] },
  { id: "indicators", types: ["gauge", "funnel", "radar", "parallel", "themeRiver"] },
  { id: "geographic", types: ["map"] },
  { id: "gallery", types: GALLERY_TYPES.filter((type) => !isGlType(type)) },
  { id: "webgl", types: GL_TYPES },
];

const STANDARD = {
  renderer: "svg" as const,
  staticFormats: ["svg", "png"] as const,
  supportsCamera: false,
};

const OFF = {
  supportsStacked: false,
  supportsOrientation: false,
  supportsZoom: false,
};

export const CHART_CATALOG: Record<ChartType, ChartTypeInfo> = {
  bar: { type: "bar", label: "Bar", dataKind: "category", cartesian: true, supportsStacked: true, supportsOrientation: true, supportsZoom: true, ...STANDARD },
  line: { type: "line", label: "Line", dataKind: "category", cartesian: true, supportsStacked: true, supportsOrientation: false, supportsZoom: true, ...STANDARD },
  area: { type: "area", label: "Area", dataKind: "category", cartesian: true, supportsStacked: true, supportsOrientation: false, supportsZoom: true, ...STANDARD },
  pie: { type: "pie", label: "Pie", dataKind: "category", cartesian: false, ...OFF, ...STANDARD },
  donut: { type: "donut", label: "Donut", dataKind: "category", cartesian: false, ...OFF, ...STANDARD },
  scatter: { type: "scatter", label: "Scatter", dataKind: "scatter", cartesian: true, supportsStacked: false, supportsOrientation: false, supportsZoom: true, ...STANDARD },
  radar: { type: "radar", label: "Radar", dataKind: "radar", cartesian: false, ...OFF, ...STANDARD },
  heatmap: { type: "heatmap", label: "Heatmap", dataKind: "heatmap", cartesian: true, ...OFF, ...STANDARD },
  treemap: { type: "treemap", label: "Treemap", dataKind: "treemap", cartesian: false, ...OFF, ...STANDARD },
  map: { type: "map", label: "Map", dataKind: "map", cartesian: false, ...OFF, ...STANDARD },
  candlestick: { type: "candlestick", label: "Candlestick", dataKind: "ohlc", cartesian: true, supportsStacked: false, supportsOrientation: false, supportsZoom: true, ...STANDARD },
  boxplot: { type: "boxplot", label: "Boxplot", dataKind: "boxplot", cartesian: true, ...OFF, ...STANDARD },
  graph: { type: "graph", label: "Graph", dataKind: "graph", cartesian: false, ...OFF, ...STANDARD },
  lines: { type: "lines", label: "Lines", dataKind: "lines", cartesian: true, ...OFF, ...STANDARD },
  tree: { type: "tree", label: "Tree", dataKind: "treemap", cartesian: false, ...OFF, ...STANDARD },
  sunburst: { type: "sunburst", label: "Sunburst", dataKind: "treemap", cartesian: false, ...OFF, ...STANDARD },
  parallel: { type: "parallel", label: "Parallel", dataKind: "parallel", cartesian: false, ...OFF, ...STANDARD },
  sankey: { type: "sankey", label: "Sankey", dataKind: "graph", cartesian: false, ...OFF, ...STANDARD },
  chord: { type: "chord", label: "Chord", dataKind: "graph", cartesian: false, ...OFF, ...STANDARD },
  funnel: { type: "funnel", label: "Funnel", dataKind: "category", cartesian: false, ...OFF, ...STANDARD },
  gauge: { type: "gauge", label: "Gauge", dataKind: "gauge", cartesian: false, ...OFF, ...STANDARD },
  pictorialBar: { type: "pictorialBar", label: "Pictorial bar", dataKind: "category", cartesian: true, ...OFF, ...STANDARD },
  themeRiver: { type: "themeRiver", label: "Theme river", dataKind: "themeRiver", cartesian: false, ...OFF, ...STANDARD },
  effectScatter: { type: "effectScatter", label: "Effect scatter", dataKind: "scatter", cartesian: true, ...OFF, ...STANDARD },
  ...Object.fromEntries(GALLERY_TYPES.map((type) => [type, {
    type,
    label: ({
      calendarHeatmap: "Calendar heatmap", calendarScatter: "Calendar scatter",
      matrix: "Matrix heatmap", range: "Range / Gantt", errorBar: "Error bars",
      violin: "Violin", waterfall: "Waterfall", composite: "Mixed series / panels",
      geoScatter: "Geographic scatter", geoLines: "Geographic routes", bubble: "Bubble",
      bar3D: "3D bars", scatter3D: "3D scatter", line3D: "3D line", surface: "3D surface",
      map3D: "3D map", globe: "Globe", lines3D: "Globe routes",
      scatterGL: "Scatter GL", linesGL: "Lines GL", flowGL: "Flow GL", graphGL: "Graph GL",
    })[type],
    dataKind: ({ matrix: "heatmap", waterfall: "category", map3D: "map", scatterGL: "scatter",
      linesGL: "lines", graphGL: "graph" } as Partial<Record<GalleryType, ChartDataKind>>)[type] ?? type,
    cartesian: ["range", "errorBar", "violin", "waterfall", "bubble", "scatterGL", "linesGL", "flowGL"].includes(type),
    ...OFF,
    renderer: isGlType(type) ? "webgl" : "svg",
    staticFormats: isGlType(type) ? ["png"] : ["svg", "png"],
    supportsCamera: ["bar3D", "scatter3D", "line3D", "surface", "map3D", "globe", "lines3D"].includes(type),
  }])) as unknown as Record<GalleryType, ChartTypeInfo>,
};

export function isChartType(value: unknown): value is ChartType {
  return typeof value === "string" && (CHART_TYPES as readonly string[]).includes(value);
}
