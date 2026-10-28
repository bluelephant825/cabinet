import { validateChartQuery, type ChartQuery } from "./query";
import type { ChartType, ChartValidationError } from "./types";

export type ChartSourceKind = "csv" | "json" | "markdown-table" | "json-data";

export interface ChartGeometrySource {
  path: string;
  nameProperty?: string;
}

export type ChartDataSource =
  | {
      kind: "csv" | "json" | "markdown-table";
      path: string;
      pointer?: string;
      heading?: string;
      tableIndex?: number;
      bindings: Record<string, string | string[]>;
      query?: ChartQuery;
      geometry?: ChartGeometrySource;
    }
  | {
      kind: "json-data";
      path: string;
      pointer?: string;
    };

const PATH_LIMIT = 1000;
const BINDING_LIMIT = 64;
const BINDING_VALUE_LIMIT = 200;

export function validateChartRelativePath(value: unknown, path: string, errors: ChartValidationError[]): value is string {
  if (typeof value !== "string" || value.length === 0) {
    errors.push({ path, code: "type", message: "path must be a non-empty string" });
    return false;
  }
  if (value.length > PATH_LIMIT) {
    errors.push({ path, code: "too_long", message: `path exceeds ${PATH_LIMIT} characters` });
    return false;
  }
  if (value.includes("\0")) {
    errors.push({ path, code: "invalid", message: "path must not contain NUL" });
    return false;
  }
  if (value.includes("\\")) {
    errors.push({ path, code: "invalid", message: "path must use forward slashes" });
    return false;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    errors.push({ path, code: "invalid", message: "path must not contain a URL scheme" });
    return false;
  }
  if (value.startsWith("/") || value.startsWith("~")) {
    errors.push({ path, code: "invalid", message: "path must be relative, not absolute" });
    return false;
  }
  if (value.split("/").some((seg) => seg.length === 0)) {
    errors.push({ path, code: "invalid", message: "path contains an empty segment" });
    return false;
  }
  return true;
}

export function validateChartDataSource(input: unknown, path: string, errors: ChartValidationError[], chartType?: ChartType): void {
  if (!isPlainObject(input)) {
    errors.push({ path, code: "type", message: "dataSource must be a plain object" });
    return;
  }
  const allowed = new Set(["kind", "path", "pointer", "heading", "tableIndex", "bindings", "query", "geometry"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      errors.push({ path: `${path}.${key}`, code: "unknown_field", message: `unknown dataSource field "${key}"` });
    }
  }
  const kind = input.kind;
  if (kind !== "csv" && kind !== "json" && kind !== "markdown-table" && kind !== "json-data") {
    errors.push({ path: `${path}.kind`, code: "invalid", message: 'kind must be "csv", "json", "markdown-table" or "json-data"' });
  }
  validateChartRelativePath(input.path, `${path}.path`, errors);

  if (kind === "json-data") {
    for (const key of ["heading", "tableIndex", "bindings", "query", "geometry"] as const) {
      if (input[key] !== undefined) {
        errors.push({ path: `${path}.${key}`, code: "invalid", message: `${key} is not allowed on a json-data source` });
      }
    }
    if (input.pointer !== undefined && (typeof input.pointer !== "string" || (input.pointer.length > 0 && !input.pointer.startsWith("/")))) {
      errors.push({ path: `${path}.pointer`, code: "invalid", message: "pointer must be a JSON Pointer starting with \"/\"" });
    }
    return;
  }

  if (input.pointer !== undefined) {
    if (typeof input.pointer !== "string" || (input.pointer.length > 0 && !input.pointer.startsWith("/"))) {
      errors.push({ path: `${path}.pointer`, code: "invalid", message: "pointer must be a JSON Pointer starting with \"/\"" });
    }
  }
  if (input.heading !== undefined && typeof input.heading !== "string") {
    errors.push({ path: `${path}.heading`, code: "type", message: "heading must be a string" });
  }
  if (input.tableIndex !== undefined) {
    if (typeof input.tableIndex !== "number" || !Number.isInteger(input.tableIndex) || input.tableIndex < 0) {
      errors.push({ path: `${path}.tableIndex`, code: "invalid", message: "tableIndex must be a non-negative integer" });
    }
  }
  if (!isPlainObject(input.bindings) || Object.keys(input.bindings).length === 0) {
    errors.push({ path: `${path}.bindings`, code: "type", message: "bindings must be a non-empty object" });
  } else {
    const keys = Object.keys(input.bindings);
    if (keys.length > BINDING_LIMIT) {
      errors.push({ path: `${path}.bindings`, code: "too_large", message: `bindings exceed ${BINDING_LIMIT} entries` });
    }
    for (const key of keys) {
      const value = input.bindings[key];
      const ok =
        (typeof value === "string" && value.length > 0) ||
        (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.length > 0));
      if (!ok || key.length === 0 || key.length > BINDING_VALUE_LIMIT) {
        errors.push({ path: `${path}.bindings.${key}`, code: "invalid", message: "binding values must be non-empty strings or string arrays" });
      }
    }
  }
  if (input.query !== undefined) {
    try {
      validateChartQuery(input.query);
    } catch (err) {
      errors.push({ path: `${path}.query`, code: "invalid", message: err instanceof Error ? err.message : "invalid query" });
    }
  }
  if (chartType === "map" || chartType === "map3D" || chartType === "geoScatter" || chartType === "geoLines") {
    if (input.geometry === undefined) {
      errors.push({ path: `${path}.geometry`, code: "required", message: "map data sources require local GeoJSON geometry" });
    }
  } else if (chartType !== undefined && input.geometry !== undefined) {
    errors.push({ path: `${path}.geometry`, code: "invalid", message: "geometry is only supported for map charts" });
  }
  if (input.geometry !== undefined) {
    const geometry = input.geometry;
    if (!isPlainObject(geometry)) {
      errors.push({ path: `${path}.geometry`, code: "type", message: "geometry must be a plain object" });
    } else {
      for (const key of Object.keys(geometry)) {
        if (key !== "path" && key !== "nameProperty") {
          errors.push({ path: `${path}.geometry.${key}`, code: "unknown_field", message: `unknown geometry field "${key}"` });
        }
      }
      validateChartRelativePath(geometry.path, `${path}.geometry.path`, errors);
      if (geometry.nameProperty !== undefined
        && (typeof geometry.nameProperty !== "string" || geometry.nameProperty.length === 0 || geometry.nameProperty.length > 500)) {
        errors.push({ path: `${path}.geometry.nameProperty`, code: "invalid", message: "nameProperty must be a non-empty feature property name" });
      }
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
