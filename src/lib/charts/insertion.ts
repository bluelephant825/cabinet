/**
 * Wire contracts and pure helpers for chart inspect/insert operations.
 * No rendering engines — the server side resolves/renders separately.
 */
import { DocumentError } from "@/lib/documents/errors";
import type { DocumentActor } from "@/lib/documents/types";
import type { PdfComposition, PdfNode } from "@/lib/documents/pdf-composition";
import { componentSpec } from "@/lib/documents/pdf-component-catalog";

import { extractDocumentCharts, continuationPrefix, indentBlock, parseMarkdownAst } from "./document";
import { serializeChartMdx } from "./mdx";
import { canonicalizeChartJson } from "./snapshot";
import type { ChartInput, ChartSpec } from "./types";

export type ChartPlacement =
  | { kind: "heading"; slug: string }
  | { kind: "chart"; index: number; action: "before" | "after" | "replace" }
  | { kind: "end" }
  | { kind: "docx-block"; id: string; side: "before" | "after" }
  | { kind: "composition"; region: "body" | "header" | "footer"; parentId?: string; index: number };

export interface ChartInsertRequest {
  virtualPath: string;
  input: ChartInput;
  baseRevision: string;
  placement: ChartPlacement;
  includeDataTable?: boolean;
  actor?: DocumentActor;
}

export interface ChartInsertResult {
  virtualPath: string;
  revision: string;
  size: number;
  snapshotId: string;
  createdPaths: string[];
  nodeId?: string;
}

export interface ChartInspectRequest {
  virtualPath: string;
  documentPath?: string;
}

export interface ChartInspection {
  virtualPath: string;
  revision: string;
  format: "chart" | "md" | "mdx" | "docx" | "composition";
  spec?: ChartSpec;
  headings?: Array<{ slug: string; text: string; ambiguous: boolean }>;
  charts?: Array<{ index: number; input: ChartInput }>;
  blocks?: Array<{ id: string; text: string; kind: string }>;
  nodes?: Array<{
    id: string;
    type: string;
    region: "body" | "header" | "footer";
    parentId?: string;
    index: number;
    childCount: number;
  }>;
}

const REVISION_RE = /^sha256:[a-f0-9]{64}$/;

type Obj = Record<string, unknown>;

const isPlainObject = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function fail(message: string): never {
  throw new DocumentError("invalid", message);
}

function requireKeys(obj: Obj, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`Unknown field '${key}' in ${label}`);
  }
}

function requireString(obj: Obj, key: string, label: string, allowEmpty = false): string {
  const v = obj[key];
  if (typeof v !== "string" || (!allowEmpty && !v)) fail(`${label}.${key} must be a non-empty string`);
  return v as string;
}

function requireInt(obj: Obj, key: string, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    fail(`${label}.${key} must be an integer between ${min} and ${max}`);
  }
  return v;
}

export function validateChartPlacement(value: unknown): ChartPlacement {
  if (!isPlainObject(value)) fail("placement must be an object");
  const kind = value.kind;
  if (typeof kind !== "string") fail("placement.kind is required");
  switch (kind) {
    case "heading":
      requireKeys(value, ["kind", "slug"], "placement");
      return { kind, slug: requireString(value, "slug", "placement") };
    case "chart": {
      requireKeys(value, ["kind", "index", "action"], "placement");
      const index = requireInt(value, "index", "placement", 0, 1000);
      const action = value.action;
      if (action !== "before" && action !== "after" && action !== "replace") {
        fail("placement.action must be 'before', 'after' or 'replace'");
      }
      return { kind, index, action };
    }
    case "end":
      requireKeys(value, ["kind"], "placement");
      return { kind };
    case "docx-block": {
      requireKeys(value, ["kind", "id", "side"], "placement");
      const id = requireString(value, "id", "placement");
      if (!/^p\d+$/.test(id)) fail("placement.id must be a block id like 'p12'");
      const side = value.side;
      if (side !== "before" && side !== "after") {
        fail("placement.side must be 'before' or 'after'");
      }
      return { kind, id, side };
    }
    case "composition": {
      requireKeys(value, ["kind", "region", "parentId", "index"], "placement");
      const region = value.region;
      if (region !== "body" && region !== "header" && region !== "footer") {
        fail("placement.region must be 'body', 'header' or 'footer'");
      }
      const parentId = value.parentId;
      if (parentId !== undefined && typeof parentId !== "string") {
        fail("placement.parentId must be a string");
      }
      const index = requireInt(value, "index", "placement", 0, 2000);
      return { kind, region, ...(parentId !== undefined ? { parentId } : {}), index };
    }
    default:
      fail(`Unknown placement kind '${kind}'`);
  }
}

