import { CHART_OPTION_TYPES, isChartType } from "./catalog";
import { validateChartDataSource, validateChartRelativePath } from "./source";
import type { ChartInput, ChartType, ChartValidation, ChartValidationError } from "./types";
import { ANNOTATION_SHAPE, CAMERA_SHAPE, validateGalleryData, validateShape } from "./gallery-schema";
import { isGalleryType } from "./gallery-types";

export const CHART_LIMITS = {
  maxBytes: 1024 * 1024,
  maxSeries: 32,
  maxPoints: 20_000,
  maxTreeDepth: 8,
  maxIdLength: 200,
  maxTextLength: 2000,
  maxLabelLength: 500,
  maxGeometryBytes: 5 * 1024 * 1024,
  maxGeometryCoordinates: 100_000,
  maxPaletteColors: 64,
  maxGraphNodes: 2000,
  maxGraphEdges: 10000,
  maxGaugeValues: 8,
  maxParallelDimensions: 32,
  minParallelDimensions: 2,
  maxLinesPaths: 32,
  minWidth: 160,
  maxWidth: 4096,
  minHeight: 120,
  maxHeight: 1600,
  maxDecimals: 10,
  maxDeepScanDepth: 32,
} as const;

const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const TOP_LEVEL_KEYS = new Set([
  "version", "id", "title", "description", "caption", "altText",
  "type", "data", "dataSource", "options", "advanced", "annotations", "src",
]);
const SPEC_ONLY_KEYS = new Set([
  "id", "title", "description", "caption", "altText", "type", "data", "dataSource", "options", "advanced", "annotations",
]);
const OPTION_KEYS = new Set([
  "height", "width", "currency", "locale", "decimals", "palette",
  "orientation", "stacked", "legend", "grid", "labels", "zoom", "xTitle", "yTitle",
  "layout", "treeLayout", "symbol", "smooth", "step", "rose",
  "coordinate", "camera", "lineWidth", "brush", "toolbox",
]);
const ADVANCED_KEYS = new Set(["grid", "xAxis", "yAxis", "legend", "label", "dataZoom", "visualMap"]);

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const CURRENCY_CODE = /^[A-Za-z]{3}$/;
const LOCALE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/;

export function validateChart(input: unknown): ChartValidation {
  const errors: ChartValidationError[] = [];
  if (!isPlainObject(input)) {
    return fail([{ path: "", code: "type", message: "chart input must be a plain object" }]);
  }

  checkSerializedSize(input, "", errors);
  scanValue(input, "", errors, 0);
  if (errors.length) return fail(errors);

  if (input.version !== 1) {
    errors.push({ path: "version", code: "version", message: "version must be 1" });
  }
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      errors.push({ path: key, code: "unknown_field", message: `unknown top-level field "${key}"` });
    }
  }

  if (input.src !== undefined) {
    for (const key of Object.keys(input)) {
      if (SPEC_ONLY_KEYS.has(key)) {
        errors.push({ path: key, code: "exclusive", message: `"${key}" is not allowed on a chart file reference` });
      }
    }
    validateChartRelativePath(input.src, "src", errors);
    return errors.length ? fail(errors) : { ok: true, value: input as unknown as ChartInput };
  }

  if (!isChartType(input.type)) {
    errors.push({ path: "type", code: "invalid", message: `unsupported chart type ${JSON.stringify(input.type)}` });
    return fail(errors);
  }

  validateMeta(input, errors);
  if (input.annotations !== undefined) validateShape(ANNOTATION_SHAPE, input.annotations, "annotations", errors);
  validateOptions(input.options, errors, input.type as ChartType);
  validateAdvanced(input.advanced, errors);

  const hasData = input.data !== undefined;
  const hasSource = input.dataSource !== undefined;
  if (hasData && hasSource) {
    errors.push({ path: "data", code: "exclusive", message: "chart must define exactly one of data or dataSource" });
  } else if (hasSource) {
    validateChartDataSource(input.dataSource, "dataSource", errors, input.type as ChartType);
  } else if (!hasData) {
    errors.push({ path: "data", code: "required", message: "chart must define data or dataSource" });
  } else {
    validateData(input.type as string, input.data, errors, input.options);
  }

  return errors.length ? fail(errors) : { ok: true, value: input as unknown as ChartInput };
}


function validateMeta(input: Record<string, unknown>, errors: ChartValidationError[]): void {
  if (input.id !== undefined && (typeof input.id !== "string" || input.id.length === 0 || input.id.length > CHART_LIMITS.maxIdLength)) {
    errors.push({ path: "id", code: "invalid", message: `id must be a non-empty string up to ${CHART_LIMITS.maxIdLength} characters` });
  }
  for (const key of ["title", "description", "caption", "altText"] as const) {
    const value = input[key];
    if (value !== undefined && (typeof value !== "string" || value.length > CHART_LIMITS.maxTextLength)) {
      errors.push({ path: key, code: "invalid", message: `${key} must be a string up to ${CHART_LIMITS.maxTextLength} characters` });
    }
  }
}


