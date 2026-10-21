import type { EChartsCoreOption } from "echarts/core";

import type { ChartDataSource } from "./source";

export type EChartsOption = EChartsCoreOption;

export type ChartType =
  | "bar" | "line" | "area" | "pie" | "donut" | "scatter"
  | "radar" | "heatmap" | "treemap" | "map";

export type ChartPoint = number | null;

export interface CategoryData {
  categories: string[];
  series: { name: string; values: ChartPoint[] }[];
}

export interface ScatterData {
  series: { name: string; points: [number, number][] }[];
}

export interface RadarData {
  indicators: { name: string; max: number }[];
  series: { name: string; values: number[] }[];
}

export interface HeatmapData {
  xCategories: string[];
  yCategories: string[];
  values: [number, number, number][];
}

export interface TreeDatum {
  name: string;
  value?: number;
  children?: TreeDatum[];
}

export interface TreemapData {
  nodes: TreeDatum[];
}

export interface MapData {
  regions: { name: string; value: number | null }[];
  geometry: Record<string, unknown>;
  nameProperty?: string;
}

export interface ChartOptions {
  height?: number;
  width?: number;
  currency?: string;
  locale?: string;
  decimals?: number;
  palette?: string[];
  orientation?: "vertical" | "horizontal";
  stacked?: boolean;
  legend?: "bottom" | "right" | "none";
  grid?: boolean;
  labels?: boolean;
  zoom?: boolean;
  xTitle?: string;
  yTitle?: string;
}

export interface ChartAdvancedOptions {
  grid?: {
    left?: number;
    right?: number;
    top?: number;
    bottom?: number;
    containLabel?: boolean;
  };
  xAxis?: { min?: number; max?: number; inverse?: boolean };
  yAxis?: { min?: number; max?: number; inverse?: boolean };
  legend?: { show?: boolean; orient?: "horizontal" | "vertical" };
  label?: {
    show?: boolean;
    position?: "top" | "bottom" | "left" | "right" | "inside";
  };
  dataZoom?: { start?: number; end?: number };
  visualMap?: { min?: number; max?: number };
}

export interface ChartBase {
  version: 1;
  id?: string;
  title?: string;
  description?: string;
  caption?: string;
  altText?: string;
  options?: ChartOptions;
  advanced?: ChartAdvancedOptions;
}

type WithData<D> = { data: D; dataSource?: never } | { data?: never; dataSource: ChartDataSource };

export type BarChartSpec = ChartBase & { type: "bar" } & WithData<CategoryData>;
export type LineChartSpec = ChartBase & { type: "line" } & WithData<CategoryData>;
export type AreaChartSpec = ChartBase & { type: "area" } & WithData<CategoryData>;
export type PieChartSpec = ChartBase & { type: "pie" } & WithData<CategoryData>;
export type DonutChartSpec = ChartBase & { type: "donut" } & WithData<CategoryData>;
export type ScatterChartSpec = ChartBase & { type: "scatter" } & WithData<ScatterData>;
export type RadarChartSpec = ChartBase & { type: "radar" } & WithData<RadarData>;
export type HeatmapChartSpec = ChartBase & { type: "heatmap" } & WithData<HeatmapData>;
export type TreemapChartSpec = ChartBase & { type: "treemap" } & WithData<TreemapData>;
export type MapChartSpec = ChartBase & { type: "map" } & WithData<MapData>;

export type ChartSpec =
  | BarChartSpec | LineChartSpec | AreaChartSpec | PieChartSpec | DonutChartSpec
  | ScatterChartSpec | RadarChartSpec | HeatmapChartSpec | TreemapChartSpec | MapChartSpec;

export interface ChartRef {
  version: 1;
  src: string;
}

export type ChartInput = ChartSpec | ChartRef;

export type ResolvedChart =
  | (ChartBase & { type: "bar"; data: CategoryData })
  | (ChartBase & { type: "line"; data: CategoryData })
  | (ChartBase & { type: "area"; data: CategoryData })
  | (ChartBase & { type: "pie"; data: CategoryData })
  | (ChartBase & { type: "donut"; data: CategoryData })
  | (ChartBase & { type: "scatter"; data: ScatterData })
  | (ChartBase & { type: "radar"; data: RadarData })
  | (ChartBase & { type: "heatmap"; data: HeatmapData })
  | (ChartBase & { type: "treemap"; data: TreemapData })
  | (ChartBase & { type: "map"; data: MapData });

export interface ChartRenderContext {
  width: number;
  height: number;
  theme: "light" | "dark";
  locale: string;
  fontFamily: string;
  mode: "interactive" | "static";
}

export interface ChartValidationError {
  path: string;
  code: string;
  message: string;
}

export type ChartValidation =
  | { ok: true; value: ChartInput }
  | { ok: false; errors: ChartValidationError[] };

export interface ChartSnapshot {
  version: 1;
  input: ChartInput;
  chart: ResolvedChart;
  sources: { path: string; sha256: string }[];
  id: string;
  createdAt: string;
  engine: { id: "echarts"; version: "6.1.0" };
  converterVersion: 1;
}

export interface ChartResolveRequest {
  input: ChartInput;
  documentPath: string;
  documentContent?: string;
}