export function validateChartInsertRequest(value: unknown): ChartInsertRequest {
  if (!isPlainObject(value)) fail("insert request must be an object");
  requireKeys(
    value,
    ["virtualPath", "input", "baseRevision", "placement", "includeDataTable", "actor"],
    "insert request",
  );
  const virtualPath = requireString(value, "virtualPath", "insert");
  const baseRevision = requireString(value, "baseRevision", "insert");
  if (!REVISION_RE.test(baseRevision)) {
    fail("insert.baseRevision must be a sha256 revision token");
  }
  if (!isPlainObject(value.input)) fail("insert.input must be a chart spec or {src} reference");
  if (value.includeDataTable !== undefined && typeof value.includeDataTable !== "boolean") {
    fail("insert.includeDataTable must be a boolean");
  }
  const actor = value.actor;
  if (actor !== undefined && !isPlainObject(actor)) fail("insert.actor must be an object");
  return {
    virtualPath,
    input: value.input as unknown as ChartInput,
    baseRevision,
    placement: validateChartPlacement(value.placement),
    includeDataTable: value.includeDataTable as boolean | undefined,
    actor: actor as DocumentActor | undefined,
  };
}

export function validateChartInspectRequest(value: unknown): ChartInspectRequest {
  if (!isPlainObject(value)) fail("inspect request must be an object");
  requireKeys(value, ["virtualPath", "documentPath"], "inspect request");
  const virtualPath = requireString(value, "virtualPath", "inspect");
  const documentPath = value.documentPath;
  if (documentPath !== undefined && (typeof documentPath !== "string" || !documentPath)) {
    fail("inspect.documentPath must be a non-empty string");
  }
  return { virtualPath, documentPath: documentPath as string | undefined };
}

// ── Markdown/MDX ──────────────────────────────────────────────────────────