function validateOptions(input: unknown, errors: ChartValidationError[], chartType?: ChartType): void {
  if (input === undefined) return;
  if (!isPlainObject(input)) {
    errors.push({ path: "options", code: "type", message: "options must be a plain object" });
    return;
  }
  for (const key of Object.keys(input)) {
    if (!OPTION_KEYS.has(key)) {
      errors.push({ path: `options.${key}`, code: "unknown_field", message: `unknown option "${key}"` });
    }
  }
  if (input.width !== undefined) checkRange(input.width, "options.width", CHART_LIMITS.minWidth, CHART_LIMITS.maxWidth, errors);
  if (input.height !== undefined) checkRange(input.height, "options.height", CHART_LIMITS.minHeight, CHART_LIMITS.maxHeight, errors);
  if (input.decimals !== undefined) {
    if (typeof input.decimals !== "number" || !Number.isInteger(input.decimals) || input.decimals < 0 || input.decimals > CHART_LIMITS.maxDecimals) {
      errors.push({ path: "options.decimals", code: "range", message: `decimals must be an integer between 0 and ${CHART_LIMITS.maxDecimals}` });
    }
  }
  if (input.currency !== undefined && (typeof input.currency !== "string" || !CURRENCY_CODE.test(input.currency))) {
    errors.push({ path: "options.currency", code: "invalid", message: "currency must be a three-letter ISO 4217 code" });
  }
  if (input.locale !== undefined && (typeof input.locale !== "string" || input.locale.length > 35 || !LOCALE_TAG.test(input.locale))) {
    errors.push({ path: "options.locale", code: "invalid", message: "locale must be a BCP 47 language tag" });
  }
  if (input.palette !== undefined) {
    if (!Array.isArray(input.palette) || input.palette.length === 0 || input.palette.length > CHART_LIMITS.maxPaletteColors
      || input.palette.some((c) => typeof c !== "string" || !HEX_COLOR.test(c))) {
      errors.push({ path: "options.palette", code: "invalid", message: "palette must be 1-64 hex color strings" });
    }
  }
  if (input.orientation !== undefined && input.orientation !== "vertical" && input.orientation !== "horizontal") {
    errors.push({ path: "options.orientation", code: "invalid", message: 'orientation must be "vertical" or "horizontal"' });
  }
  for (const key of ["stacked", "grid", "labels", "zoom", "brush", "toolbox"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "boolean") {
      errors.push({ path: `options.${key}`, code: "type", message: `${key} must be a boolean` });
    }
  }
  if (input.legend !== undefined && input.legend !== "bottom" && input.legend !== "right" && input.legend !== "none") {
    errors.push({ path: "options.legend", code: "invalid", message: 'legend must be "bottom", "right" or "none"' });
  }
  for (const key of ["xTitle", "yTitle"] as const) {
    const value = input[key];
    if (value !== undefined && (typeof value !== "string" || value.length > CHART_LIMITS.maxLabelLength)) {
      errors.push({ path: `options.${key}`, code: "invalid", message: `${key} must be a string up to ${CHART_LIMITS.maxLabelLength} characters` });
    }
  }

  if (input.layout !== undefined && input.layout !== "none" && input.layout !== "circular") {
    errors.push({ path: "options.layout", code: "invalid", message: 'layout must be "none" or "circular"' });
  }
  if (input.treeLayout !== undefined && input.treeLayout !== "orthogonal" && input.treeLayout !== "radial") {
    errors.push({ path: "options.treeLayout", code: "invalid", message: 'treeLayout must be "orthogonal" or "radial"' });
  }
  if (input.symbol !== undefined && !["circle", "rect", "roundRect", "triangle", "diamond", "pin", "arrow"].includes(input.symbol as string)) {
    errors.push({ path: "options.symbol", code: "invalid", message: 'symbol must be "circle", "rect", "roundRect", "triangle", "diamond", "pin" or "arrow"' });
  }
  if (input.smooth !== undefined && typeof input.smooth !== "boolean") {
    errors.push({ path: "options.smooth", code: "type", message: "smooth must be a boolean" });
  }
  if (input.step !== undefined && input.step !== "start" && input.step !== "middle" && input.step !== "end") {
    errors.push({ path: "options.step", code: "invalid", message: 'step must be "start", "middle" or "end"' });
  }
  if (input.rose !== undefined && input.rose !== "radius" && input.rose !== "area") {
    errors.push({ path: "options.rose", code: "invalid", message: 'rose must be "radius" or "area"' });
  }
  if (input.coordinate !== undefined && input.coordinate !== "cartesian" && input.coordinate !== "polar") {
    errors.push({ path: "options.coordinate", code: "invalid", message: "coordinate must be cartesian or polar" });
  }
  if (input.camera !== undefined) validateShape(CAMERA_SHAPE, input.camera, "options.camera", errors);
  if (input.lineWidth !== undefined) checkRange(input.lineWidth, "options.lineWidth", 1, chartType === "linesGL" ? 1 : 10, errors);

  if (chartType !== undefined) {
    const incompatible = (key: string, types: readonly ChartType[]) => {
      if (input[key] !== undefined && !types.includes(chartType)) {
        errors.push({ path: `options.${key}`, code: "incompatible", message: `"${key}" is only supported for ${types.join("/")}` });
      }
    };
    for (const [key, types] of Object.entries(CHART_OPTION_TYPES)) incompatible(key, types);
    if (input.smooth !== undefined && input.step !== undefined) {
      errors.push({ path: "options.step", code: "incompatible", message: "step and smooth cannot be combined" });
    }
  }
}

function checkRange(value: unknown, path: string, min: number, max: number, errors: ChartValidationError[]): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    errors.push({ path, code: "range", message: `must be a finite number between ${min} and ${max}` });
  }
}


function validateAdvanced(input: unknown, errors: ChartValidationError[]): void {
  if (input === undefined) return;
  if (!isPlainObject(input)) {
    errors.push({ path: "advanced", code: "type", message: "advanced must be a plain object" });
    return;
  }
  for (const key of Object.keys(input)) {
    if (!ADVANCED_KEYS.has(key)) {
      errors.push({ path: `advanced.${key}`, code: "unknown_field", message: `unknown advanced option "${key}"` });
    }
  }

  const section = (key: string, fields: Record<string, "number" | "boolean" | "percent" | "orient" | "labelPosition" | "gridBound">) => {
    const value = input[key];
    if (value === undefined) return;
    const path = `advanced.${key}`;
    if (!isPlainObject(value)) {
      errors.push({ path, code: "type", message: `${path} must be a plain object` });
      return;
    }
    for (const sub of Object.keys(value)) {
      const kind = fields[sub];
      if (kind === undefined) {
        errors.push({ path: `${path}.${sub}`, code: "unknown_field", message: `unknown ${key} option "${sub}"` });
        continue;
      }
      const v = value[sub];
      if (kind === "boolean" && typeof v !== "boolean") {
        errors.push({ path: `${path}.${sub}`, code: "type", message: "must be a boolean" });
      } else if (kind === "number" && (typeof v !== "number" || !Number.isFinite(v))) {
        errors.push({ path: `${path}.${sub}`, code: "finite", message: "must be a finite number" });
      } else if (kind === "percent" && (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100)) {
        errors.push({ path: `${path}.${sub}`, code: "range", message: "must be a number between 0 and 100" });
      } else if (kind === "orient" && v !== "horizontal" && v !== "vertical") {
        errors.push({ path: `${path}.${sub}`, code: "invalid", message: 'must be "horizontal" or "vertical"' });
      } else if (kind === "labelPosition" && !["top", "bottom", "left", "right", "inside"].includes(v as string)) {
        errors.push({ path: `${path}.${sub}`, code: "invalid", message: 'must be "top", "bottom", "left", "right" or "inside"' });
      } else if (kind === "gridBound" && (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > CHART_LIMITS.maxWidth)) {
        errors.push({ path: `${path}.${sub}`, code: "range", message: `must be a number between 0 and ${CHART_LIMITS.maxWidth}` });
      }
    }
  };

  section("grid", { left: "gridBound", right: "gridBound", top: "gridBound", bottom: "gridBound", containLabel: "boolean" });
  section("xAxis", { min: "number", max: "number", inverse: "boolean" });
  section("yAxis", { min: "number", max: "number", inverse: "boolean" });
  section("legend", { show: "boolean", orient: "orient" });
  section("label", { show: "boolean", position: "labelPosition" });
  section("dataZoom", { start: "percent", end: "percent" });
  section("visualMap", { min: "number", max: "number" });

  for (const key of ["xAxis", "yAxis", "visualMap"] as const) {
    const value = input[key];
    if (!isPlainObject(value)) continue;
    const min = value.min;
    const max = value.max;
    if (typeof min === "number" && Number.isFinite(min) && typeof max === "number" && Number.isFinite(max) && min > max) {
      errors.push({ path: `advanced.${key}`, code: "range", message: `${key}.min must be <= ${key}.max` });
    }
  }
  const zoom = input.dataZoom;
  if (isPlainObject(zoom)) {
    const start = zoom.start;
    const end = zoom.end;
    if (typeof start === "number" && Number.isFinite(start) && typeof end === "number" && Number.isFinite(end) && start > end) {
      errors.push({ path: "advanced.dataZoom", code: "range", message: "dataZoom.start must be <= dataZoom.end" });
    }
  }
}


