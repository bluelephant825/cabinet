import { renderChartStatic, resolveChart } from "@/lib/charts/client";
import type { ChartInput, ChartSnapshot } from "@/lib/charts/types";

export interface PreparedDocxChartInsert {
  assetPath: string;
  createdPath?: string;
  snapshot: ChartSnapshot;
  bytes: Uint8Array;
  width: number;
  height: number;
}

export class DocxChartInsertError extends Error {
  assetPath?: string;
  createdPath?: string;
  constructor(message: string, fields?: { assetPath?: string; createdPath?: string }) {
    super(message);
    this.name = "DocxChartInsertError";
    this.assetPath = fields?.assetPath;
    this.createdPath = fields?.createdPath;
  }
}

export interface DocxChartSection {
  firstBlockIndex: number;
  lastBlockIndex: number;
  settings: {
    pageWidth: number;
    marginLeft: number;
    marginRight: number;
    columns: number;
    colSpace?: number;
    colWidths?: number[];
  };
}

const FALLBACK_WIDTH_PX = 624;
const MAX_CHART_WIDTH_PX = 4096;
const MAX_CHART_HEIGHT_PX = 1600;
const TWIPS_PER_CSS_PX = 15;
const DEFAULT_COL_SPACE_TWIPS = 720;

function sectionColumnPx(section: DocxChartSection): number | null {
  const { pageWidth, marginLeft, marginRight, columns, colSpace, colWidths } = section.settings;
  const content = pageWidth - marginLeft - marginRight;
  if (!Number.isFinite(content) || content <= 0) return null;
  let column = content;
  if (columns > 1) {
    if (Array.isArray(colWidths) && colWidths.length === columns) {
      const bounded = colWidths
        .filter((w) => Number.isFinite(w) && w > 0)
        .map((w) => Math.min(w, content));
      if (bounded.length > 0) {
        column = Math.min(...bounded);
      } else {
        column = (content - (columns - 1) * (colSpace ?? DEFAULT_COL_SPACE_TWIPS)) / columns;
      }
    } else {
      column = (content - (columns - 1) * (colSpace ?? DEFAULT_COL_SPACE_TWIPS)) / columns;
    }
  }
  const px = Math.floor(column / TWIPS_PER_CSS_PX);
  return Number.isFinite(px) && px > 0 ? Math.min(px, MAX_CHART_WIDTH_PX) : null;
}

export function docxChartAvailableWidth(
  sections: readonly DocxChartSection[] | undefined,
  docxIndex: number | null,
): number {
  if (!sections?.length) return FALLBACK_WIDTH_PX;
  let section: DocxChartSection | undefined;
  if (docxIndex != null) {
    section =
      sections.find((s) => docxIndex >= s.firstBlockIndex && docxIndex <= s.lastBlockIndex)
      ?? sections.filter((s) => s.firstBlockIndex <= docxIndex).at(-1)
      ?? sections[0];
  } else {
    section = sections[sections.length - 1];
  }
  return sectionColumnPx(section) ?? FALLBACK_WIDTH_PX;
}

function normalizeDocumentRelative(docDir: string, rel: string): string {
  const combined = rel.startsWith("/") ? rel.slice(1) : `${docDir ? `${docDir}/` : ""}${rel}`;
  const segments: string[] = [];
  for (const part of combined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length) segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join("/");
}

function chartAssetSlug(input: ChartInput): string {
  const title = "title" in input && typeof input.title === "string" && input.title.trim()
    ? input.title
    : "chart";
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "chart";
}

async function createChartAsset(
  input: ChartInput,
  docDir: string,
  signal: AbortSignal,
): Promise<string> {
  const slug = chartAssetSlug(input);
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = attempt === 0 ? "" : `-${attempt + 1}`;
    const target = `${docDir ? `${docDir}/` : ""}${slug}${suffix}.chart.json`;
    const res = await fetch("/api/documents/charts/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ virtualPath: target, spec: input }),
      signal,
    });
    if (res.ok) {
      const json = (await res.json()) as { virtualPath?: string };
      return typeof json.virtualPath === "string" && json.virtualPath ? json.virtualPath : target;
    }
    if (res.status === 409) continue;
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new DocxChartInsertError(body.error ?? `Chart asset create failed (${res.status})`);
  }
  throw new DocxChartInsertError("Could not allocate a chart asset path");
}

const PREPARE_DEADLINE_MS = 120_000;

export interface PrepareDocxChartInsertOptions {
  deadlineMs?: number;
  onLateAsset?: (assetPath: string) => void;
}

