import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import * as parse5 from "parse5";

import { findChartMdx } from "./mdx";
import { parseChartSource } from "./parse";
import type { ChartInput, ChartSnapshot, PreparedChartImage } from "./types";

export interface DocumentChart {
  index: number;
  start: number;
  end: number;
  input: ChartInput;
  height?: number;
  format: "fence" | "mdx";
  source: string;
}

export interface PreparedChartDocument {
  version: 1;
  title: string;
  markdown: string;
  includeChartDataTables?: boolean;
  charts: Array<DocumentChart & { snapshot: ChartSnapshot; image?: PreparedChartImage }>;
  assets: Array<{
    source: string;
    relativePath: string;
    mime: string;
    inputPath: string;
    sourceVirtualPath: string;
  }>;
  documentFilename?: string;
  frontmatter?: string;
  bundleFiles?: Array<{
    relativePath: string;
    inputPath: string;
  }>;
}

export interface DocumentAssetRef {
  source: string;
  start: number;
  end: number;
}

export class ChartDocumentError extends Error {
  readonly detail?: string;
  constructor(message: string, detail?: string) {
    super(message);
    this.name = "ChartDocumentError";
    this.detail = detail;
  }
}

interface MdNode {
  type: string;
  lang?: string | null;
  value?: string;
  url?: string;
  identifier?: string;
  alt?: string | null;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: MdNode[];
}

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

export function parseMarkdownAst(markdown: string): unknown {
  return parser.parse(markdown);
}

function tree(markdown: string): MdNode {
  return parser.parse(markdown) as unknown as MdNode;
}

function walk(node: MdNode, visit: (n: MdNode) => void): void {
  visit(node);
  if (node.children) for (const child of node.children) walk(child, visit);
}

export function extractDocumentCharts(markdown: string): DocumentChart[] {
  const root = tree(markdown);
  const charts: DocumentChart[] = [];
  walk(root, (node) => {
    if (node.type !== "code" || (node.lang ?? "") !== "echarts") return;
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start !== "number" || typeof end !== "number") return;
    const source = node.value ?? "";
    const parsed = parseChartSource(source);
    if (!parsed.ok) {
      throw new ChartDocumentError(
        `echarts block at offset ${start} failed validation`,
        parsed.errors.map((e) => `${e.path || "/"}: ${e.message}`).join("; "),
      );
    }
    charts.push({
      index: 0,
      start,
      end,
      input: parsed.value,
      format: "fence",
      source,
    });
  });
  for (const match of findChartMdx(markdown)) {
    if (match.error || !match.input) {
      throw new ChartDocumentError(
        `Chart tag at offset ${match.start} failed validation`,
        match.error,
      );
    }
    charts.push({
      index: 0,
      start: match.start,
      end: match.end,
      input: match.input,
      height: match.height,
      format: "mdx",
      source: match.source,
    });
  }
  charts.sort((a, b) => a.start - b.start);
  charts.forEach((chart, index) => {
    chart.index = index;
  });
  return charts;
}

/**
 * Whitespace-continuation prefix of the line containing `offset` — list item
 * markers flatten to spaces, blockquote markers are kept — so replacement
 * lines keep the same containing list/blockquote structure.
 */
export function continuationPrefix(markdown: string, offset: number): string {
  const lineStart = markdown.lastIndexOf("\n", offset - 1) + 1;
  const lead = markdown.slice(lineStart, offset);
  let out = "";
  let i = 0;
  while (i < lead.length) {
    const ch = lead[i];
    if (ch === " " || ch === "\t" || ch === ">") {
      out += ch;
      i++;
      continue;
    }
    const marker = lead.slice(i).match(/^(?:[-+*]|\d{1,9}[.)])(?=\s|$)/);
    if (!marker) return "";
    out += " ".repeat(marker[0].length);
    i += marker[0].length;
  }
  return out;
}

export function indentBlock(text: string, prefix: string): string {
  if (!prefix) return text;
  return text
    .split("\n")
    .map((line, index) => (index === 0 || !line ? line : prefix + line))
    .join("\n");
}

function htmlImageLocations(fragment: string): Array<{ source: string; start: number; end: number }> {
  const out: Array<{ source: string; start: number; end: number }> = [];
  const visit = (node: parse5.DefaultTreeAdapterMap["node"]): void => {
    const element = node as parse5.DefaultTreeAdapterMap["element"];
    if (element.tagName === "img") {
      const src = element.attrs?.find((a) => a.name === "src")?.value;
      const loc = element.sourceCodeLocation?.attrs?.src;
      if (typeof src === "string" && src && loc) {
        const raw = fragment.slice(loc.startOffset, loc.endOffset);
        const eq = raw.indexOf("=");
        if (eq >= 0) {
          let start = loc.startOffset + eq + 1;
          let end = loc.endOffset;
          while (start < end && /\s/.test(fragment[start]!)) start++;
          if (start < end && (fragment[start] === '"' || fragment[start] === "'")
            && fragment[end - 1] === fragment[start]) {
            start++;
            end--;
          }
          out.push({ source: src, start, end });
        }
      }
    }
    const parent = node as { childNodes?: parse5.DefaultTreeAdapterMap["node"][] };
    if (parent.childNodes) for (const child of parent.childNodes) visit(child);
  };
  visit(
    parse5.parseFragment(fragment, { sourceCodeLocationInfo: true }) as unknown as parse5.DefaultTreeAdapterMap["node"],
  );
  return out;
}