function validateData(type: string, data: unknown, errors: ChartValidationError[], options?: unknown): void {
  if (!isPlainObject(data)) {
    errors.push({ path: "data", code: "type", message: "data must be a plain object" });
    return;
  }
  const counter = { count: 0 };
  switch (type) {
    case "bar": case "line": case "area":
      validateCategoryData(data, errors, counter, false);
      break;
    case "pie": case "donut":
      validateCategoryData(data, errors, counter, true);
      break;
    case "scatter": case "effectScatter": validateScatterData(data, errors, counter); break;
    case "radar": validateRadarData(data, errors, counter); break;
    case "heatmap": validateHeatmapData(data, errors, counter); break;
    case "treemap": case "tree": case "sunburst": validateTreemapData(data, errors, counter); break;
    case "map": validateMapData(data, errors, counter); break;
    case "funnel": validateFunnelData(data, errors, counter); break;
    case "pictorialBar": validateCategoryData(data, errors, counter, false); break;
    case "candlestick": validateCandlestickData(data, errors, counter); break;
    case "boxplot": validateBoxplotData(data, errors, counter); break;
    case "graph": case "sankey": case "chord":
      validateGraphData(data, errors, counter, type, options);
      break;
    case "lines": validateLinesData(data, errors, counter); break;
    case "parallel": validateParallelData(data, errors, counter); break;
    case "gauge": validateGaugeData(data, errors, counter); break;
    case "themeRiver": validateThemeRiverData(data, errors, counter); break;
    default:
      if (isGalleryType(type)) counter.count += validateGalleryData(type, data, errors, validateChart);
  }
  if (counter.count > CHART_LIMITS.maxPoints) {
    errors.push({ path: "data", code: "too_large", message: `chart plots ${counter.count} values; the limit is ${CHART_LIMITS.maxPoints}` });
  }
}

function validateFunnelData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["categories", "series"], "data", errors);
  const categories = checkCategoryList(data.categories, "data.categories", errors);
  const series = checkSeriesList(data.series, "data.series", errors);
  if (series.length > 1) {
    errors.push({ path: "data.series", code: "invalid", message: "funnel charts require exactly one series" });
  }
  series.forEach((s, i) => {
    const sPath = `data.series[${i}]`;
    checkKeys(s, ["name", "values"], sPath, errors);
    if (!Array.isArray(s.values)) {
      errors.push({ path: `${sPath}.values`, code: "type", message: "values must be an array" });
      return;
    }
    if (categories.length > 0 && s.values.length !== categories.length) {
      errors.push({ path: `${sPath}.values`, code: "length", message: `series has ${s.values.length} values but there are ${categories.length} categories` });
    }
    counter.count += s.values.length;
    for (let j = 0; j < s.values.length; j++) {
      const v = s.values[j];
      checkPoint(v, `${sPath}.values[${j}]`, errors);
      if (typeof v === "number" && v < 0) {
        errors.push({ path: `${sPath}.values[${j}]`, code: "range", message: "funnel values must be non-negative" });
      }
    }
  });
}

function validateCandlestickData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["categories", "series"], "data", errors);
  const categories = checkCategoryList(data.categories, "data.categories", errors);
  const series = checkSeriesList(data.series, "data.series", errors);
  series.forEach((s, i) => {
    const sPath = `data.series[${i}]`;
    checkKeys(s, ["name", "values"], sPath, errors);
    if (!Array.isArray(s.values)) {
      errors.push({ path: `${sPath}.values`, code: "type", message: "values must be an array" });
      return;
    }
    if (categories.length > 0 && s.values.length !== categories.length) {
      errors.push({ path: `${sPath}.values`, code: "length", message: `series has ${s.values.length} values but there are ${categories.length} categories` });
    }
    counter.count += s.values.length;
    for (let j = 0; j < s.values.length; j++) {
      const v = s.values[j];
      const vPath = `${sPath}.values[${j}]`;
      if (!isPlainObject(v)) {
        errors.push({ path: vPath, code: "type", message: "candlestick value must be { open, close, low, high }" });
        continue;
      }
      checkKeys(v, ["open", "close", "low", "high"], vPath, errors);
      let ok = checkNumber(v.open, `${vPath}.open`, errors);
      ok = checkNumber(v.close, `${vPath}.close`, errors) && ok;
      ok = checkNumber(v.low, `${vPath}.low`, errors) && ok;
      ok = checkNumber(v.high, `${vPath}.high`, errors) && ok;
      if (ok) {
        if (v.low as number > Math.min(v.open as number, v.close as number)) {
          errors.push({ path: `${vPath}.low`, code: "range", message: "low must be <= min(open, close)" });
        }
        if (v.high as number < Math.max(v.open as number, v.close as number)) {
          errors.push({ path: `${vPath}.high`, code: "range", message: "high must be >= max(open, close)" });
        }
      }
    }
  });
}

