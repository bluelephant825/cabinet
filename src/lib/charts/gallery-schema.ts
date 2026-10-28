import { GALLERY_TYPES, isGlType, type GalleryType } from "./gallery-types";
import type { GalleryChart } from "./gallery-types";
import type { ChartValidation, ChartValidationError } from "./types";
import { validateChartTextureDataUrl } from "./texture";

export type Shape = {
  type?: string; properties?: Record<string, Shape>; required?: string[];
  additionalProperties?: boolean; items?: Shape | Shape[]; additionalItems?: boolean;
  minItems?: number; maxItems?: number; uniqueItems?: boolean;
  minLength?: number; maxLength?: number; pattern?: string;
  minimum?: number; maximum?: number; enum?: readonly unknown[];
  oneOf?: Shape[]; $ref?: string;
};
const number: Shape = { type: "number" };
const name: Shape = { type: "string", minLength: 1, maxLength: 500 };
const array = (items: Shape, maxItems = 20_000, minItems = 1): Shape => ({ type: "array", items, minItems, maxItems });
const object = (properties: Record<string, Shape>, required = Object.keys(properties)): Shape =>
  ({ type: "object", properties, required, additionalProperties: false });
const tuple = (length: number): Shape => ({
  type: "array", items: Array.from({ length }, () => number), minItems: length, maxItems: length, additionalItems: false,
});
const names: Shape = { ...array(name), uniqueItems: true };
const ref = (definition: string): Shape => ({ $ref: `#/definitions/${definition}` });
const series = (points: Shape) => object({ series: array(object({ name, points: array(points) }), 32) });
const paths = (point: Shape) => object({ paths: array(object({ name, points: array(point, 20_000, 2) }), 32) });
const calendar = object({ values: array(object({
  date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, value: number,
})) });
const geometry: Shape = { type: "object" };
const geoCommon = { geometry, nameProperty: name };
const xyz = series(tuple(3));

export const GALLERY_SHAPES: Record<GalleryType, Shape> = {
  calendarHeatmap: calendar,
  calendarScatter: calendar,
  matrix: ref("heatmapData"),
  range: object({ categories: names, values: array(object({ name, category: name, start: number, end: number })) }),
  errorBar: object({ categories: names, values: array(object({ name, category: name, value: number, low: number, high: number })) }),
  violin: object({ series: array(object({ name, samples: array(number, 20_000, 2) }), 32) }),
  waterfall: ref("categoryData"),
  composite: object({
    layout: { enum: ["grid", "overlay"] },
    panels: array(object({
      id: name, type: { enum: ["bar", "line", "area", "scatter", "heatmap"] },
      data: { type: "object" },
    }), 16),
  }),
  geoScatter: object({ ...geoCommon, series: array(object({ name, points: array(tuple(3)) }), 32) }, ["geometry", "series"]),
  geoLines: object({ ...geoCommon, paths: array(object({ name, points: array(tuple(2), 20_000, 2) }), 32) }, ["geometry", "paths"]),
  bubble: xyz, bar3D: xyz, scatter3D: xyz, line3D: xyz,
  surface: object({ x: { ...array(number, 512, 2), uniqueItems: true }, y: { ...array(number, 512, 2), uniqueItems: true }, values: array(array(number, 512, 2), 512, 2) }),
  map3D: ref("mapData"),
  globe: object({
    texture: { oneOf: [
      object({ path: { type: "string", minLength: 1, maxLength: 1000 } }),
      object({ dataUrl: { type: "string", maxLength: 800_000, pattern: "^data:image/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$" } }),
    ] },
    points: array(object({
      name, longitude: { type: "number", minimum: -180, maximum: 180 },
      latitude: { type: "number", minimum: -90, maximum: 90 },
      altitude: { type: "number", minimum: 0, maximum: 1000 }, value: number,
    }), 20_000, 0),
  }, ["points"]),
  lines3D: paths(tuple(3)),
  scatterGL: ref("scatterData"),
  linesGL: ref("linesData"),
  flowGL: object({ vectors: array(tuple(4)) }),
  graphGL: ref("graphData"),
};

const ALIASES: Partial<Record<GalleryType, string>> = {
  matrix: "heatmap", waterfall: "bar", map3D: "map",
  scatterGL: "scatter", linesGL: "lines", graphGL: "graph",
};