export async function prepareDocxChartInsert(
  input: ChartInput,
  documentPath: string,
  availableWidth: number,
  signal: AbortSignal,
  reusePath?: string,
  opts?: PrepareDocxChartInsertOptions,
): Promise<PreparedDocxChartInsert> {
  const deadlineMs = opts?.deadlineMs ?? PREPARE_DEADLINE_MS;
  const controller = new AbortController();
  let createdPath = reusePath;
  let rejectGuard: (reason: unknown) => void = () => {};
  const guard = new Promise<never>((_resolve, reject) => {
    rejectGuard = reject;
  });
  const stop = (message: string) => {
    const error = new DocxChartInsertError(message, { assetPath: createdPath, createdPath });
    controller.abort(error);
    rejectGuard(error);
  };
  const onAbort = () => stop("Chart insert cancelled");
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const timer = setTimeout(() => stop("Chart preparation timed out"), deadlineMs);
  const inner = prepareDocxChartInsertInner(
    input, documentPath, availableWidth, controller.signal, reusePath, opts?.onLateAsset,
    (assetPath) => { createdPath = assetPath; },
  );
  inner.catch(() => {});
  try {
    return await Promise.race([inner, guard]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function prepareDocxChartInsertInner(
  input: ChartInput,
  documentPath: string,
  availableWidth: number,
  signal: AbortSignal,
  reusePath: string | undefined,
  onLateAsset?: (assetPath: string) => void,
  onCreatedAsset?: (assetPath: string) => void,
): Promise<PreparedDocxChartInsert> {
  const snapshot = await resolveChart({ input, documentPath }, signal);
  signal.throwIfAborted();
  const chart = snapshot.chart;
  const docDir = documentPath.split("/").slice(0, -1).join("/");

  let assetPath: string;
  let createdPath: string | undefined;
  if ("src" in input && typeof input.src === "string") {
    assetPath = normalizeDocumentRelative(docDir, input.src);
  } else if (reusePath) {
    assetPath = reusePath;
    createdPath = reusePath;
  } else {
    signal.throwIfAborted();
    createdPath = await createChartAsset(input, docDir, signal);
    onCreatedAsset?.(createdPath);
    assetPath = createdPath;
    try {
      signal.throwIfAborted();
    } catch {
      onLateAsset?.(createdPath);
      throw new DocxChartInsertError(
        "Chart asset was created after the insert was cancelled",
        { assetPath: createdPath, createdPath },
      );
    }
  }

  const usable = Number.isFinite(availableWidth) && availableWidth > 0
    ? Math.floor(availableWidth)
    : FALLBACK_WIDTH_PX;
  const specWidth = chart.options?.width;
  const width = Math.max(1, Math.min(
    MAX_CHART_WIDTH_PX,
    Number.isFinite(specWidth) && (specWidth as number) > 0
      ? Math.min(Math.floor(specWidth as number), usable)
      : usable,
  ));
  const specHeight = chart.options?.height;
  const rawHeight = Number.isFinite(specHeight) && (specHeight as number) > 0
    ? (specHeight as number)
    : width * 0.55;
  const height = Math.max(1, Math.min(MAX_CHART_HEIGHT_PX, Math.floor(rawHeight)));

  let bytes: Uint8Array;
  try {
    ({ bytes } = await renderChartStatic(
      { input: chart, documentPath, format: "png", width, height, theme: "light" },
      signal,
    ));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new DocxChartInsertError(message, { assetPath, createdPath });
  }
  return { assetPath, createdPath, snapshot, bytes, width, height };
}

export interface DocxChartAttempt {
  key: string;
  assetPath?: string;
  prepared?: PreparedDocxChartInsert;
}

export function docxChartAttemptKey(
  input: ChartInput,
  documentPath: string,
  availableWidth: number,
): string {
  return JSON.stringify([documentPath, input, Math.floor(availableWidth)]);
}

export function nextDocxChartAttempt(
  prev: DocxChartAttempt | null | undefined,
  input: ChartInput,
  documentPath: string,
  availableWidth: number,
): DocxChartAttempt {
  const key = docxChartAttemptKey(input, documentPath, availableWidth);
  return prev && prev.key === key ? prev : { key };
}

export async function runDocxChartInsert(args: {
  input: ChartInput;
  documentPath: string;
  availableWidth: number;
  signal: AbortSignal;
  attempt: DocxChartAttempt;
  deadlineMs?: number;
  onLateAsset?: (assetPath: string) => void;
  isCurrent: () => boolean;
  buildNodes: (prepared: PreparedDocxChartInsert) => Array<Record<string, unknown>>;
  apply: (prepared: PreparedDocxChartInsert, nodes: Array<Record<string, unknown>>) => void;
}): Promise<void> {
  const attempt = args.attempt;
  let prepared = attempt.prepared;
  if (!prepared) {
    try {
      prepared = await prepareDocxChartInsert(
        args.input,
        args.documentPath,
        args.availableWidth,
        args.signal,
        attempt.assetPath,
        { deadlineMs: args.deadlineMs, onLateAsset: args.onLateAsset },
      );
    } catch (err) {
      if (err instanceof DocxChartInsertError) {
        attempt.assetPath = err.assetPath ?? err.createdPath ?? attempt.assetPath;
      }
      throw err;
    }
    attempt.prepared = prepared;
    attempt.assetPath = prepared.assetPath;
  }
  if (args.signal.aborted || !args.isCurrent()) {
    throw new DocxChartInsertError(
      "Document changed or cancelled before the chart could be inserted",
      { assetPath: attempt.assetPath, createdPath: attempt.prepared?.createdPath },
    );
  }
  args.apply(prepared, args.buildNodes(prepared));
}
