import { XMLBuilder, XMLParser } from "fast-xml-parser";

const ALLOWED_ELEMENTS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline",
  "polygon", "text", "tspan", "title", "desc", "defs", "clippath",
  "lineargradient", "radialgradient", "stop", "use", "pattern", "mask",
]);

const ALLOWED_ATTRIBUTES = new Set([
  "xmlns", "xmlns:xlink", "version", "baseprofile", "viewbox",
  "preserveaspectratio", "id", "class",
  "width", "height", "x", "y", "x1", "x2", "y1", "y2", "cx", "cy", "r",
  "rx", "ry", "dx", "dy", "d", "points", "transform",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width",
  "stroke-opacity", "stroke-linecap", "stroke-linejoin",
  "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset",
  "opacity", "paint-order", "vector-effect", "display", "visibility",
  "text-anchor", "dominant-baseline", "font-family", "font-size",
  "font-weight", "font-style", "font-variant", "letter-spacing",
  "word-spacing", "text-decoration", "xml:space",
  "clip-path", "clip-rule", "mask", "filter", "marker-start", "marker-mid",
  "marker-end", "href", "xlink:href",
  "offset", "stop-color", "stop-opacity", "gradientunits",
  "gradienttransform", "spreadmethod", "fx", "fy", "fr",
  "patternunits", "patterncontentunits", "patterntransform",
  "style", "pointer-events", "cursor", "role", "aria-hidden", "aria-label",
]);

const URI_ATTRIBUTES = new Set([
  "fill", "stroke", "clip-path", "filter", "mask", "cursor",
  "marker-start", "marker-mid", "marker-end",
]);

const FRAGMENT_URL = /^url\(\s*['"]?#[\w.-]+['"]?\s*\)$/i;
const FRAGMENT_REF = /^#[\w.-]+$/;

const STYLE_PROPERTIES = new Set([
  "font", "font-size", "font-family", "font-weight", "font-style", "font-variant",
  "letter-spacing", "word-spacing", "fill", "fill-opacity", "stroke",
  "stroke-width", "stroke-opacity", "opacity", "cursor", "pointer-events",
  "text-anchor", "dominant-baseline", "alignment-baseline", "baseline-shift",
]);

const DANGEROUS_VALUE = /javascript:|vbscript:|data:|expression\s*\(|@import|behavior\s*:|-moz-binding/i;

export class ChartSvgError extends Error {}

interface ParsedNode {
  [tag: string]: ParsedNode[] | string | Record<string, string>;
}

export function sanitizeChartSvg(svg: string): string {
  if (typeof svg !== "string" || svg.length === 0) {
    throw new ChartSvgError("empty SVG output");
  }
  if (/<!doctype|<!entity|<\?/i.test(svg)) {
    throw new ChartSvgError("SVG must not contain a DOCTYPE, entities or processing instructions");
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    preserveOrder: true,
    processEntities: false,
    trimValues: false,
  });
  let doc: ParsedNode[];
  try {
    doc = parser.parse(svg) as ParsedNode[];
  } catch (err) {
    throw new ChartSvgError(`unparseable SVG: ${err instanceof Error ? err.message : String(err)}`);
  }

  const meaningful = doc.filter(
    (node) => !("#text" in node) || String(node["#text"]).trim().length > 0,
  );
  if (meaningful.length !== 1 || !("svg" in meaningful[0])) {
    throw new ChartSvgError("expected a single <svg> root element");
  }

  const root = sanitizeElement(meaningful[0], "svg");
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    preserveOrder: true,
    processEntities: false,
    suppressEmptyNode: false,
  });
  const out = builder.build([root]) as string;
  if (!out.includes("<svg")) {
    throw new ChartSvgError("sanitizer produced no SVG root");
  }
  return out;
}

function sanitizeElement(node: ParsedNode, expectedTag: string): ParsedNode {
  const children = node[expectedTag];
  if (!Array.isArray(children)) {
    throw new ChartSvgError(`element <${expectedTag}> has unexpected shape`);
  }
  const attrs = sanitizeAttributes(node[":@"], expectedTag);
  const outChildren: ParsedNode[] = [];
  for (const child of children) {
    const tags = Object.keys(child).filter((key) => key !== ":@");
    if (tags.length !== 1) {
      throw new ChartSvgError("malformed node in SVG tree");
    }
    const tag = tags[0];
    if (tag === "#text") {
      outChildren.push(child);
      continue;
    }
    const lower = tag.toLowerCase();
    if (lower === "style") {
      continue;
    }
    if (!ALLOWED_ELEMENTS.has(lower)) {
      throw new ChartSvgError(`disallowed element <${tag}>`);
    }
    outChildren.push(sanitizeElement(child, tag));
  }
  return { [expectedTag]: outChildren, ...attrs };
}

function sanitizeAttributes(input: unknown, tag: string): { ":@": Record<string, string> } {
  const out: Record<string, string> = {};
  if (input === undefined) return { ":@": out };
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ChartSvgError(`malformed attributes on <${tag}>`);
  }
  for (const [rawName, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const name = rawName.replace(/^@_/, "");
    const lower = name.toLowerCase();
    if (lower.startsWith("on")) {
      throw new ChartSvgError(`event handler attribute "${name}" on <${tag}>`);
    }
    if (!ALLOWED_ATTRIBUTES.has(lower) && !lower.startsWith("ecmeta_")) {
      throw new ChartSvgError(`disallowed attribute "${name}" on <${tag}>`);
    }
    const value = String(rawValue);
    if (DANGEROUS_VALUE.test(value)) {
      throw new ChartSvgError(`unsafe value on attribute "${name}" of <${tag}>`);
    }
    if (lower === "href" || lower === "xlink:href") {
      if (!FRAGMENT_REF.test(value)) {
        throw new ChartSvgError(`non-fragment reference "${value}" on <${tag}>`);
      }
    } else if (URI_ATTRIBUTES.has(lower) && /url\s*\(/i.test(value) && !FRAGMENT_URL.test(value)) {
      throw new ChartSvgError(`non-fragment url() in "${name}" on <${tag}>`);
    }
    out[`@_${name}`] = lower === "style" ? sanitizeStyle(value, tag) : value;
  }
  return { ":@": out };
}

function sanitizeStyle(style: string, tag: string): string {
  const kept: string[] = [];
  for (const declaration of style.split(";")) {
    const trimmed = declaration.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon < 0) {
      throw new ChartSvgError(`malformed style declaration on <${tag}>`);
    }
    const prop = trimmed.slice(0, colon).trim().toLowerCase();
    const value = trimmed.slice(colon + 1).trim();
    if (!STYLE_PROPERTIES.has(prop)) {
      throw new ChartSvgError(`disallowed style property "${prop}" on <${tag}>`);
    }
    if (DANGEROUS_VALUE.test(value) || /url\s*\(/i.test(value) || /[<>&]/.test(value)) {
      throw new ChartSvgError(`unsafe style value for "${prop}" on <${tag}>`);
    }
    kept.push(`${prop}:${value}`);
  }
  return kept.join(";");
}