export function validateShape(shape: Shape, value: unknown, path: string, errors: ChartValidationError[]): void {
  const fail = (message: string) => errors.push({ path, code: "invalid", message });
  if (shape.oneOf) {
    if (shape.oneOf.filter((branch) => {
      const branchErrors: ChartValidationError[] = [];
      validateShape(branch, value, path, branchErrors);
      return branchErrors.length === 0;
    }).length !== 1) fail("must match exactly one allowed shape");
    return;
  }
  if (shape.enum && !shape.enum.includes(value)) fail("unsupported value");
  if (shape.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) { fail("must be a finite number"); return; }
    if (shape.minimum !== undefined && value < shape.minimum || shape.maximum !== undefined && value > shape.maximum) fail("number is outside its supported range");
  } else if (shape.type === "string") {
    if (typeof value !== "string") { fail("must be a string"); return; }
    if (value.length < (shape.minLength ?? 0) || value.length > (shape.maxLength ?? Infinity)
      || shape.pattern && !new RegExp(shape.pattern).test(value)) fail("string has an invalid length or format");
  } else if (shape.type === "boolean") {
    if (typeof value !== "boolean") fail("must be a boolean");
  } else if (shape.type === "array") {
    if (!Array.isArray(value)) { fail("must be an array"); return; }
    if (value.length < (shape.minItems ?? 0) || value.length > (shape.maxItems ?? Infinity)) fail("array has an invalid length");
    if (shape.uniqueItems && new Set(value.map((entry) => JSON.stringify(entry))).size !== value.length) fail("entries must be unique");
    value.forEach((entry, index) => {
      const item = Array.isArray(shape.items) ? shape.items[index] : shape.items;
      if (item) validateShape(item, entry, `${path}[${index}]`, errors);
    });
  } else if (shape.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) { fail("must be an object"); return; }
    const record = value as Record<string, unknown>;
    for (const key of shape.required ?? []) if (!(key in record)) fail(`missing ${key}`);
    for (const [key, entry] of Object.entries(record)) {
      const child = shape.properties?.[key];
      if (child) validateShape(child, entry, `${path}.${key}`, errors);
      else if (shape.additionalProperties === false) fail(`unknown field ${key}`);
    }
  }
}

export function galleryPointCount(chart: GalleryChart): number {
  switch (chart.type) {
    case "bubble": case "bar3D": case "scatter3D": case "line3D": case "scatterGL": case "geoScatter":
      return chart.data.series.reduce((sum, series) => sum + series.points.length, 0);
    case "lines3D": case "linesGL": case "geoLines": return chart.data.paths.reduce((sum, path) => sum + path.points.length, 0);
    case "globe": return chart.data.points.length;
    case "map3D": return chart.data.regions.length;
    case "surface": return chart.data.x.length * chart.data.y.length;
    case "graphGL": return chart.data.nodes.length + chart.data.links.length;
    case "flowGL": return chart.data.vectors.length;
    case "waterfall": return chart.data.series.reduce((sum, series) => sum + series.values.length, 0);
    case "violin": return chart.data.series.reduce((sum, series) => sum + series.samples.length, 0);
    case "composite": return chart.data.panels.reduce((sum, panel) => sum + (panel.type === "heatmap"
      ? panel.data.values.length : panel.type === "scatter" ? panel.data.series.reduce((n, series) => n + series.points.length, 0)
        : panel.data.series.reduce((n, series) => n + series.values.length, 0)), 0);
    default: return chart.data.values.length;
  }
}