function markdownUrlOffset(nodeText: string, url: string): number {
  const open = nodeText.indexOf("(");
  if (open < 0) return -1;
  let i = open + 1;
  while (i < nodeText.length && /\s/.test(nodeText[i])) i++;
  if (nodeText[i] === "<") i++;
  return nodeText.startsWith(url, i) ? i : nodeText.indexOf(url);
}

function definitionUrlOffset(nodeText: string, url: string): number {
  const colon = nodeText.indexOf(":");
  if (colon < 0) return -1;
  let i = colon + 1;
  while (i < nodeText.length && /\s/.test(nodeText[i])) i++;
  if (nodeText[i] === "<") i++;
  return nodeText.startsWith(url, i) ? i : nodeText.indexOf(url);
}

export function extractDocumentAssets(markdown: string): DocumentAssetRef[] {
  const root = tree(markdown);
  const referencedIds = new Set<string>();
  const assets: DocumentAssetRef[] = [];

  walk(root, (node) => {
    if (node.type === "imageReference" && node.identifier) {
      referencedIds.add(node.identifier.toLowerCase());
    }
  });

  const seenDefinitions = new Set<string>();
  walk(root, (node) => {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (typeof start !== "number" || typeof end !== "number") return;
    if (node.type === "image" && typeof node.url === "string" && node.url) {
      const offset = markdownUrlOffset(markdown.slice(start, end), node.url);
      if (offset >= 0) {
        assets.push({ source: node.url, start: start + offset, end: start + offset + node.url.length });
      }
      return;
    }
    if (
      node.type === "definition"
      && typeof node.url === "string"
      && node.url
      && node.identifier
      && referencedIds.has(node.identifier.toLowerCase())
      && !seenDefinitions.has(node.identifier.toLowerCase())
    ) {
      seenDefinitions.add(node.identifier.toLowerCase());
      if (!IMAGE_URL.test(node.url) && !isDataImageUrl(node.url)) return;
      const offset = definitionUrlOffset(markdown.slice(start, end), node.url);
      if (offset >= 0) {
        assets.push({ source: node.url, start: start + offset, end: start + offset + node.url.length });
      }
      return;
    }
    if (node.type === "html" && node.value && /<img\b/i.test(node.value)) {
      for (const loc of htmlImageLocations(node.value)) {
        assets.push({
          source: loc.source,
          start: start + loc.start,
          end: start + loc.end,
        });
      }
    }
  });

  return assets.sort((a, b) => a.start - b.start);
}

export interface DocumentImageOccurrence {
  source: string;
  start: number;
}

const IMAGE_URL = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?)(?:$|[?#])/i;

function isDataImageUrl(source: string): boolean {
  const s = source.trim().toLowerCase();
  return s.startsWith("data:image/");
}

export function extractDocumentImageOccurrences(markdown: string): DocumentImageOccurrence[] {
  const root = tree(markdown);
  const definitions = new Map<string, string>();
  walk(root, (node) => {
    if (node.type === "definition" && node.identifier && typeof node.url === "string") {
      const key = node.identifier.toLowerCase();
      if (!definitions.has(key)) definitions.set(key, node.url);
    }
  });

  const occurrences: DocumentImageOccurrence[] = [];
  walk(root, (node) => {
    const start = node.position?.start?.offset;
    if (typeof start !== "number") return;
    if (node.type === "image" && typeof node.url === "string" && node.url) {
      occurrences.push({ source: node.url, start });
      return;
    }
    if (
      node.type === "imageReference"
      && node.identifier
      && definitions.has(node.identifier.toLowerCase())
    ) {
      const source = definitions.get(node.identifier.toLowerCase())!;
      if (IMAGE_URL.test(source) || isDataImageUrl(source)) occurrences.push({ source, start });
      return;
    }
    if (node.type === "html" && node.value && /<img\b/i.test(node.value)) {
      for (const loc of htmlImageLocations(node.value)) {
        occurrences.push({ source: loc.source, start: start + loc.start });
      }
    }
  });
  return occurrences.sort((a, b) => a.start - b.start);
}
