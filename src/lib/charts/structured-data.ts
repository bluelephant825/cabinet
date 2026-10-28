import type { ResolvedChart } from "./types";

export type StructuredPath = (string | number)[];
export type StructuredCell = { path: StructuredPath; value: string | number | boolean | null };
export const structuredPointer = (path: StructuredPath) => "/" + path.map((part) => String(part).replace(/~/g, "~0").replace(/\//g, "~1")).join("/");

export function structuredValue(data: unknown, path: StructuredPath): unknown {
  let value = data;
  for (const part of path) {
    if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) return undefined;
    value = (value as Record<string | number, unknown>)[part];
  }
  return value;
}

export function structuredDataProjection(data: unknown) {
  const cells: StructuredCell[] = [], arrays: { path: StructuredPath; values: unknown[] }[] = [];
  const walk = (value: unknown, path: StructuredPath) => {
    if (Array.isArray(value)) {
      if (typeof path.at(-1) === "string") arrays.push({ path, values: value });
      value.forEach((entry, index) => walk(entry, [...path, index]));
    } else if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        if (key !== "geometry" && key !== "texture") walk(entry, [...path, key]);
      }
    } else if (value === null || ["number", "string", "boolean"].includes(typeof value)) {
      cells.push({ path, value: value as StructuredCell["value"] });
    }
  };
  walk(data, []);
  return { cells, arrays };
}

export function setStructuredCell(data: ResolvedChart["data"], path: StructuredPath, value: StructuredCell["value"]): ResolvedChart["data"] {
  const next = structuredClone(data);
  const parent = structuredValue(next, path.slice(0, -1));
  if (!parent || typeof parent !== "object") throw new Error("The selected chart field no longer exists");
  (parent as Record<string | number, unknown>)[path.at(-1)!] = value;
  return next;
}

export function editStructuredArray(spec: ResolvedChart, path: StructuredPath, action: "add" | "remove", seed?: unknown): ResolvedChart["data"] {
  const data = structuredClone(spec.data);
  const array = structuredValue(data, path);
  if (!Array.isArray(array)) throw new Error("The selected chart list no longer exists");
  const root = data as unknown as Record<string, unknown>;
  if (action === "remove") {
    const removed = array.pop();
    if (path.length === 1 && path[0] === "nodes" && removed && typeof removed === "object" && "id" in removed && Array.isArray(root.links)) {
      root.links = root.links.filter((link: { source: string; target: string }) => link.source !== removed.id && link.target !== removed.id);
    }
  } else {
    let value = structuredClone(seed ?? array[0] ?? 0);
    const unique = (key: string, prefix: string) => {
      const names = new Set(array.map((entry) => typeof entry === "object" && entry ? entry[key] : entry));
      let index = array.length + 1;
      while (names.has(`${prefix} ${index}`)) index++;
      return `${prefix} ${index}`;
    };
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if ("id" in value) value.id = unique("id", "node");
      if ("name" in value) value.name = unique("name", "Item");
      if ("date" in value && typeof value.date === "string") {
        const last = array.at(-1) as { date?: string } | undefined;
        value.date = new Date(Date.parse(`${last?.date ?? value.date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
      }
    } else if (typeof value === "string") value = unique("", "Item");
    else if (typeof value === "number") value = Number(array.at(-1) ?? value) + 1;
    array.push(value);
  }
  if (spec.type === "parallel" && path.length === 1 && path[0] === "dimensions") {
    const parallel = data as typeof spec.data;
    const dimension = parallel.dimensions.at(-1);
    for (const series of parallel.series) for (const row of series.rows) {
      if (action === "remove") row.pop();
      else row.push(dimension?.type === "category" ? dimension.categories[0] : 0);
    }
  }
  if (spec.type === "surface" && path.length === 1) {
    const surface = data as typeof spec.data;
    if (path[0] === "x") for (const row of surface.values) { if (action === "remove") row.pop(); else row.push(0); }
    if (path[0] === "y") { if (action === "remove") surface.values.pop(); else surface.values.push(surface.x.map(() => 0)); }
    if (path[0] === "values") { if (action === "remove") surface.y.pop(); else surface.y.push((surface.y.at(-1) ?? 0) + 1); }
  }
  return data;
}