export function validateGalleryData(
  type: GalleryType, data: unknown, errors: ChartValidationError[],
  validate: (value: unknown) => ChartValidation,
): number {
  const issue = (message: string, path = "data") => errors.push({ path, code: "invalid", message });
  const checkLegacy = (legacyType: string, value: unknown) => {
    const result = validate({ version: 1, type: legacyType, data: value, ...(legacyType === "graph" && type === "graphGL" ? { options: { layout: "none" } } : {}) });
    if (!result.ok) errors.push(...result.errors);
  };
  const alias = ALIASES[type];
  if (alias) checkLegacy(alias, data);
  else validateShape(GALLERY_SHAPES[type], data, "data", errors);
  if (errors.length) return 0;
  const chart = data as Record<string, unknown>;
  if (Array.isArray(chart.series)) {
    const names = chart.series.map((series: { name: string }) => series.name);
    if (new Set(names).size !== names.length) issue("series names must be unique");
  }
  if (type === "globe") {
    const texture = chart.texture as { dataUrl?: string } | undefined;
    if (texture?.dataUrl) {
      try { validateChartTextureDataUrl(texture.dataUrl); } catch { issue("texture must be a valid, bounded PNG/JPEG data URL", "data.texture"); }
    }
  }
  if (type.startsWith("calendar")) {
    const seen = new Set<string>();
    let min = Infinity, max = -Infinity;
    for (const row of chart.values as { date: string; value: number }[]) {
      const timestamp = Date.parse(`${row.date}T00:00:00Z`);
      if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== row.date) issue("calendar dates must be real YYYY-MM-DD dates");
      if (seen.has(row.date)) issue("duplicate calendar date");
      seen.add(row.date);
      min = Math.min(min, timestamp); max = Math.max(max, timestamp);
    }
    if (max - min > 366 * 86400000) issue("calendar range cannot exceed 366 days");
  }
  if (type === "range" || type === "errorBar") {
    const categories = new Set(chart.categories as string[]);
    for (const row of chart.values as Record<string, string | number>[]) {
      if (!categories.has(row.category as string)) issue("unknown category");
      if (type === "range" && Number(row.start) > Number(row.end)) issue("range start must not exceed end");
      if (type === "errorBar" && !(Number(row.low) <= Number(row.value) && Number(row.value) <= Number(row.high))) issue("error bounds must contain the value");
    }
  }
  if (type === "waterfall" && (chart.series as unknown[]).length !== 1) issue("waterfall requires one series");
  if (type === "surface") {
    const { x, y, values } = chart as unknown as { x: number[]; y: number[]; values: number[][] };
    if (values.length !== y.length || values.some((row) => row.length !== x.length)) issue("surface rows must match y and columns must match x");
    if (x.some((v, i) => i > 0 && v <= x[i - 1]) || y.some((v, i) => i > 0 && v <= y[i - 1])) issue("surface axes must be strictly increasing");
  }
  if (type === "bubble" && (chart.series as { points: number[][] }[]).some((s) => s.points.some((p) => p[2] < 0))) issue("bubble sizes must be nonnegative");
  if (type === "lines3D") {
    for (const path of chart.paths as { points: number[][] }[]) for (const [lon, lat, altitude] of path.points) {
      if (Math.abs(lon) > 180 || Math.abs(lat) > 90 || altitude < 0 || altitude > 1000) issue("globe coordinates require longitude/latitude and altitude 0..1000");
    }
  }
  if (type === "geoScatter" || type === "geoLines") {
    const geo = chart.geometry as { features?: { properties?: Record<string, unknown> }[] };
    const property = chart.nameProperty as string | undefined ?? "name";
    checkLegacy("map", { geometry: geo, nameProperty: property, regions: [{ name: geo.features?.[0]?.properties?.[property] ?? "", value: 0 }] });
    const points = type === "geoScatter"
      ? (chart.series as { points: number[][] }[]).flatMap((s) => s.points)
      : (chart.paths as { points: number[][] }[]).flatMap((s) => s.points);
    if (points.some(([lon, lat]) => Math.abs(lon) > 180 || Math.abs(lat) > 90)) issue("geographic points must be longitude/latitude");
  }
  if (type === "composite") {
    const panels = chart.panels as { id: string; type: string; data: unknown }[];
    if (new Set(panels.map((p) => p.id)).size !== panels.length) issue("panel ids must be unique");
    let count = 0;
    for (const panel of panels) {
      checkLegacy(panel.type, panel.data);
      count += (panel.data as { series?: unknown[] }).series?.length ?? 1;
    }
    if (count > 32) issue("composites allow at most 32 total series");
    if (chart.layout === "overlay") {
      const categories = JSON.stringify((panels[0].data as { categories?: string[] }).categories);
      if (panels.some((p) => !["bar", "line", "area"].includes(p.type)
        || JSON.stringify((p.data as { categories?: string[] }).categories) !== categories)) issue("overlaid panels require matching category axes");
    }
  }
  if (type === "violin") {
    const entries = chart.series as { name: string; samples: number[] }[];
    if (new Set(entries.map((s) => s.name)).size !== entries.length) issue("series names must be unique");
  }
  return galleryPointCount({ type, data } as GalleryChart);
}

export const CAMERA_SHAPE = object({
  alpha: { type: "number", minimum: -90, maximum: 90 },
  beta: { type: "number", minimum: -180, maximum: 180 },
  distance: { type: "number", minimum: 30, maximum: 600 },
  projection: { enum: ["perspective", "orthographic"] },
}, []);

const color: Shape = { type: "string", pattern: "^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$" };
const fraction: Shape = { type: "number", minimum: 0, maximum: 1 };
const fontSize: Shape = { type: "number", minimum: 8, maximum: 64 };
const span = { text: { type: "string", maxLength: 2000 } as Shape, color, size: fontSize };
export const ANNOTATION_SHAPE = array({ oneOf: [
  object({ type: { enum: ["text"] }, x: fraction, y: fraction, ...span }, ["type", "x", "y", "text"]),
  object({ type: { enum: ["richText"] }, x: fraction, y: fraction,
    spans: array(object({ ...span, bold: { type: "boolean" }, italic: { type: "boolean" } }, ["text"]), 64) }),
  object({ type: { enum: ["line", "rect"] }, x: fraction, y: fraction, width: fraction, height: fraction, color }, ["type", "x", "y", "width", "height"]),
  object({ type: { enum: ["circle"] }, x: fraction, y: fraction, radius: fraction, color }, ["type", "x", "y", "radius"]),
] }, 32, 0);

export function gallerySchemaDefinitions() {
  return Object.fromEntries(GALLERY_TYPES.flatMap((type) => [
    [`${type}Data`, GALLERY_SHAPES[type]],
    [`${type}Chart`, {
      allOf: [
        { $ref: "#/definitions/base" },
        { type: "object", properties: { type: { const: type }, data: GALLERY_SHAPES[type] },
          oneOf: [{ required: ["data"] }, { required: ["dataSource"] }],
          not: { required: ["data", "dataSource"] } },
      ],
      description: isGlType(type) ? "WebGL chart; static export requires the daemon browser and supports PNG only." : "Cabinet-owned gallery preset.",
    }],
  ]));
}
