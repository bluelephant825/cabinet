import type { CategoryData, ChartBase, GraphData, HeatmapData, MapData, ScatterData } from "./types";
import type { ChartDataSource } from "./source";

export interface CalendarData {
  values: { date: string; value: number }[];
}

export interface RangeData {
  categories: string[];
  values: { name: string; category: string; start: number; end: number }[];
}

export interface ErrorBarData {
  categories: string[];
  values: { name: string; category: string; value: number; low: number; high: number }[];
}

export interface ViolinData {
  series: { name: string; samples: number[] }[];
}

export interface XyzData {
  series: { name: string; points: [number, number, number][] }[];
}

export interface SurfaceData {
  x: number[];
  y: number[];
  values: number[][];
}

export interface GlobeData {
  texture?: { path: string } | { dataUrl: string };
  points: { name: string; longitude: number; latitude: number; altitude: number; value: number }[];
}

export interface GlobeLinesData {
  paths: { name: string; points: [number, number, number][] }[];
}

export interface VectorFieldData {
  vectors: [number, number, number, number][];
}

export interface GeographicPointsData {
  geometry: Record<string, unknown>;
  nameProperty?: string;
  series: { name: string; points: [number, number, number][] }[];
}

export interface GeographicLinesData {
  geometry: Record<string, unknown>;
  nameProperty?: string;
  paths: { name: string; points: [number, number][] }[];
}

export type CompositePanel =
  | { id: string; type: "bar" | "line" | "area"; data: CategoryData }
  | { id: string; type: "scatter"; data: ScatterData }
  | { id: string; type: "heatmap"; data: HeatmapData };

export interface CompositeData {
  layout: "grid" | "overlay";
  panels: CompositePanel[];
}

export interface GalleryData {
  calendarHeatmap: CalendarData;
  calendarScatter: CalendarData;
  matrix: HeatmapData;
  range: RangeData;
  errorBar: ErrorBarData;
  violin: ViolinData;
  waterfall: CategoryData;
  composite: CompositeData;
  geoScatter: GeographicPointsData;
  geoLines: GeographicLinesData;
  bubble: XyzData;
  bar3D: XyzData;
  scatter3D: XyzData;
  line3D: XyzData;
  surface: SurfaceData;
  map3D: MapData;
  globe: GlobeData;
  lines3D: GlobeLinesData;
  scatterGL: ScatterData;
  linesGL: { paths: { name: string; points: [number, number][] }[] };
  flowGL: VectorFieldData;
  graphGL: GraphData;
}

export type GalleryType = keyof GalleryData;
export type GalleryChart = {
  [K in GalleryType]: ChartBase & { type: K; data: GalleryData[K] };
}[GalleryType];
export type GallerySpec = {
  [K in GalleryType]: ChartBase & { type: K } & (
    { data: GalleryData[K]; dataSource?: never } | { data?: never; dataSource: ChartDataSource }
  );
}[GalleryType];

export const GL_TYPES = [
  "bar3D", "scatter3D", "line3D", "surface", "map3D", "globe",
  "lines3D", "scatterGL", "linesGL", "flowGL", "graphGL",
] as const satisfies readonly GalleryType[];

export const GALLERY_TYPES = [
  "calendarHeatmap", "calendarScatter", "matrix", "range", "errorBar", "violin",
  "waterfall", "composite", "geoScatter", "geoLines", "bubble", ...GL_TYPES,
] as const satisfies readonly GalleryType[];

export function isGalleryType(value: string): value is GalleryType {
  return (GALLERY_TYPES as readonly string[]).includes(value);
}

export function isGlType(value: string): boolean {
  return (GL_TYPES as readonly string[]).includes(value);
}

export interface ChartCamera {
  alpha?: number;
  beta?: number;
  distance?: number;
  projection?: "perspective" | "orthographic";
}

export type ChartAnnotation =
  | { type: "text"; x: number; y: number; text: string; color?: string; size?: number }
  | { type: "richText"; x: number; y: number; spans: { text: string; color?: string; bold?: boolean; italic?: boolean; size?: number }[] }
  | { type: "line" | "rect"; x: number; y: number; width: number; height: number; color?: string }
  | { type: "circle"; x: number; y: number; radius: number; color?: string };
