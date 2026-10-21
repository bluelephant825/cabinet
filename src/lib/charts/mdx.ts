import JSON5 from "json5";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

import { CHART_LIMITS, validateChart } from "./schema";
import type { ChartInput } from "./types";

export interface ChartMdxMatch {
  start: number;
  end: number;
  source: string;
  input: ChartInput | null;
  height?: number;
  error?: string;
}

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

interface MdNode {
  type: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: MdNode[];
}

function codeRanges(markdown: string): Array<[number, number]> {
  const tree = parser.parse(markdown) as unknown as MdNode;
  const ranges: Array<[number, number]> = [];
  const walk = (node: MdNode) => {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === "number" && typeof end === "number") ranges.push([start, end]);
    }
    if (node.children) for (const child of node.children) walk(child);
  };
  walk(tree);
  return ranges;
}

function insideRanges(index: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

const CHART_OPEN = /<Chart(?=[\s/>])/g;
const ATTR_NAME = /^[A-Za-z_$][\w$-]*/;
const ALLOWED_ATTRS = new Set(["spec", "src", "height"]);

interface ScannedTag {
  end: number;
  attrText: string;
  selfClosing: boolean;
}

function skipWhitespace(md: string, i: number, end: number): number {
  while (i < end && /\s/.test(md[i])) i++;
  return i;
}

function scanString(md: string, i: number, end: number): number {
  const quote = md[i++];
  while (i < end) {
    const ch = md[i++];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function scanBraceExpression(md: string, i: number, end: number): number {
  let depth = 0;
  while (i < end) {
    const ch = md[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const next = scanString(md, i, end);
      if (next < 0) return -1;
      i = next;
      continue;
    }
    if (ch === "/" && i + 1 < end && md[i + 1] === "/") {
      while (i < end && md[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && i + 1 < end && md[i + 1] === "*") {
      const close = md.indexOf("*/", i + 2);
      if (close < 0) return -1;
      i = close + 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

function scanChartTag(md: string, start: number): ScannedTag | null {
  let i = start + "<Chart".length;
  const end = md.length;
  const attrStart = i;
  let attrEnd = -1;
  let selfClosing = false;

  while (i < end) {
    const ch = md[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const close = scanString(md, i, end);
      if (close < 0) return null;
      i = close;
      continue;
    }
    if (ch === "{") {
      const close = scanBraceExpression(md, i, end);
      if (close < 0) return null;
      i = close;
      continue;
    }
    if (ch === "/" && i + 1 < end && md[i + 1] === ">") {
      selfClosing = true;
      attrEnd = i;
      i += 2;
      break;
    }
    if (ch === ">") {
      attrEnd = i;
      i += 1;
      break;
    }
    i++;
  }
  if (attrEnd < 0) return null;
  const attrText = md.slice(attrStart, attrEnd);

  if (!selfClosing) {
    const closeIdx = md.indexOf("</Chart", i);
    const nextOpen = md.indexOf("<Chart", i);
    if (closeIdx >= 0 && (nextOpen < 0 || nextOpen > closeIdx)) {
      const gt = md.indexOf(">", closeIdx);
      if (gt >= 0) {
        return { end: gt + 1, attrText, selfClosing };
      }
    }
    return { end: i, attrText, selfClosing };
  }
  return { end: i, attrText, selfClosing };
}

function parseTagAttrs(attrText: string): { attrs: Record<string, unknown>; error?: string } {
  const attrs: Record<string, unknown> = {};
  let i = 0;
  const end = attrText.length;
  while (true) {
    i = skipWhitespace(attrText, i, end);
    if (i >= end) return { attrs };
    const nameMatch = ATTR_NAME.exec(attrText.slice(i));
    if (!nameMatch) {
      return { attrs, error: "malformed attribute" };
    }
    const name = nameMatch[0];
    i += name.length;
    if (!ALLOWED_ATTRS.has(name)) {
      return { attrs, error: `unsupported Chart attribute "${name}"` };
    }
    if (Object.prototype.hasOwnProperty.call(attrs, name)) {
      return { attrs, error: `duplicate Chart attribute "${name}"` };
    }
    i = skipWhitespace(attrText, i, end);
    if (attrText[i] !== "=") {
      return { attrs, error: `attribute "${name}" requires a value` };
    }
    i = skipWhitespace(attrText, i + 1, end);
    if (i >= end) {
      return { attrs, error: `attribute "${name}" requires a value` };
    }
    if (attrText[i] === "{") {
      const close = scanBraceExpression(attrText, i, end);
      if (close < 0) return { attrs, error: `unterminated expression in "${name}"` };
      attrs[name] = { expression: attrText.slice(i + 1, close - 1) };
      i = close;
    } else if (attrText[i] === '"' || attrText[i] === "'") {
      const close = scanString(attrText, i, end);
      if (close < 0) return { attrs, error: `unterminated string in "${name}"` };
      attrs[name] = { quoted: attrText.slice(i, close) };
      i = close;
    } else {
      return { attrs, error: `attribute "${name}" must be a quoted string or { expression }` };
    }
  }
}

function expressionValue(raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw === "object" && raw !== null && "quoted" in raw) {
    try {
      return { ok: true, value: JSON5.parse((raw as { quoted: string }).quoted) };
    } catch (err) {
      return { ok: false, error: `invalid quoted literal: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (typeof raw !== "object" || raw === null || !("expression" in raw)) {
    return { ok: true, value: raw };
  }
  const text = (raw as { expression: string }).expression.trim();
  if (text.length === 0 || text.startsWith("...") ) {
    return { ok: false, error: "spread and empty expressions are not allowed" };
  }
  try {
    return { ok: true, value: JSON5.parse(text) };
  } catch (err) {
    return { ok: false, error: `cannot parse expression: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function tagToMatch(md: string, start: number, tag: ScannedTag): ChartMdxMatch {
  const source = md.slice(start, tag.end);
  const fail = (error: string): ChartMdxMatch => ({
    start, end: tag.end, source, input: null, error,
  });
  const parsed = parseTagAttrs(tag.attrText);
  if (parsed.error) return fail(parsed.error);
  if (!tag.selfClosing) {
    return fail("Chart must be self-closing (<Chart ... />)");
  }
  const tagAttrs = parsed.attrs;

  const hasSpec = "spec" in tagAttrs;
  const hasSrc = "src" in tagAttrs;
  if (hasSpec === hasSrc) {
    return fail("Chart requires exactly one of spec or src");
  }

  let input: ChartInput;
  if (hasSpec) {
    const spec = expressionValue(tagAttrs.spec);
    if (!spec.ok) return fail(`spec: ${spec.error}`);
    input = spec.value as ChartInput;
  } else {
    const src = expressionValue(tagAttrs.src);
    if (!src.ok) return fail(`src: ${src.error}`);
    input = { version: 1, src: src.value } as ChartInput;
  }

  let height: number | undefined;
  if ("height" in tagAttrs) {
    const h = expressionValue(tagAttrs.height);
    if (!h.ok) return fail(`height: ${h.error}`);
    if (typeof h.value !== "number" || !Number.isFinite(h.value) || h.value <= 0 || h.value > CHART_LIMITS.maxHeight) {
      return fail(`height must be a finite number between 1 and ${CHART_LIMITS.maxHeight}`);
    }
    height = h.value;
  }

  const validation = validateChart(input);
  if (!validation.ok) {
    return fail(validation.errors.map((e) => `${e.path ? `${e.path}: ` : ""}${e.message}`).join("; "));
  }
  return { start, end: tag.end, source, input: validation.value, height };
}

export function findChartMdx(markdown: string): ChartMdxMatch[] {
  const ranges = codeRanges(markdown);
  const matches: ChartMdxMatch[] = [];
  CHART_OPEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHART_OPEN.exec(markdown)) !== null) {
    if (insideRanges(m.index, ranges)) continue;
    const tag = scanChartTag(markdown, m.index);
    if (!tag) continue;
    matches.push(tagToMatch(markdown, m.index, tag));
    CHART_OPEN.lastIndex = tag.end;
  }
  return matches;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function chartMdxToHtml(markdown: string): string {
  const matches = findChartMdx(markdown);
  if (matches.length === 0) return markdown;
  let out = "";
  let last = 0;
  for (const match of matches) {
    out += markdown.slice(last, match.start);
    out += `\n\n<div data-cabinet-chart="true" data-chart-source="${escapeAttr(match.source)}">chart</div>\n\n`;
    last = match.end;
  }
  out += markdown.slice(last);
  return out;
}

export function serializeChartMdx(input: ChartInput, height?: number): string {
  const validation = validateChart(input);
  if (!validation.ok) {
    throw new Error(`cannot serialize invalid chart: ${validation.errors.map((e) => e.message).join("; ")}`);
  }
  if (
    height !== undefined &&
    (!Number.isFinite(height) || height <= 0 || height > CHART_LIMITS.maxHeight)
  ) {
    throw new Error(`cannot serialize chart height ${height}: must be a finite number between 1 and ${CHART_LIMITS.maxHeight}`);
  }
  const value = validation.value;
  const heightAttr = height !== undefined ? ` height={${height}}` : "";
  if ("src" in value) {
    return `<Chart src={${JSON.stringify(value.src)}}${heightAttr} />`;
  }
  return `<Chart spec={${JSON.stringify(value)}}${heightAttr} />`;
}
