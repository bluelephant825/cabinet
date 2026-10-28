import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as parse5 from "parse5";

import { continuationPrefix, indentBlock } from "@/lib/charts/document";
import type { PreparedChartDocument } from "@/lib/charts/document";
import { chartPresentation } from "@/lib/charts/presentation";
import { chartTableRows } from "@/lib/charts/table";
import { markdownToHtml } from "@/lib/markdown/to-html";
import { DocumentError } from "@/lib/documents/errors";

import { renderChartSvg } from "./charts/svg";
import { docResourceDir } from "./resource-paths";
import { isGlType } from "@/lib/charts/gallery-types";
import { chartRuntimeSource } from "./charts/runtime-source";
import { chartRenderContext } from "./charts/context";
import { readPreparedChartImage } from "./charts/prepared-image";

const RUNTIME_CANDIDATES = [
  path.join(docResourceDir("charts"), "chart-runtime.js"),
  fileURLToPath(new URL("../../dist/chart-runtime.js", import.meta.url)),
];

const CONTENT_WIDTH = 720;
const DEFAULT_FIGURE_HEIGHT = 360;

const DROP_WITH_CHILDREN = new Set([
  "script", "style", "iframe", "object", "embed", "form", "button", "select",
  "textarea", "link", "meta", "video", "audio", "canvas", "svg", "math",
  "template", "portal", "noscript", "source", "track",
]);

const KEEP_TAGS = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "div", "span", "ul", "ol", "li",
  "blockquote", "pre", "code", "table", "thead", "tbody", "tfoot", "tr", "th",
  "td", "a", "img", "strong", "em", "b", "i", "u", "s", "del", "ins", "mark",
  "hr", "br", "figure", "figcaption", "dl", "dt", "dd", "sup", "sub", "small",
  "kbd", "abbr", "cite", "q", "caption", "colgroup", "col", "input",
]);

const GLOBAL_ATTRS = new Set(["class", "id", "title", "dir", "lang"]);
const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href", "rel", "target"]),
  img: new Set(["src", "alt", "width", "height"]),
  td: new Set(["colspan", "rowspan", "align"]),
  th: new Set(["colspan", "rowspan", "align", "scope"]),
  col: new Set(["span"]),
  ol: new Set(["start", "type", "reversed"]),
  input: new Set(["type", "checked", "disabled"]),
  mark: new Set(["data-annotation", "data-tags"]),
  code: new Set(["data-language"]),
  pre: new Set(["data-language"]),
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function allowedUrl(url: string, tag: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (tag === "img") {
    return lower.startsWith("data:image/") ? trimmed : null;
  }
  if (
    lower.startsWith("http://") || lower.startsWith("https://")
    || lower.startsWith("mailto:") || lower.startsWith("tel:")
    || lower.startsWith("#") || lower.startsWith("/")
    || lower.startsWith("./") || lower.startsWith("../")
    || !lower.includes(":")
  ) {
    return trimmed;
  }
  return null;
}

type Element = parse5.DefaultTreeAdapterMap["element"];
type Node = parse5.DefaultTreeAdapterMap["node"];
type Parent = { childNodes: Node[] };

function sanitizeAttrs(el: Element, allowedMarkers: Set<string>): void {
  const tag = el.tagName;
  if (el.attrs) {
    el.attrs = el.attrs.filter((attr) => {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "style") return false;
      if (name.startsWith("data-cabinet-chart-")) {
        return tag === "div" && name === "data-cabinet-chart-embed"
          && allowedMarkers.has(attr.value);
      }
      if (name === "data-chart-index") return false;
      if (name.startsWith("data-") && name !== "data-mdx-component") return true;
      if (GLOBAL_ATTRS.has(name)) return true;
      const allowed = TAG_ATTRS[tag];
      if (!allowed?.has(name)) return false;
      if (name === "href" || name === "src") {
        const ok = allowedUrl(attr.value, tag);
        if (ok === null) return false;
        attr.value = ok;
      }
      return true;
    });
  }
  if (tag === "a" && !el.attrs?.some((a) => a.name === "rel")) {
    el.attrs = [...(el.attrs ?? []), { name: "rel", value: "noopener noreferrer" }];
  }
}

function sanitizeNode(child: Node, warnings: string[], allowedMarkers: Set<string>): Node[] {
  const el = child as Element;
  if (!el.tagName) return [child];
  const name = el.tagName;
  if (DROP_WITH_CHILDREN.has(name)) return [];
  const mdx = el.attrs?.find((a) => a.name === "data-mdx-component");
  if (mdx) {
    warnings.push(`Interactive component '${mdx.value || name}' is not supported in HTML export and was removed`);
    return [];
  }
  const container = el as unknown as Parent;
  if (!KEEP_TAGS.has(name)) {
    const lifted: Node[] = [];
    for (const grand of container.childNodes ?? []) {
      for (const kept of sanitizeNode(grand, warnings, allowedMarkers)) {
        (kept as { parentNode?: unknown }).parentNode = (child as { parentNode?: unknown }).parentNode;
        lifted.push(kept);
      }
    }
    return lifted;
  }
  sanitizeAttrs(el, allowedMarkers);
  const keptChildren: Node[] = [];
  for (const grand of container.childNodes ?? []) {
    for (const kept of sanitizeNode(grand, warnings, allowedMarkers)) {
      (kept as { parentNode?: unknown }).parentNode = child;
      keptChildren.push(kept);
    }
  }
  container.childNodes = keptChildren;
  return [el];
}