function validateBoxplotData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["categories", "series"], "data", errors);
  const categories = checkCategoryList(data.categories, "data.categories", errors);
  const series = checkSeriesList(data.series, "data.series", errors);
  series.forEach((s, i) => {
    const sPath = `data.series[${i}]`;
    checkKeys(s, ["name", "values", "outliers"], sPath, errors);
    if (!Array.isArray(s.values)) {
      errors.push({ path: `${sPath}.values`, code: "type", message: "values must be an array" });
      return;
    }
    if (categories.length > 0 && s.values.length !== categories.length) {
      errors.push({ path: `${sPath}.values`, code: "length", message: `series has ${s.values.length} values but there are ${categories.length} categories` });
    }
    counter.count += s.values.length;
    for (let j = 0; j < s.values.length; j++) {
      const v = s.values[j];
      const vPath = `${sPath}.values[${j}]`;
      if (!isPlainObject(v)) {
        errors.push({ path: vPath, code: "type", message: "boxplot value must be { min, q1, median, q3, max }" });
        continue;
      }
      checkKeys(v, ["min", "q1", "median", "q3", "max"], vPath, errors);
      const nums = ["min", "q1", "median", "q3", "max"] as const;
      let ordered = true;
      let prev = -Infinity;
      for (const key of nums) {
        if (checkNumber(v[key], `${vPath}.${key}`, errors)) {
          if ((v[key] as number) < prev) ordered = false;
          prev = v[key] as number;
        } else {
          ordered = false;
        }
      }
      if (!ordered) {
        errors.push({ path: vPath, code: "range", message: "must satisfy min <= q1 <= median <= q3 <= max" });
      }
    }
    if (s.outliers !== undefined) {
      if (!Array.isArray(s.outliers)) {
        errors.push({ path: `${sPath}.outliers`, code: "type", message: "outliers must be an array of [categoryIndex, value] pairs" });
      } else {
        counter.count += s.outliers.length;
        for (let j = 0; j < s.outliers.length; j++) {
          const o = s.outliers[j];
          const oPath = `${sPath}.outliers[${j}]`;
          if (!Array.isArray(o) || o.length !== 2) {
            errors.push({ path: oPath, code: "invalid", message: "outlier must be a [categoryIndex, value] pair" });
            continue;
          }
          checkIndex(o[0], `${oPath}[0]`, categories.length, errors);
          checkNumber(o[1], `${oPath}[1]`, errors);
        }
      }
    }
  });
}

function validateGraphData(
  data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number },
  type: "graph" | "sankey" | "chord", options?: unknown,
): void {
  checkKeys(data, ["nodes", "links"], "data", errors);
  if (!Array.isArray(data.nodes) || data.nodes.length === 0) {
    errors.push({ path: "data.nodes", code: "type", message: "nodes must be a non-empty array" });
    return;
  }
  if (data.nodes.length > CHART_LIMITS.maxGraphNodes) {
    errors.push({ path: "data.nodes", code: "too_large", message: `graph has ${data.nodes.length} nodes; the limit is ${CHART_LIMITS.maxGraphNodes}` });
  }
  counter.count += data.nodes.length;
  const ids = new Set<string>();
  const coords = new Map<string, { hasX: boolean; hasY: boolean }>();
  data.nodes.forEach((node, i) => {
    const nPath = `data.nodes[${i}]`;
    if (!isPlainObject(node)) {
      errors.push({ path: nPath, code: "type", message: "graph node must be a plain object" });
      return;
    }
    checkKeys(node, ["id", "name", "value", "x", "y"], nPath, errors);
    if (checkName(node.id, `${nPath}.id`, errors)) {
      if (ids.has(node.id)) {
        errors.push({ path: `${nPath}.id`, code: "duplicate", message: `duplicate node id "${node.id}"` });
      }
      ids.add(node.id);
    }
    if (node.name !== undefined) checkName(node.name, `${nPath}.name`, errors);
    if (node.value !== undefined) checkNumber(node.value, `${nPath}.value`, errors);
    const hasX = node.x !== undefined;
    const hasY = node.y !== undefined;
    if (hasX !== hasY) {
      errors.push({ path: nPath, code: "invalid", message: "x and y must be provided together or not at all" });
    }
    if (hasX) {
      checkNumber(node.x, `${nPath}.x`, errors);
      checkNumber(node.y, `${nPath}.y`, errors);
    }
    if (typeof node.id === "string") coords.set(node.id, { hasX, hasY });
  });
  if (!Array.isArray(data.links)) {
    errors.push({ path: "data.links", code: "type", message: "links must be an array" });
    return;
  }
  if (data.links.length > CHART_LIMITS.maxGraphEdges) {
    errors.push({ path: "data.links", code: "too_large", message: `graph has ${data.links.length} links; the limit is ${CHART_LIMITS.maxGraphEdges}` });
  }
  counter.count += data.links.length;
  const adjacency = new Map<string, string[]>();
  data.links.forEach((link, i) => {
    const lPath = `data.links[${i}]`;
    if (!isPlainObject(link)) {
      errors.push({ path: lPath, code: "type", message: "graph link must be a plain object" });
      return;
    }
    checkKeys(link, ["source", "target", "value"], lPath, errors);
    const sourceOk = checkName(link.source, `${lPath}.source`, errors);
    const targetOk = checkName(link.target, `${lPath}.target`, errors);
    if (sourceOk && !ids.has(link.source as string)) {
      errors.push({ path: `${lPath}.source`, code: "invalid", message: `link source "${link.source}" does not match a node id` });
    }
    if (targetOk && !ids.has(link.target as string)) {
      errors.push({ path: `${lPath}.target`, code: "invalid", message: `link target "${link.target}" does not match a node id` });
    }
    if (type === "sankey" && sourceOk && targetOk && link.source === link.target) {
      errors.push({ path: lPath, code: "invalid", message: "sankey self-links are not allowed" });
    }
    if (link.value === undefined) {
      if (type !== "graph") {
        errors.push({ path: `${lPath}.value`, code: "required", message: `${type} links require a weight` });
      }
    } else if (checkNumber(link.value, `${lPath}.value`, errors)) {
      if ((link.value as number) < 0) {
        errors.push({ path: `${lPath}.value`, code: "range", message: "link weight must be non-negative" });
      }
    }
    if (type === "sankey" && sourceOk && targetOk
      && ids.has(link.source as string) && ids.has(link.target as string)) {
      const list = adjacency.get(link.source as string) ?? [];
      list.push(link.target as string);
      adjacency.set(link.source as string, list);
    }
  });
  if (type === "sankey") {
    const indegree = new Map([...ids].map((id) => [id, 0]));
    for (const targets of adjacency.values()) {
      for (const target of targets) {
        if (indegree.has(target)) indegree.set(target, indegree.get(target)! + 1);
      }
    }
    const queue = [...ids].filter((id) => indegree.get(id) === 0);
    for (let i = 0; i < queue.length; i++) {
      for (const target of adjacency.get(queue[i] as string) ?? []) {
        if (!indegree.has(target)) continue;
        const remaining = indegree.get(target)! - 1;
        indegree.set(target, remaining);
        if (remaining === 0) queue.push(target);
      }
    }
    if (queue.length !== ids.size) {
      errors.push({ path: "data.links", code: "cycle", message: "sankey links must form an acyclic graph" });
    }
  }
  if (type === "graph") {
    const layout = isPlainObject(options) ? options.layout : undefined;
    if (layout === "none") {
      for (const [id, pos] of coords) {
        if (!pos.hasX) {
          errors.push({ path: "data.nodes", code: "required", message: `graph layout "none" requires x/y coordinates for every node; "${id}" is missing them` });
        }
      }
    }
  }
}

