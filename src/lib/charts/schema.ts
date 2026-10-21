import { isChartType } from "./catalog";
import { validateChartDataSource, validateChartRelativePath } from "./source";
import type { ChartInput, ChartType, ChartValidation, ChartValidationError } from "./types";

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
  "type", "data", "dataSource", "options", "advanced", "src",
]);
const SPEC_ONLY_KEYS = new Set([
  "id", "title", "description", "caption", "altText", "type", "data", "dataSource", "options", "advanced",
]);
const OPTION_KEYS = new Set([
  "height", "width", "currency", "locale", "decimals", "palette",
  "orientation", "stacked", "legend", "grid", "labels", "zoom", "xTitle", "yTitle",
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
  validateOptions(input.options, errors);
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
    validateData(input.type as string, input.data, errors);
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


function validateOptions(input: unknown, errors: ChartValidationError[]): void {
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
  for (const key of ["stacked", "grid", "labels", "zoom"] as const) {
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


function validateData(type: string, data: unknown, errors: ChartValidationError[]): void {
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
    case "scatter": validateScatterData(data, errors, counter); break;
    case "radar": validateRadarData(data, errors, counter); break;
    case "heatmap": validateHeatmapData(data, errors, counter); break;
    case "treemap": validateTreemapData(data, errors, counter); break;
    case "map": validateMapData(data, errors, counter); break;
  }
  if (counter.count > CHART_LIMITS.maxPoints) {
    errors.push({ path: "data", code: "too_large", message: `chart plots ${counter.count} values; the limit is ${CHART_LIMITS.maxPoints}` });
  }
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