function sanitizeTree(root: Node, warnings: string[], allowedMarkers: Set<string>): void {
  const container = root as Parent;
  const kept: Node[] = [];
  for (const child of container.childNodes ?? []) {
    for (const node of sanitizeNode(child, warnings, allowedMarkers)) {
      (node as { parentNode?: unknown }).parentNode = root;
      kept.push(node);
    }
  }
  container.childNodes = kept;
}

interface ChartFigure {
  index: number;
  width: number;
  height: number;
  imageDataUrl: string;
  caption: string;
  alt: string;
  description: string;
  table?: { header: string[]; body: string[][] };
}

function figureMarkup(fig: ChartFigure): string {
  const caption = fig.caption ? `<figcaption>${escapeHtml(fig.caption)}</figcaption>` : "";
  const description = fig.description
    ? `<div class="cabinet-chart-description" id="cabinet-chart-desc-${fig.index}">${escapeHtml(fig.description)}</div>`
    : "";
  const figure = `<figure class="cabinet-chart" data-chart-index="${fig.index}">` +
    `<img class="cabinet-chart-static" src="${fig.imageDataUrl}" width="${fig.width}" height="${fig.height}" alt="${escapeHtml(fig.alt)}"/>` +
    `${caption}${description}</figure>`;
  const table = fig.table
    ? `<table class="cabinet-chart-data"><thead><tr>${fig.table.header.map((h) => `<th scope="col">${escapeHtml(h)}</th>`).join("")}</tr></thead>` +
      `<tbody>${fig.table.body.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
    : "";
  return figure + table;
}

function dataUrlFor(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

async function loadRuntime(): Promise<string> {
  for (const candidate of RUNTIME_CANDIDATES) {
    if (await fs.stat(candidate).then((s) => s.isFile()).catch(() => false)) {
      return fs.readFile(candidate, "utf8");
    }
  }
  throw new DocumentError(
    "worker-failed",
    "Chart runtime bundle (dist/chart-runtime.js) is missing; run scripts/build-document-tool.mjs",
  );
}

function scriptHash(code: string): string {
  return `sha256-${crypto.createHash("sha256").update(code, "utf8").digest("base64")}`;
}

export interface HtmlExportResult {
  filename: string;
  contentType: string;
  warnings: string[];
}

export async function renderHtmlExport(
  prepared: PreparedChartDocument,
  outputPath: string,
  preparedDir = path.dirname(outputPath),
): Promise<HtmlExportResult> {
  const warnings: string[] = [];
  const hasCharts = prepared.charts.length > 0;
  const runtime = hasCharts ? await loadRuntime() : null;
  const hasGl = prepared.charts.some((entry) => isGlType(entry.snapshot.chart.type));
  const glRuntime = hasGl ? (await chartRuntimeSource("gl")).replace(/<\/script/gi, "<\\/script") : null;
  const chartFontCss = hasGl ? (await Promise.all(
    ["LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf"].map(async (name, index) =>
      `@font-face{font-family:"Liberation Sans";font-weight:${index ? "bold" : "normal"};src:url(data:font/ttf;base64,${(await fs.readFile(path.join(docResourceDir("pdf-fonts"), name))).toString("base64")}) format("truetype")}`),
  )).join("\n") : "";

  const figures: ChartFigure[] = [];
  const embedNonce = crypto.randomUUID();
  const markerValue = (index: number) => `${embedNonce}-${index}`;
  const allowedMarkers = new Set<string>();
  let markdown = prepared.markdown;
  const ordered = [...prepared.charts].sort((a, b) => b.start - a.start);
  for (const entry of ordered) {
    const chart = entry.snapshot.chart;
    const width = Math.min(chart.options?.width ?? CONTENT_WIDTH, CONTENT_WIDTH);
    const height = entry.height ?? chart.options?.height ?? DEFAULT_FIGURE_HEIGHT;
    const context = chartRenderContext(chart, { width, height, theme: "light" });
    const imageDataUrl = entry.image
      ? dataUrlFor("image/png", Buffer.from(await readPreparedChartImage(entry.image, preparedDir, entry.snapshot.id, context)))
      : dataUrlFor("image/svg+xml", Buffer.from(await renderChartSvg(chart, context), "utf8"));
    const presentation = chartPresentation(chart);
    figures.push({
      index: entry.index,
      width,
      height,
      imageDataUrl,
      caption: presentation.caption,
      alt: presentation.altText,
      description: presentation.description,
      ...(prepared.includeChartDataTables === true ? { table: chartTableRows(chart) } : {}),
    });
    const value = markerValue(entry.index);
    allowedMarkers.add(value);
    const embed = `<div data-cabinet-chart-embed="${value}"></div>`;
    const prefix = continuationPrefix(markdown, entry.start);
    markdown = markdown.slice(0, entry.start) + indentBlock(embed, prefix) + markdown.slice(entry.end);
  }

  const rawHtml = await markdownToHtml(markdown);

  const assetBySource = new Map(prepared.assets.map((a) => [a.source, a]));
  const fragment = parse5.parseFragment(rawHtml);

  const convertImgs = async (node: Node): Promise<void> => {
    const el = node as Element;
    if (el.tagName === "img") {
      const srcAttr = el.attrs?.find((a) => a.name === "src");
      if (srcAttr && !srcAttr.value.startsWith("data:")) {
        const asset = assetBySource.get(srcAttr.value)
          ?? assetBySource.get(decodeURIComponent(srcAttr.value));
        if (asset) {
          const bytes = await fs.readFile(asset.inputPath);
          srcAttr.value = dataUrlFor(asset.mime, bytes);
        } else {
          const host = (el as unknown as { parentNode?: Parent }).parentNode;
          if (host?.childNodes) host.childNodes = host.childNodes.filter((n) => n !== node);
          warnings.push(`Image '${srcAttr.value.slice(0, 80)}' could not be embedded and was removed`);
          return;
        }
      }
    }
    for (const child of [...((node as Parent).childNodes ?? [])]) await convertImgs(child);
  };
  await convertImgs(fragment as unknown as Node);
  sanitizeTree(fragment as unknown as Node, warnings, allowedMarkers);

  const figureByIndex = new Map(figures.map((f) => [f.index, f]));
  let replacedMarkers = 0;
  const bodyHtml = parse5.serialize(fragment).replace(
    /<div data-cabinet-chart-embed="([0-9a-f-]+)-(\d+)"><\/div>/g,
    (token, nonce: string, indexText: string) => {
      if (nonce !== embedNonce) return token;
      const fig = figureByIndex.get(Number(indexText));
      if (!fig) return token;
      replacedMarkers += 1;
      return figureMarkup(fig);
    },
  );
  if (replacedMarkers !== figures.length) {
    throw new DocumentError(
      "worker-failed",
      `Expected ${figures.length} chart figure marker(s) but replaced ${replacedMarkers}`,
    );
  }

  const payload = hasCharts ? JSON.stringify({
    version: 1,
    charts: prepared.charts.map((entry) => ({
      width: figureByIndex.get(entry.index)?.width ?? CONTENT_WIDTH,
      height: figureByIndex.get(entry.index)?.height ?? DEFAULT_FIGURE_HEIGHT,
      chart: entry.snapshot.chart,
    })),
  }).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") : "";

  const payloadTag = hasCharts
    ? `<script type="application/json" data-cabinet-chart-payload="">${payload}</script>`
    : "";
  const runtimeTag = (glRuntime ? `<script>${glRuntime}</script>` : "") + (hasCharts && runtime ? `<script>${runtime}</script>` : "");
  const csp = [
    "default-src 'none'",
    "img-src data:",
    "style-src 'unsafe-inline'",
    "font-src data:",
    hasCharts && runtime
      ? `script-src '${scriptHash(runtime)}' '${scriptHash(payload)}'${glRuntime ? ` '${scriptHash(glRuntime)}' 'unsafe-eval'` : ""}`
      : "script-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  const css = `
${chartFontCss}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#1f2329;line-height:1.6;background:#fff}
.cabinet-chart{margin:1rem 0;break-inside:avoid;text-align:center}
.cabinet-chart-static{max-width:100%;height:auto;display:inline-block}
.cabinet-chart-live{margin:0 auto}
.cabinet-chart-hydrated .cabinet-chart-static{display:none}
.cabinet-chart figcaption{font-size:.85rem;color:#5f6670;margin-top:.4rem}
table{border-collapse:collapse;width:100%;margin:1rem 0}
th,td{border:1px solid #d7dbe0;padding:.35rem .6rem;text-align:left}
pre{background:#f4f5f7;padding:.8rem;border-radius:6px;overflow:auto}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em}
blockquote{border-left:3px solid #d7dbe0;margin:0;padding-left:1rem;color:#5f6670}
img{max-width:100%}
@media print{.cabinet-chart-live{display:none!important}.cabinet-chart-static{display:inline-block!important}}
`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta http-equiv="Content-Security-Policy" content="${csp}"/>
<title>${escapeHtml(prepared.title)}</title>
<style>${css}</style>
</head>
<body>
<main>
${bodyHtml}
</main>
${payloadTag}
${runtimeTag}
</body>
</html>
`;

  await fs.writeFile(outputPath, html, "utf8");
  return {
    filename: `${prepared.title.replace(/[^\w.-]+/g, "-") || "document"}.html`,
    contentType: "text/html",
    warnings,
  };
}