function validateLinesData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["paths"], "data", errors);
  if (!Array.isArray(data.paths) || data.paths.length === 0) {
    errors.push({ path: "data.paths", code: "type", message: "paths must be a non-empty array" });
    return;
  }
  if (data.paths.length > CHART_LIMITS.maxLinesPaths) {
    errors.push({ path: "data.paths", code: "too_large", message: `lines has ${data.paths.length} paths; the limit is ${CHART_LIMITS.maxLinesPaths}` });
  }
  const seen = new Set<string>();
  data.paths.forEach((entry, i) => {
    const pPath = `data.paths[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ path: pPath, code: "type", message: "path entry must be a plain object" });
      return;
    }
    checkKeys(entry, ["name", "points"], pPath, errors);
    if (checkName(entry.name, `${pPath}.name`, errors)) {
      if (seen.has(entry.name)) {
        errors.push({ path: `${pPath}.name`, code: "duplicate", message: `duplicate path name "${entry.name}"` });
      }
      seen.add(entry.name);
    }
    if (!Array.isArray(entry.points) || entry.points.length < 2) {
      errors.push({ path: `${pPath}.points`, code: "type", message: "points must be an array of at least 2 [x, y] pairs" });
      return;
    }
    counter.count += entry.points.length;
    for (let j = 0; j < entry.points.length; j++) {
      const p = entry.points[j];
      const ptPath = `${pPath}.points[${j}]`;
      if (!Array.isArray(p) || p.length !== 2) {
        errors.push({ path: ptPath, code: "invalid", message: "point must be a [x, y] pair" });
        continue;
      }
      checkNumber(p[0], `${ptPath}[0]`, errors);
      checkNumber(p[1], `${ptPath}[1]`, errors);
    }
  });
}

function validateParallelData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["dimensions", "series"], "data", errors);
  if (!Array.isArray(data.dimensions)
    || data.dimensions.length < CHART_LIMITS.minParallelDimensions
    || data.dimensions.length > CHART_LIMITS.maxParallelDimensions) {
    errors.push({ path: "data.dimensions", code: "invalid", message: `dimensions must contain ${CHART_LIMITS.minParallelDimensions}..${CHART_LIMITS.maxParallelDimensions} entries` });
    return;
  }
  const names = new Set<string>();
  const dims: { type: string; categories: string[] }[] = [];
  data.dimensions.forEach((dim, i) => {
    const dPath = `data.dimensions[${i}]`;
    if (!isPlainObject(dim)) {
      errors.push({ path: dPath, code: "type", message: "dimension must be a plain object" });
      dims.push({ type: "value", categories: [] });
      return;
    }
    checkKeys(dim, ["name", "type", "categories"], dPath, errors);
    if (checkName(dim.name, `${dPath}.name`, errors)) {
      if (names.has(dim.name)) {
        errors.push({ path: `${dPath}.name`, code: "duplicate", message: `duplicate dimension "${dim.name}"` });
      }
      names.add(dim.name);
    }
    if (dim.type !== "value" && dim.type !== "time" && dim.type !== "category") {
      errors.push({ path: `${dPath}.type`, code: "invalid", message: 'dimension type must be "value", "time" or "category"' });
    }
    if (dim.type === "category") {
      checkCategoryList(dim.categories, `${dPath}.categories`, errors);
    } else if (dim.categories !== undefined) {
      errors.push({ path: `${dPath}.categories`, code: "invalid", message: "categories is only allowed on category dimensions" });
    }
    dims.push({ type: dim.type as string, categories: Array.isArray(dim.categories) ? dim.categories : [] });
  });
  const series = checkSeriesList(data.series, "data.series", errors);
  series.forEach((s, i) => {
    const sPath = `data.series[${i}]`;
    checkKeys(s, ["name", "rows"], sPath, errors);
    if (!Array.isArray(s.rows) || s.rows.length === 0) {
      errors.push({ path: `${sPath}.rows`, code: "type", message: "rows must be a non-empty array" });
      return;
    }
    counter.count += s.rows.length * dims.length;
    for (let j = 0; j < s.rows.length; j++) {
      const row = s.rows[j];
      const rPath = `${sPath}.rows[${j}]`;
      if (!Array.isArray(row)) {
        errors.push({ path: rPath, code: "type", message: "row must be an array" });
        continue;
      }
      if (row.length !== dims.length) {
        errors.push({ path: rPath, code: "length", message: `row has ${row.length} cells but there are ${dims.length} dimensions` });
        continue;
      }
      for (let k = 0; k < row.length; k++) {
        const dim = dims[k];
        const cell = row[k];
        if (dim.type === "category") {
          if (typeof cell !== "string" || !dim.categories.includes(cell)) {
            errors.push({ path: `${rPath}[${k}]`, code: "invalid", message: `cell must be one of the dimension's categories` });
          }
        } else {
          if (checkNumber(cell, `${rPath}[${k}]`, errors) && dim.type === "time"
            && Math.abs(cell as number) > 8.64e15) {
            errors.push({ path: `${rPath}[${k}]`, code: "range", message: "time cells must be epoch milliseconds within ±8.64e15" });
          }
        }
      }
    }
  });
}