interface MdNode {
  type: string;
  depth?: number;
  value?: string;
  children?: MdNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

function headingText(node: MdNode): string {
  let out = "";
  const walk = (n: MdNode) => {
    if (typeof n.value === "string") out += n.value;
    for (const child of n.children ?? []) walk(child);
  };
  walk(node);
  return out;
}

export function headingSlug(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

export function inspectHeadings(markdown: string): Array<{ slug: string; text: string; ambiguous: boolean }> {
  const root = parseMarkdownAst(markdown) as MdNode;
  const out: Array<{ slug: string; text: string; ambiguous: boolean }> = [];
  for (const node of root.children ?? []) {
    if (node.type !== "heading") continue;
    const text = headingText(node);
    out.push({ slug: headingSlug(text), text, ambiguous: false });
  }
  const counts = new Map<string, number>();
  for (const h of out) counts.set(h.slug, (counts.get(h.slug) ?? 0) + 1);
  return out.map((h) => ({ ...h, ambiguous: (counts.get(h.slug) ?? 0) > 1 }));
}

export type MarkdownPlacement = Extract<ChartPlacement, { kind: "heading" | "chart" | "end" }>;

export interface MarkdownInsertion {
  /** Byte-offset replacement range [start, end). */
  start: number;
  end: number;
  /** Text that replaces the range. */
  text: string;
}

function detectEol(markdown: string): string {
  return markdown.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Serialize a chart input as the block to embed: `<Chart/>` for .mdx, a
 * fenced ```echarts block for .md. The fence length always exceeds any
 * backtick run inside the serialized JSON so spec content can't break out.
 */
export function serializeChartBlock(input: ChartInput, format: "md" | "mdx", height?: number): string {
  if (format === "mdx") return serializeChartMdx(input, height);
  const json = canonicalizeChartJson(JSON.parse(JSON.stringify(input)));
  const longest = Math.max(2, ...[...json.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}echarts\n${json}\n${fence}`;
}

export function markdownChartInsertion(markdown: string, placement: MarkdownPlacement, block: string): MarkdownInsertion {
  const eol = detectEol(markdown);
  block = block.replace(/\r?\n/g, eol);
  if (placement.kind === "end") {
    let prefix = "";
    if (!markdown.endsWith(`${eol}${eol}`)) {
      prefix = markdown.endsWith(eol) || markdown.length === 0 ? eol : `${eol}${eol}`;
    }
    return { start: markdown.length, end: markdown.length, text: `${prefix}${block}${eol}` };
  }
  if (placement.kind === "heading") {
    const root = parseMarkdownAst(markdown) as MdNode;
    const matches: MdNode[] = [];
    for (const node of root.children ?? []) {
      if (node.type === "heading" && headingSlug(headingText(node)) === placement.slug) matches.push(node);
    }
    if (matches.length === 0) fail(`Heading '${placement.slug}' not found`);
    if (matches.length > 1) fail(`Heading '${placement.slug}' is ambiguous`);
    const end = matches[0]!.position?.end?.offset;
    if (typeof end !== "number") fail(`Heading '${placement.slug}' has no position`);
    return { start: end, end, text: `${eol}${eol}${block}${eol}` };
  }
  const charts = extractDocumentCharts(markdown);
  const target = charts[placement.index];
  if (!target) {
    fail(`Chart index ${placement.index} out of range (${charts.length} charts)`);
  }
  const prefix = continuationPrefix(markdown, target.start);
  const indented = indentBlock(block, prefix);
  if (placement.action === "replace") {
    return { start: target.start, end: target.end, text: indented };
  }
  if (placement.action === "before") {
    return { start: target.start, end: target.start, text: `${indented}${eol}${prefix}` };
  }
  return { start: target.end, end: target.end, text: `${eol}${prefix}${indented}` };
}

// ── PDF composition ───────────────────────────────────────────────────────

export interface CompositionNodeInfo {
  id: string;
  type: string;
  region: "body" | "header" | "footer";
  parentId?: string;
  index: number;
  childCount: number;
}

export function inspectCompositionNodes(composition: PdfComposition): CompositionNodeInfo[] {
  const out: CompositionNodeInfo[] = [];
  const walk = (nodes: PdfNode[] | undefined, region: CompositionNodeInfo["region"], parentId?: string) => {
    (nodes ?? []).forEach((node, index) => {
      out.push({
        id: node.id,
        type: node.type,
        region,
        ...(parentId !== undefined ? { parentId } : {}),
        index,
        childCount: node.children?.length ?? 0,
      });
      walk(node.children, region, node.id);
    });
  };
  walk(composition.body, "body");
  walk(composition.header, "header");
  walk(composition.footer, "footer");
  return out;
}

function findInRegion(nodes: PdfNode[] | undefined, id: string): { node: PdfNode; list: PdfNode[] } | null {
  for (const node of nodes ?? []) {
    if (node.id === id) return { node, list: nodes! };
    const hit = findInRegion(node.children, id);
    if (hit) return hit;
  }
  return null;
}

/**
 * Insert a chart node into a validated composition. `input` is stored
 * directly as node data — that is the composition schema's chart contract.
 * Callers must validateChart the input first and run validateComposition on
 * the result before committing.
 */
export function insertCompositionChart(
  composition: PdfComposition,
  placement: Extract<ChartPlacement, { kind: "composition" }>,
  input: ChartInput,
  nodeId: string,
  includeDataTable: boolean,
): { composition: PdfComposition; nodeId: string } {
  const next = JSON.parse(JSON.stringify(composition)) as PdfComposition;
  const regionNodes =
    placement.region === "header" ? (next.header ??= [])
    : placement.region === "footer" ? (next.footer ??= [])
    : next.body;
  let list: PdfNode[];
  let parentType: string = placement.region;
  if (placement.parentId !== undefined) {
    const hit = findInRegion(regionNodes, placement.parentId);
    if (!hit) fail(`Parent node '${placement.parentId}' not found in ${placement.region}`);
    const spec = componentSpec(hit.node.type);
    if (!spec?.allowsChildren) fail(`Node '${placement.parentId}' (${hit.node.type}) cannot contain children`);
    hit.node.children ??= [];
    list = hit.node.children;
    parentType = hit.node.type;
  } else {
    list = regionNodes;
  }
  if (placement.index > list.length) {
    fail(`placement.index ${placement.index} exceeds ${list.length} children`);
  }
  const spec = componentSpec("chart");
  if (!spec || !(spec.allowedParents as readonly string[]).includes(parentType)) {
    fail(`'chart' is not allowed inside '${parentType}'`);
  }
  const node: PdfNode = {
    id: nodeId,
    type: "chart",
    data: input as unknown as PdfNode["data"],
    props: { showDataTable: includeDataTable },
  };
  list.splice(placement.index, 0, node);
  return { composition: next, nodeId };
}
