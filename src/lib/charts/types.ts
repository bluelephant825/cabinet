import type { EChartsCoreOption } from "echarts/core";

import type { ChartDataSource } from "./source";
import type { ChartAnnotation, ChartCamera, GalleryChart, GallerySpec, GalleryType } from "./gallery-types";

export type EChartsOption = EChartsCoreOption;

export type ChartType =
  | "bar" | "line" | "area" | "pie" | "donut" | "scatter"
  | "radar" | "heatmap" | "treemap" | "map"
  | "candlestick" | "boxplot" | "graph" | "lines" | "tree" | "sunburst"
  | "parallel" | "sankey" | "chord" | "funnel" | "gauge"
  | "pictorialBar" | "themeRiver" | "effectScatter" | GalleryType;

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

export interface OhlcDatum {
  open: number;
  close: number;
  low: number;
  high: number;
}

export interface CandlestickData {
  categories: string[];
  series: { name: string; values: OhlcDatum[] }[];
}

export interface BoxplotDatum {
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
}

export interface BoxplotData {
  categories: string[];
  series: { name: string; values: BoxplotDatum[]; outliers?: [number, number][] }[];
}

export interface GraphData {
  nodes: { id: string; name?: string; value?: number; x?: number; y?: number }[];
  links: { source: string; target: string; value?: number }[];
}

export interface GaugeData {
  min: number;
  max: number;
  values: { name: string; value: number }[];
}

export interface LinesData {
  paths: { name: string; points: [number, number][] }[];
}

export interface ParallelData {
  dimensions: ({ name: string; type: "value" | "time" } | { name: string; type: "category"; categories: string[] })[];
  series: { name: string; rows: (number | string)[][] }[];
}

export interface ThemeRiverData {
  values: { date: string; name: string; value: number }[];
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
  layout?: "none" | "circular";
  treeLayout?: "orthogonal" | "radial";
  symbol?: "circle" | "rect" | "roundRect" | "triangle" | "diamond" | "pin" | "arrow";
  smooth?: boolean;
  step?: "start" | "middle" | "end";
  rose?: "radius" | "area";
  coordinate?: "cartesian" | "polar";
  camera?: ChartCamera;
  lineWidth?: number;
  brush?: boolean;
  toolbox?: boolean;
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
  annotations?: ChartAnnotation[];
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
export type CandlestickChartSpec = ChartBase & { type: "candlestick" } & WithData<CandlestickData>;
export type BoxplotChartSpec = ChartBase & { type: "boxplot" } & WithData<BoxplotData>;
export type GraphChartSpec = ChartBase & { type: "graph" } & WithData<GraphData>;
export type LinesChartSpec = ChartBase & { type: "lines" } & WithData<LinesData>;
export type TreeChartSpec = ChartBase & { type: "tree" } & WithData<TreemapData>;
export type SunburstChartSpec = ChartBase & { type: "sunburst" } & WithData<TreemapData>;
export type ParallelChartSpec = ChartBase & { type: "parallel" } & WithData<ParallelData>;
export type SankeyChartSpec = ChartBase & { type: "sankey" } & WithData<GraphData>;
export type ChordChartSpec = ChartBase & { type: "chord" } & WithData<GraphData>;
export type FunnelChartSpec = ChartBase & { type: "funnel" } & WithData<CategoryData>;
export type GaugeChartSpec = ChartBase & { type: "gauge" } & WithData<GaugeData>;
export type PictorialBarChartSpec = ChartBase & { type: "pictorialBar" } & WithData<CategoryData>;
export type ThemeRiverChartSpec = ChartBase & { type: "themeRiver" } & WithData<ThemeRiverData>;
export type EffectScatterChartSpec = ChartBase & { type: "effectScatter" } & WithData<ScatterData>;

export type ChartSpec =
  | GallerySpec
  | BarChartSpec | LineChartSpec | AreaChartSpec | PieChartSpec | DonutChartSpec
  | ScatterChartSpec | RadarChartSpec | HeatmapChartSpec | TreemapChartSpec | MapChartSpec
  | CandlestickChartSpec | BoxplotChartSpec | GraphChartSpec | LinesChartSpec
  | TreeChartSpec | SunburstChartSpec | ParallelChartSpec | SankeyChartSpec | ChordChartSpec
  | FunnelChartSpec | GaugeChartSpec | PictorialBarChartSpec | ThemeRiverChartSpec
  | EffectScatterChartSpec;

export interface ChartRef {
  version: 1;
  src: string;
}

export interface PreparedChartImage {
  snapshotId: string;
  format: "png";
  mime: "image/png";
  inputPath: string;
  width: number;
  height: number;
  sha256: string;
  context: ChartRenderContext;
  rendererVersion: "echarts-gl-2.1.0-capture-v1";
  byteLength: number;
}

export type ChartInput = ChartSpec | ChartRef;

export type ResolvedChart =
  | GalleryChart
  | (ChartBase & { type: "bar"; data: CategoryData })
  | (ChartBase & { type: "line"; data: CategoryData })
  | (ChartBase & { type: "area"; data: CategoryData })
  | (ChartBase & { type: "pie"; data: CategoryData })
  | (ChartBase & { type: "donut"; data: CategoryData })
  | (ChartBase & { type: "scatter"; data: ScatterData })
  | (ChartBase & { type: "radar"; data: RadarData })
  | (ChartBase & { type: "heatmap"; data: HeatmapData })
  | (ChartBase & { type: "treemap"; data: TreemapData })
  | (ChartBase & { type: "map"; data: MapData })
  | (ChartBase & { type: "candlestick"; data: CandlestickData })
  | (ChartBase & { type: "boxplot"; data: BoxplotData })
  | (ChartBase & { type: "graph"; data: GraphData })
  | (ChartBase & { type: "lines"; data: LinesData })
  | (ChartBase & { type: "tree"; data: TreemapData })
  | (ChartBase & { type: "sunburst"; data: TreemapData })
  | (ChartBase & { type: "parallel"; data: ParallelData })
  | (ChartBase & { type: "sankey"; data: GraphData })
  | (ChartBase & { type: "chord"; data: GraphData })
  | (ChartBase & { type: "funnel"; data: CategoryData })
  | (ChartBase & { type: "gauge"; data: GaugeData })
  | (ChartBase & { type: "pictorialBar"; data: CategoryData })
  | (ChartBase & { type: "themeRiver"; data: ThemeRiverData })
  | (ChartBase & { type: "effectScatter"; data: ScatterData });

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