function validateGaugeData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["min", "max", "values"], "data", errors);
  const minOk = checkNumber(data.min, "data.min", errors);
  const maxOk = checkNumber(data.max, "data.max", errors);
  if (minOk && maxOk && (data.min as number) >= (data.max as number)) {
    errors.push({ path: "data.max", code: "range", message: "gauge min must be less than max" });
  }
  if (!Array.isArray(data.values) || data.values.length === 0) {
    errors.push({ path: "data.values", code: "type", message: "values must be a non-empty array" });
    return;
  }
  if (data.values.length > CHART_LIMITS.maxGaugeValues) {
    errors.push({ path: "data.values", code: "too_large", message: `gauge has ${data.values.length} values; the limit is ${CHART_LIMITS.maxGaugeValues}` });
  }
  counter.count += data.values.length;
  const seen = new Set<string>();
  data.values.forEach((entry, i) => {
    const vPath = `data.values[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ path: vPath, code: "type", message: "gauge value must be a plain object" });
      return;
    }
    checkKeys(entry, ["name", "value"], vPath, errors);
    if (checkName(entry.name, `${vPath}.name`, errors)) {
      if (seen.has(entry.name)) {
        errors.push({ path: `${vPath}.name`, code: "duplicate", message: `duplicate gauge value "${entry.name}"` });
      }
      seen.add(entry.name);
    }
    if (checkNumber(entry.value, `${vPath}.value`, errors)) {
      if (minOk && maxOk && ((entry.value as number) < (data.min as number) || (entry.value as number) > (data.max as number))) {
        errors.push({ path: `${vPath}.value`, code: "range", message: "gauge value must be within min..max" });
      }
    }
  });
}

const THEMERIVER_DATE = /^\d{4}-\d{2}-\d{2}$/;

function validateThemeRiverData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["values"], "data", errors);
  if (!Array.isArray(data.values) || data.values.length === 0) {
    errors.push({ path: "data.values", code: "type", message: "values must be a non-empty array" });
    return;
  }
  counter.count += data.values.length;
  const seen = new Set<string>();
  const themes = new Set<string>();
  const dates = new Set<string>();
  data.values.forEach((entry, i) => {
    const vPath = `data.values[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ path: vPath, code: "type", message: "themeRiver value must be a plain object" });
      return;
    }
    checkKeys(entry, ["date", "name", "value"], vPath, errors);
    if (typeof entry.date !== "string" || !THEMERIVER_DATE.test(entry.date)) {
      errors.push({ path: `${vPath}.date`, code: "invalid", message: "date must be a YYYY-MM-DD string" });
    } else {
      const parsed = new Date(`${entry.date}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== entry.date) {
        errors.push({ path: `${vPath}.date`, code: "invalid", message: `date "${entry.date}" is not a real calendar date` });
      } else {
        dates.add(entry.date);
      }
    }
    if (checkName(entry.name, `${vPath}.name`, errors)) {
      themes.add(entry.name);
      const key = `${entry.date}${entry.name}`;
      if (seen.has(key)) {
        errors.push({ path: vPath, code: "duplicate", message: `duplicate themeRiver point "${entry.name}" at ${entry.date}` });
      }
      seen.add(key);
    }
    if (checkNumber(entry.value, `${vPath}.value`, errors)) {
      if ((entry.value as number) < 0) {
        errors.push({ path: `${vPath}.value`, code: "range", message: "themeRiver values must be non-negative" });
      }
    }
  });
  if (themes.size > CHART_LIMITS.maxSeries) {
    errors.push({ path: "data.values", code: "too_large", message: `themeRiver has ${themes.size} themes; the limit is ${CHART_LIMITS.maxSeries}` });
  }
  counter.count += Math.max(0, dates.size * themes.size - data.values.length);
}

function checkKeys(obj: Record<string, unknown>, allowed: string[], path: string, errors: ChartValidationError[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      errors.push({ path: `${path}.${key}`, code: "unknown_field", message: `unknown field "${key}"` });
    }
  }
}

function checkName(value: unknown, path: string, errors: ChartValidationError[]): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > CHART_LIMITS.maxLabelLength) {
    errors.push({ path, code: "invalid", message: `name must be a non-empty string up to ${CHART_LIMITS.maxLabelLength} characters` });
    return false;
  }
  return true;
}

function checkNumber(value: unknown, path: string, errors: ChartValidationError[]): value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    errors.push({ path, code: "finite", message: "must be a finite number" });
    return false;
  }
  return true;
}

function checkPoint(value: unknown, path: string, errors: ChartValidationError[]): void {
  if (value === null) return;
  checkNumber(value, path, errors);
}

function checkCategoryList(value: unknown, path: string, errors: ChartValidationError[]): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push({ path, code: "type", message: "categories must be a non-empty array of strings" });
    return [];
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    if (checkName(value[i], `${path}[${i}]`, errors)) {
      if (seen.has(value[i])) {
        errors.push({ path: `${path}[${i}]`, code: "duplicate", message: `duplicate category "${value[i]}"` });
      }
      seen.add(value[i]);
    }
  }
  return value as string[];
}

function checkSeriesList(value: unknown, path: string, errors: ChartValidationError[]): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push({ path, code: "type", message: "series must be a non-empty array" });
    return [];
  }
  if (value.length > CHART_LIMITS.maxSeries) {
    errors.push({ path, code: "too_large", message: `series count ${value.length} exceeds ${CHART_LIMITS.maxSeries}` });
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const series = value[i];
    const sPath = `${path}[${i}]`;
    if (!isPlainObject(series)) {
      errors.push({ path: sPath, code: "type", message: "series entry must be a plain object" });
      continue;
    }
    if (checkName(series.name, `${sPath}.name`, errors)) {
      if (seen.has(series.name)) {
        errors.push({ path: `${sPath}.name`, code: "duplicate", message: `duplicate series name "${series.name}"` });
      }
      seen.add(series.name);
    }
  }
  if (!value.every(isPlainObject)) return [];
  return value as Record<string, unknown>[];
}

function validateCategoryData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }, pie: boolean): void {
  checkKeys(data, ["categories", "series"], "data", errors);
  const categories = checkCategoryList(data.categories, "data.categories", errors);
  const series = checkSeriesList(data.series, "data.series", errors);
  if (pie && series.length !== 1 && series.length !== 0) {
    errors.push({ path: "data.series", code: "invalid", message: "pie/donut charts require exactly one series" });
  }
  series.forEach((s, i) => {
    const sPath = `data.series[${i}]`;
    checkKeys(s, ["name", "values"], sPath, errors);
    if (!Array.isArray(s.values)) {
      errors.push({ path: `${sPath}.values`, code: "type", message: "values must be an array" });
      return;
    }
    if (categories.length > 0 && s.values.length !== categories.length) {
      errors.push({ path: `${sPath}.values`, code: "length", message: `series has ${s.values.length} values but there are ${categories.length} categories` });
    }
    counter.count += s.values.length;
    for (let j = 0; j < s.values.length; j++) {
      const v = s.values[j];
      checkPoint(v, `${sPath}.values[${j}]`, errors);
      if (pie && typeof v === "number" && v < 0) {
        errors.push({ path: `${sPath}.values[${j}]`, code: "range", message: "pie/donut values must be non-negative" });
      }
    }
  });
}

function validateScatterData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["series"], "data", errors);
  const series = checkSeriesList(data.series, "data.series", errors);
  series.forEach((s, i) => {
    const sPath = `data.series[${i}]`;
    checkKeys(s, ["name", "points"], sPath, errors);
    if (!Array.isArray(s.points)) {
      errors.push({ path: `${sPath}.points`, code: "type", message: "points must be an array of [x, y] pairs" });
      return;
    }
    counter.count += s.points.length;
    for (let j = 0; j < s.points.length; j++) {
      const p = s.points[j];
      const pPath = `${sPath}.points[${j}]`;
      if (!Array.isArray(p) || p.length !== 2) {
        errors.push({ path: pPath, code: "invalid", message: "point must be a [x, y] pair" });
        continue;
      }
      checkNumber(p[0], `${pPath}[0]`, errors);
      checkNumber(p[1], `${pPath}[1]`, errors);
    }
  });
}

function validateRadarData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["indicators", "series"], "data", errors);
  const indicators = Array.isArray(data.indicators) ? data.indicators : [];
  if (!Array.isArray(data.indicators) || indicators.length === 0) {
    errors.push({ path: "data.indicators", code: "type", message: "indicators must be a non-empty array" });
  }
  const seenIndicators = new Set<string>();
  const maxes: number[] = [];
  indicators.forEach((ind, i) => {
    const iPath = `data.indicators[${i}]`;
    if (!isPlainObject(ind)) {
      errors.push({ path: iPath, code: "type", message: "indicator must be a plain object" });
      return;
    }
    checkKeys(ind, ["name", "max"], iPath, errors);
    if (checkName(ind.name, `${iPath}.name`, errors)) {
      if (seenIndicators.has(ind.name)) {
        errors.push({ path: `${iPath}.name`, code: "duplicate", message: `duplicate indicator "${ind.name}"` });
      }
      seenIndicators.add(ind.name);
    }
    if (checkNumber(ind.max, `${iPath}.max`, errors)) {
      if (ind.max <= 0) {
        errors.push({ path: `${iPath}.max`, code: "range", message: "indicator max must be greater than 0" });
      } else {
        maxes[i] = ind.max;
      }
    }
  });
  const series = checkSeriesList(data.series, "data.series", errors);
  series.forEach((s, i) => {
    const sPath = `data.series[${i}]`;
    checkKeys(s, ["name", "values"], sPath, errors);
    if (!Array.isArray(s.values)) {
      errors.push({ path: `${sPath}.values`, code: "type", message: "values must be an array" });
      return;
    }
    if (indicators.length > 0 && s.values.length !== indicators.length) {
      errors.push({ path: `${sPath}.values`, code: "length", message: `series has ${s.values.length} values but there are ${indicators.length} indicators` });
    }
    counter.count += s.values.length;
    for (let j = 0; j < s.values.length; j++) {
      const vPath = `${sPath}.values[${j}]`;
      if (checkNumber(s.values[j], vPath, errors) && maxes[j] !== undefined) {
        if (s.values[j] < 0 || s.values[j] > maxes[j]) {
          errors.push({ path: vPath, code: "range", message: `value must be within 0..${maxes[j]}` });
        }
      }
    }
  });
}

function validateHeatmapData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["xCategories", "yCategories", "values"], "data", errors);
  const x = checkCategoryList(data.xCategories, "data.xCategories", errors);
  const y = checkCategoryList(data.yCategories, "data.yCategories", errors);
  if (!Array.isArray(data.values)) {
    errors.push({ path: "data.values", code: "type", message: "values must be an array of [xIndex, yIndex, value] triples" });
    return;
  }
  counter.count += data.values.length;
  for (let i = 0; i < data.values.length; i++) {
    const v = data.values[i];
    const vPath = `data.values[${i}]`;
    if (!Array.isArray(v) || v.length !== 3) {
      errors.push({ path: vPath, code: "invalid", message: "heatmap value must be a [xIndex, yIndex, value] triple" });
      continue;
    }
    checkIndex(v[0], `${vPath}[0]`, x.length, errors);
    checkIndex(v[1], `${vPath}[1]`, y.length, errors);
    checkNumber(v[2], `${vPath}[2]`, errors);
  }
}

function checkIndex(value: unknown, path: string, bound: number, errors: ChartValidationError[]): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || (bound > 0 && value >= bound)) {
    errors.push({ path, code: "range", message: `index must be an integer within 0..${bound - 1}` });
  }
}

function validateTreemapData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["nodes"], "data", errors);
  if (!Array.isArray(data.nodes) || data.nodes.length === 0) {
    errors.push({ path: "data.nodes", code: "type", message: "nodes must be a non-empty array" });
    return;
  }
  validateTreeNodes(data.nodes, "data.nodes", errors, counter, 1);
}

function validateTreeNodes(nodes: unknown[], path: string, errors: ChartValidationError[], counter: { count: number }, depth: number): void {
  if (depth > CHART_LIMITS.maxTreeDepth) {
    errors.push({ path, code: "depth", message: `treemap exceeds the ${CHART_LIMITS.maxTreeDepth}-level depth limit` });
    return;
  }
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const nPath = `${path}[${i}]`;
    if (!isPlainObject(node)) {
      errors.push({ path: nPath, code: "type", message: "treemap node must be a plain object" });
      continue;
    }
    checkKeys(node, ["name", "value", "children"], nPath, errors);
    checkName(node.name, `${nPath}.name`, errors);
    counter.count += 1;
    if (node.value !== undefined) {
      if (checkNumber(node.value, `${nPath}.value`, errors) && node.value < 0) {
        errors.push({ path: `${nPath}.value`, code: "range", message: "treemap values must be non-negative" });
      }
    } else if (node.children === undefined) {
      errors.push({ path: `${nPath}.value`, code: "required", message: "treemap leaf nodes require a value" });
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children) || node.children.length === 0) {
        errors.push({ path: `${nPath}.children`, code: "type", message: "children must be a non-empty array" });
      } else {
        validateTreeNodes(node.children, `${nPath}.children`, errors, counter, depth + 1);
      }
    }
  }
}

function validateMapData(data: Record<string, unknown>, errors: ChartValidationError[], counter: { count: number }): void {
  checkKeys(data, ["regions", "geometry", "nameProperty"], "data", errors);
  const regionNames = new Set<string>();
  let regionsOk = true;
  if (!Array.isArray(data.regions) || data.regions.length === 0) {
    errors.push({ path: "data.regions", code: "type", message: "regions must be a non-empty array" });
    regionsOk = false;
  } else {
    counter.count += data.regions.length;
    data.regions.forEach((region, i) => {
      const rPath = `data.regions[${i}]`;
      if (!isPlainObject(region)) {
        errors.push({ path: rPath, code: "type", message: "region must be a plain object" });
        regionsOk = false;
        return;
      }
      checkKeys(region, ["name", "value"], rPath, errors);
      if (checkName(region.name, `${rPath}.name`, errors)) {
        if (regionNames.has(region.name)) {
          errors.push({ path: `${rPath}.name`, code: "duplicate", message: `duplicate region "${region.name}"` });
        }
        regionNames.add(region.name);
      } else {
        regionsOk = false;
      }
      checkPoint(region.value, `${rPath}.value`, errors);
    });
  }
  const nameProperty =
    data.nameProperty === undefined
      ? "name"
      : typeof data.nameProperty === "string" && data.nameProperty.length > 0 && data.nameProperty.length <= CHART_LIMITS.maxLabelLength
        ? data.nameProperty
        : null;
  if (nameProperty === null) {
    errors.push({ path: "data.nameProperty", code: "invalid", message: "nameProperty must be a non-empty feature property name" });
  }
  const featureNames = validateGeometry(data.geometry, "data.geometry", errors, nameProperty ?? undefined);
  if (regionsOk && featureNames !== null && featureNames.size > 0) {
    for (const name of regionNames) {
      if (!featureNames.has(name)) {
        errors.push({ path: "data.regions", code: "invalid", message: `region "${name}" has no matching feature in the geometry` });
      }
    }
  }
}

function validateGeometry(
  geometry: unknown,
  path: string,
  errors: ChartValidationError[],
  nameProperty: string | undefined,
): Set<string> | null {
  const featureNames = new Set<string>();
  let namesValid = true;
  if (!isPlainObject(geometry)) {
    errors.push({ path, code: "type", message: "geometry must be a GeoJSON FeatureCollection object" });
    return null;
  }
  checkSerializedSize(geometry, path, errors, CHART_LIMITS.maxGeometryBytes);
  if (geometry.type !== "FeatureCollection") {
    errors.push({ path: `${path}.type`, code: "invalid", message: 'geometry.type must be "FeatureCollection"' });
    return null;
  }
  if (!Array.isArray(geometry.features)) {
    errors.push({ path: `${path}.features`, code: "type", message: "geometry.features must be an array" });
    return null;
  }
  const counter = { count: 0 };
  for (let i = 0; i < geometry.features.length; i++) {
    const feature = geometry.features[i];
    const fPath = `${path}.features[${i}]`;
    if (!isPlainObject(feature) || feature.type !== "Feature") {
      errors.push({ path: fPath, code: "invalid", message: 'each feature must be a GeoJSON "Feature"' });
      namesValid = false;
      continue;
    }
    if (nameProperty !== undefined) {
      const props = feature.properties;
      const name = isPlainObject(props) ? props[nameProperty] : undefined;
      const nPath = `${fPath}.properties.${nameProperty}`;
      if (checkName(name, nPath, errors)) {
        if (featureNames.has(name)) {
          errors.push({ path: nPath, code: "duplicate", message: `duplicate feature name "${name}"` });
          namesValid = false;
        }
        featureNames.add(name);
      } else {
        namesValid = false;
      }
    }
    const geom = feature.geometry;
    if (!isPlainObject(geom) || (geom.type !== "Polygon" && geom.type !== "MultiPolygon")) {
      errors.push({ path: `${fPath}.geometry`, code: "invalid", message: 'feature geometry must be "Polygon" or "MultiPolygon"' });
      continue;
    }
    if (geom.type === "Polygon") {
      checkPositions(geom.coordinates, `${fPath}.geometry.coordinates`, errors, counter);
    } else if (Array.isArray(geom.coordinates) && geom.coordinates.length > 0) {
      geom.coordinates.forEach((poly, j) => checkPositions(poly, `${fPath}.geometry.coordinates[${j}]`, errors, counter));
    } else {
      errors.push({ path: `${fPath}.geometry.coordinates`, code: "type", message: "coordinates must be a non-empty array" });
    }
  }
  if (counter.count > CHART_LIMITS.maxGeometryCoordinates) {
    errors.push({ path, code: "too_large", message: `geometry has ${counter.count} coordinate pairs; the limit is ${CHART_LIMITS.maxGeometryCoordinates}` });
  }
  return namesValid ? featureNames : null;
}

function checkPositions(rings: unknown, path: string, errors: ChartValidationError[], counter: { count: number }): void {
  if (!Array.isArray(rings) || rings.length === 0) {
    errors.push({ path, code: "type", message: "coordinates must be a non-empty array of rings" });
    return;
  }
  for (let i = 0; i < rings.length; i++) {
    const ring = rings[i];
    const rPath = `${path}[${i}]`;
    if (!Array.isArray(ring)) {
      errors.push({ path: rPath, code: "type", message: "ring must be an array of positions" });
      continue;
    }
    if (ring.length < 4) {
      errors.push({ path: rPath, code: "invalid", message: "ring must contain at least four positions" });
    }
    for (let j = 0; j < ring.length; j++) {
      const pos = ring[j];
      const pPath = `${rPath}[${j}]`;
      counter.count += 1;
      if (!Array.isArray(pos) || pos.length < 2) {
        errors.push({ path: pPath, code: "invalid", message: "position must be an array of at least two numbers" });
        continue;
      }
      for (let k = 0; k < pos.length; k++) {
        checkNumber(pos[k], `${pPath}[${k}]`, errors);
      }
    }
    if (ring.length >= 4 && !samePosition(ring[0], ring[ring.length - 1])) {
      errors.push({ path: rPath, code: "invalid", message: "ring must be closed: the first and last positions must be identical" });
    }
  }
}

function samePosition(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}


function checkSerializedSize(value: unknown, path: string, errors: ChartValidationError[], limit = CHART_LIMITS.maxBytes): void {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    errors.push({ path, code: "invalid", message: "input must be serializable JSON data" });
    return;
  }
  if (json === undefined) {
    errors.push({ path, code: "invalid", message: "input must be serializable JSON data" });
    return;
  }
  if (new TextEncoder().encode(json).length > limit) {
    errors.push({ path, code: "too_large", message: `serialized size exceeds ${limit} bytes` });
  }
}

function scanValue(value: unknown, path: string, errors: ChartValidationError[], depth: number): void {
  if (depth > CHART_LIMITS.maxDeepScanDepth) {
    errors.push({ path, code: "too_large", message: "input is nested too deeply" });
    return;
  }
  if (value === null) return;
  const type = typeof value;
  if (type === "function" || type === "symbol" || type === "undefined" || type === "bigint") {
    errors.push({ path, code: "unsafe", message: `unsupported value type ${type}; charts accept JSON data only` });
    return;
  }
  if (type === "number" && !Number.isFinite(value)) {
    errors.push({ path, code: "finite", message: "numbers must be finite" });
    return;
  }
  if (type !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) scanValue(value[i], `${path}[${i}]`, errors, depth + 1);
    return;
  }
  if (!isPlainObject(value)) {
    errors.push({ path, code: "unsafe", message: "only plain objects and arrays are allowed" });
    return;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      errors.push({ path: path ? `${path}.${key}` : key, code: "unsafe", message: `"${key}" is not allowed in chart input` });
      continue;
    }
    scanValue(value[key], path ? `${path}.${key}` : key, errors, depth + 1);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(errors: ChartValidationError[]): ChartValidation {
  return { ok: false, errors };
}
