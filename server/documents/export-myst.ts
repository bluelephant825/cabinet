import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import JSZip from "jszip";
import yaml from "js-yaml";
import matter from "gray-matter";
import { XMLParser } from "fast-xml-parser";

import {
  continuationPrefix, extractDocumentAssets, extractDocumentImageOccurrences, indentBlock,
} from "@/lib/charts/document";
import type { PreparedChartDocument } from "@/lib/charts/document";
import { chartPresentation } from "@/lib/charts/presentation";
import { chartTableRows } from "@/lib/charts/table";

import {
  applyLayoutToDocx, buildMystLatexTemplate, buildMystTemplateManifest,
  resolvedFixedOrientation,
} from "@/lib/export/myst-layout";
import { DocumentError } from "@/lib/documents/errors";

import { isDataUrl } from "./charts/document-export";
import { assertMystExportCompatible, maskChartRanges } from "./charts/myst-input";
import { injectDocxChartSnapshots } from "./charts/docx-snapshot";
import { renderChartPng } from "./charts/png";
import type { ExportFormat } from "./charts/document-export";
import {
  findExecutable, runDocumentCommand, type CommandRunResult,
} from "./command-runner";

const TWIPS_PER_INCH = 1440;
const PX_PER_INCH = 96;
const MARGIN_TWIPS = 1440;

const PAGE_TWIPS: Record<"a4" | "letter", { width: number; height: number }> = {
  a4: { width: 11906, height: 16838 },
  letter: { width: 12240, height: 15840 },
};

export interface MystExportOptions {
  preparedDir: string;
  format: Exclude<ExportFormat, "html" | "markdown">;
  paperSize: "a4" | "letter";
  orientation: "portrait" | "landscape" | "auto";
  bundle: boolean;
  outputPath: string;
  runCommand?: typeof runDocumentCommand;
  findLatex?: () => string | null;
}

export interface ExportResult {
  filename: string;
  contentType: string;
  warnings: string[];
}

const CONTENT_TYPES: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  tex: "application/x-tex",
  zip: "application/zip",
};

function contentWidthPx(paperSize: "a4" | "letter", orientation: "portrait" | "landscape" | "auto"): number {
  const page = PAGE_TWIPS[paperSize];
  const wide = resolvedFixedOrientation(orientation) === "landscape";
  const twips = (wide ? page.height : page.width) - 2 * MARGIN_TWIPS;
  return Math.floor((twips / TWIPS_PER_INCH) * PX_PER_INCH);
}

function mystBinPath(): string {
  const require = createRequire(import.meta.url);
  const pkg = require.resolve("mystmd/package.json");
  return path.join(path.dirname(pkg), "dist", "myst.cjs");
}

function childEnv(homeDir: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    PATH: [
      path.dirname(process.execPath),
      path.resolve(path.dirname(mystBinPath()), "..", "..", "..", "bin"),
      process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    ].join(path.delimiter),
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CACHE_HOME: path.join(homeDir, ".cache"),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LANG: process.env.LANG ?? "C.UTF-8",
    MYST_NO_UPDATE_CHECK: "1",
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    NO_COLOR: "1",
    ...extra,
  };
  if (process.platform === "win32") {
    env.SystemRoot = process.env.SystemRoot;
    env.TEMP = process.env.TEMP ?? os.tmpdir();
    env.TMP = env.TEMP;
  }
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) clean[key] = value;
  }
  return clean as NodeJS.ProcessEnv;
}

async function runMyst(
  args: string[],
  cwd: string,
  homeDir: string,
  run: typeof runDocumentCommand,
): Promise<string> {
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(path.join(homeDir, ".cache"), { recursive: true });
  const result: CommandRunResult = await run(process.execPath, [mystBinPath(), ...args], {
    cwd,
    env: childEnv(homeDir),
  });
  return result.stdout;
}

function escapeDirectiveText(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

function escapeMystPlainText(text: string): string {
  return text.replace(/[^\p{L}\p{N} ]/gu, (ch) => `&#${ch.codePointAt(0)};`);
}

function sanitizeStem(title: string): string {
  return title.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120)
    .replace(/-+$/g, "") || "document";
}

function snapshotsJson(prepared: PreparedChartDocument): string {
  return JSON.stringify({
    version: 1,
    snapshots: Object.fromEntries(prepared.charts.map((c) => [`chart-${c.index}`, c.snapshot])),
  }, null, 2);
}

function escapeXmlAttr(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
  return {
    width: (bytes[16]! * 16777216) + (bytes[17]! * 65536) + (bytes[18]! * 256) + bytes[19]!,
    height: (bytes[20]! * 16777216) + (bytes[21]! * 65536) + (bytes[22]! * 256) + bytes[23]!,
  };
}

const EMU_PER_PX = 914400 / PX_PER_INCH;

const IMAGE_REL_TYPE_SUFFIX = "/image";

function relTargetPath(relsPartName: string, target: string): string | null {
  const base = path.posix.dirname(path.posix.dirname(relsPartName));
  const joined = target.startsWith("/")
    ? path.posix.normalize(target.slice(1))
    : path.posix.normalize(path.posix.join(base === "." ? "" : base, target));
  if (joined === ".." || joined.startsWith("../") || path.posix.isAbsolute(joined)) return null;
  return joined;
}

export interface DocxMediaOccurrence {
  bytes: Uint8Array;
  chart?: { descr: string; title: string; cx: number; cy: number };
}

export interface RepairDocxChartMediaOptions {
  trustedMedia?: readonly Uint8Array[];
}

export async function repairDocxChartMedia(
  docxBytes: Buffer,
  occurrences: DocxMediaOccurrence[],
  opts?: RepairDocxChartMediaOptions,
): Promise<Buffer> {
  const zip = await JSZip.loadAsync(docxBytes);
  const document = zip.file("word/document.xml");
  if (!document) return docxBytes;
  const xml = await document.async("string");
  if (!xml.trimStart().startsWith("<?xml") || /<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new DocumentError("worker-failed", "Generated document has an unexpected XML structure");
  }
  const relParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
  const relsFile = zip.file("word/_rels/document.xml.rels");
  const relsById = new Map<string, { type: string; target: string; external: boolean }>();
  if (relsFile) {
    const parsed = relParser.parse(await relsFile.async("string")) as {
      Relationships?: { Relationship?: unknown };
    };
    const list = parsed?.Relationships?.Relationship;
    for (const rel of Array.isArray(list) ? list : list ? [list] : []) {
      const record = rel as Record<string, unknown>;
      const id = record["@_Id"];
      const target = record["@_Target"];
      const type = record["@_Type"];
      if (typeof id === "string" && typeof target === "string" && typeof type === "string") {
        relsById.set(id, {
          type,
          target,
          external: record["@_TargetMode"] === "External",
        });
      }
    }
  }

  const referencedMedia = new Set<string>();
  for (const name of Object.keys(zip.files)) {
    if (!/(^|\/)_rels\/[^/]+\.rels$/.test(name)) continue;
    const part = zip.file(name);
    if (!part) continue;
    const text = await part.async("string");
    for (const m of text.matchAll(/\bTarget="([^"]+)"/g)) {
      const resolved = relTargetPath(name, m[1]!);
      if (resolved?.startsWith("word/media/")) referencedMedia.add(resolved);
    }
  }

  const drawingRe = /<w:drawing>[\s\S]*?<\/w:drawing>/g;
  const assignedMedia = new Map<string, Buffer>();
  let xmlOut = "";
  let cursor = 0;
  let next = 0;
  let match: RegExpExecArray | null;
  let drawingIndex = 0;
  while ((match = drawingRe.exec(xml)) !== null) {
    const block = match[0];
    xmlOut += xml.slice(cursor, match.index);
    cursor = match.index + block.length;
    drawingIndex += 1;
    const embed = /<a:blip\b[^>]*\br:embed="([^"]+)"/.exec(block)
      ?? /<a:blip\b[^>]*\br:link="([^"]+)"/.exec(block);
    const rel = embed ? relsById.get(embed[1]!) : undefined;
    const target = rel && !rel.external && rel.type.endsWith(IMAGE_REL_TYPE_SUFFIX)
      ? relTargetPath("word/_rels/document.xml.rels", rel.target)
      : null;
    if (!target || !target.startsWith("word/media/")) {
      throw new DocumentError(
        "worker-failed",
        `Image drawing ${drawingIndex} has an unsupported image relationship`,
      );
    }
    const media = await zip.file(target)?.async("nodebuffer") ?? null;
    if (!media) {
      throw new DocumentError(
        "worker-failed",
        `Image drawing ${drawingIndex} references a missing media part`,
      );
    }
    const expected = occurrences[next];
    if (!expected || media.indexOf(Buffer.from(expected.bytes)) < 0) {
      throw new DocumentError(
        "worker-failed",
        `Image drawing ${drawingIndex} does not contain the next expected source image`,
      );
    }
    next += 1;
    const exact = Buffer.from(expected.bytes);
    const prior = assignedMedia.get(target);
    if (prior && !prior.equals(exact)) {
      throw new DocumentError(
        "worker-failed",
        "Conflicting source images resolve to the same media part",
      );
    }
    assignedMedia.set(target, exact);
    if (expected.chart) {
      const { descr, title, cx, cy } = expected.chart;
      const patched = block
        .replace(/<wp:extent cx="\d+" cy="\d+"\/>/, `<wp:extent cx="${cx}" cy="${cy}"/>`)
        .replace(/<a:ext cx="\d+" cy="\d+"\/>/, `<a:ext cx="${cx}" cy="${cy}"/>`)
        .replace(/<wp:docPr\b([^>]*?)\/>/s, (_m, attrs: string) => {
          const cleaned = attrs
            .replace(/\s+descr="[^"]*"/g, "")
            .replace(/\s+title="[^"]*"/g, "");
          return `<wp:docPr${cleaned} descr="${descr}" title="${title}"/>`;
        });
      if (patched === block) {
        throw new DocumentError(
          "worker-failed",
          `Chart drawing ${drawingIndex} lacks the expected inline picture markup`,
        );
      }
      xmlOut += patched;
      continue;
    }
    xmlOut += block;
  }
  xmlOut += xml.slice(cursor);
  if (next < occurrences.length) {
    throw new DocumentError(
      "worker-failed",
      `${occurrences.length - next} source image occurrence(s) missing from the generated document`,
    );
  }

  const knownContents: Buffer[] = [];
  for (const occ of occurrences) {
    const exact = Buffer.from(occ.bytes);
    if (!knownContents.some((b) => b.equals(exact))) knownContents.push(exact);
  }
  const trusted = (opts?.trustedMedia ?? []).map((b) => Buffer.from(b));
  for (const name of Object.keys(zip.files)) {
    if (!name.startsWith("word/media/") || name.endsWith("/")) continue;
    const part = zip.file(name);
    if (!part) continue;
    const assigned = assignedMedia.get(name);
    if (assigned) {
      zip.file(name, assigned);
      continue;
    }
    const media = await part.async("nodebuffer");
    const hits = knownContents.filter((b) => media.indexOf(b) >= 0);
    const trustedHits = trusted.filter((b) => media.indexOf(b) >= 0);
    if (trustedHits.length === 1) {
      zip.file(name, trustedHits[0]!);
      continue;
    }
    if (!referencedMedia.has(name) && hits.length === 1) {
      zip.file(name, hits[0]!);
      continue;
    }
    throw new DocumentError(
      "worker-failed",
      `Media part ${path.posix.basename(name)} does not match authorized image bytes`,
      { name, referenced: referencedMedia.has(name), hits: hits.length, trusted: trustedHits.length },
    );
  }
  if (xmlOut !== xml) zip.file("word/document.xml", xmlOut);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function collectDocxOccurrences(
  prepared: PreparedChartDocument,
  widthPx: number,
  chartPngs: Map<number, Uint8Array>,
): Promise<DocxMediaOccurrence[]> {
  const assetBytes = new Map<string, Uint8Array>();
  for (const asset of prepared.assets) {
    if (!assetBytes.has(asset.source)) {
      assetBytes.set(asset.source, new Uint8Array(await fs.readFile(asset.inputPath)));
    }
  }
  const decodeDataUrl = (source: string): Uint8Array | null => {
    const comma = source.indexOf(",");
    if (comma < 0 || !/;base64/i.test(source.slice(0, comma))) return null;
    return new Uint8Array(Buffer.from(source.slice(comma + 1), "base64"));
  };
  const ordered: Array<DocxMediaOccurrence & { pos: number }> = [];
  for (const entry of prepared.charts) {
    const png = chartPngs.get(entry.index);
    if (!png) {
      throw new DocumentError("worker-failed", `Chart ${entry.index} has no rendered image`);
    }
    const dims = pngDimensions(png);
    if (!dims) {
      throw new DocumentError("worker-failed", `Chart ${entry.index} image is not a readable PNG`);
    }
    const presentation = chartPresentation(entry.snapshot.chart);
    const descr = escapeXmlAttr(escapeDirectiveText(presentation.altText));
    const title = escapeXmlAttr(escapeDirectiveText(presentation.caption || presentation.altText));
    ordered.push({
      pos: entry.start,
      bytes: png,
      chart: {
        descr,
        title,
        cx: Math.round(widthPx * EMU_PER_PX),
        cy: Math.round((widthPx * dims.height / dims.width) * EMU_PER_PX),
      },
    });
  }
  for (const occ of extractDocumentImageOccurrences(prepared.markdown)) {
    const source = occ.source.trim();
    const bytes = assetBytes.get(source) ?? (isDataUrl(source) ? decodeDataUrl(source) : undefined);
    if (!bytes || bytes.length === 0) {
      throw new DocumentError(
        "worker-failed",
        `Image '${source.slice(0, 80)}' has no bytes to match in the generated document`,
      );
    }
    ordered.push({ pos: occ.start, bytes });
  }
  ordered.sort((a, b) => a.pos - b.pos);
  return ordered.map(({ bytes, chart }) => (chart ? { bytes, chart } : { bytes }));
}

async function patchDocx(
  bytes: Buffer,
  prepared: PreparedChartDocument,
  settings: { paperSize: "a4" | "letter"; orientation: "portrait" | "landscape" | "auto" },
  chartPngs: Map<number, Uint8Array>,
  trustedMedia?: readonly Uint8Array[],
): Promise<Buffer> {
  let buffer = await applyLayoutToDocx(bytes, settings);
  buffer = await repairDocxChartMedia(
    buffer,
    await collectDocxOccurrences(
      prepared,
      contentWidthPx(settings.paperSize, settings.orientation),
      chartPngs,
    ),
    { trustedMedia },
  );
  const zip = await JSZip.loadAsync(buffer);
  const document = zip.file("word/document.xml");
  const types = zip.file("[Content_Types].xml");
  const rootRels = zip.file("_rels/.rels");
  if (!document || !types || !rootRels) return buffer;

  buffer = await injectDocxChartSnapshots(
    buffer,
    Object.fromEntries(prepared.charts.map((c) => [`chart-${c.index}`, c.snapshot])),
  );
  return buffer;
}

export async function runMystExport(
  prepared: PreparedChartDocument,
  opts: MystExportOptions,
): Promise<ExportResult> {
  const warnings: string[] = [];
  assertMystExportCompatible(maskChartRanges(prepared.markdown, prepared.charts));
  const run = opts.runCommand ?? runDocumentCommand;
  const workdir = path.join(opts.preparedDir, "myst");
  await fs.mkdir(path.join(workdir, "assets"), { recursive: true });

  const widthPx = contentWidthPx(opts.paperSize, opts.orientation);
  const chartPngs = new Map<number, Uint8Array>();

  for (const asset of new Map(prepared.assets.map((a) => [a.relativePath, a])).values()) {
    const target = path.join(workdir, asset.relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(asset.inputPath, target);
  }

  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const entry of prepared.charts) {
    const chart = entry.snapshot.chart;
    const height = entry.height ?? chart.options?.height ?? Math.round(widthPx * 0.55);
    const png = await renderChartPng(chart, { width: widthPx, height, theme: "light" });
    chartPngs.set(entry.index, png);
    const rel = `assets/chart-${entry.index}.png`;
    await fs.writeFile(path.join(workdir, rel), png);
    const presentation = chartPresentation(chart);
    const alt = escapeDirectiveText(presentation.altText);
    const caption = escapeMystPlainText(escapeDirectiveText(presentation.caption));
    let directive =
      `:::{figure} ${rel}\n` +
      `:alt: ${alt}\n` +
      `:width: ${widthPx}px\n` +
      (caption ? `\n${caption}\n` : "\n") +
      `:::`;
    if (prepared.includeChartDataTables === true) {
      const rows = chartTableRows(chart);
      const cell = (value: string) =>
        value.split(/\r\n|\r|\n/).map(escapeMystPlainText).join("<br>");
      const tableLines = [
        `| ${rows.header.map(cell).join(" | ")} |`,
        `| ${rows.header.map(() => "---").join(" | ")} |`,
        ...rows.body.map((row) => `| ${row.map(cell).join(" | ")} |`),
      ];
      directive += `\n\n${tableLines.join("\n")}`;
    }
    const prefix = continuationPrefix(prepared.markdown, entry.start);
    edits.push({ start: entry.start, end: entry.end, text: indentBlock(directive, prefix) });
  }

  const refs = extractDocumentAssets(prepared.markdown);
  const refAssets = prepared.assets;
  let assetIndex = 0;
  for (const ref of refs) {
    const asset = refAssets[assetIndex++];
    if (!asset || asset.source !== ref.source.trim()) {
      throw new DocumentError("invalid", "Staged image assets are inconsistent with the document");
    }
    edits.push({ start: ref.start, end: ref.end, text: asset.relativePath });
  }
  let markdown = prepared.markdown;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    markdown = markdown.slice(0, edit.start) + edit.text + markdown.slice(edit.end);
  }

  const stem = sanitizeStem(prepared.title);
  const format = opts.format;
  const mystFormat = format === "pdf" ? "tex" : format;
  const outputName = `${stem}.${format}`;
  const mystOutputName = `${stem}.${mystFormat}`;
  const mystOutput = path.join(opts.preparedDir, `myst-out-${mystOutputName}`);

  const templatePath = path.join(workdir, "template");
  await fs.mkdir(templatePath, { recursive: true });
  if (mystFormat === "docx") {
    await fs.writeFile(
      path.join(templatePath, "template.yml"),
      yaml.dump({
        myst: "v1",
        kind: "docx",
        title: "Cabinet Word",
        description: "Cabinet document export",
        version: "1.0.0",
        license: "MIT",
        parts: [],
        doc: [{ id: "title" }, { id: "authors" }],
        options: [],
        files: [],
      }),
    );
  } else {
    await fs.writeFile(path.join(templatePath, "template.yml"), buildMystTemplateManifest());
    await fs.writeFile(
      path.join(templatePath, "template.tex"),
      buildMystLatexTemplate({ paperSize: opts.paperSize, orientation: opts.orientation }),
    );
  }

  const docMd = matter.stringify(markdown, {
    title: prepared.title,
    exports: [{ format: mystFormat, output: mystOutput, template: "./template" }],
  });
  await fs.writeFile(path.join(workdir, "document.md"), docMd, "utf8");

  const homeDir = path.join(opts.preparedDir, "home");
  try {
    await runMyst(["build", "document.md", "--force"], workdir, homeDir, run);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new DocumentError("worker-failed", `MyST build failed: ${message.slice(0, 500)}`);
  }

  let output: Buffer;
  try {
    output = await fs.readFile(mystOutput);
  } catch {
    throw new DocumentError("worker-failed", `MyST did not produce the expected ${mystFormat} output`);
  }

  if (format === "pdf") {
    output = await compileLatexToPdf(mystOutput, prepared, opts, run, homeDir);
  }

  let filename = outputName;
  let contentType = CONTENT_TYPES[format];

  if (format === "docx") {
    output = await patchDocx(output, prepared, {
      paperSize: opts.paperSize,
      orientation: opts.orientation,
    }, chartPngs);
  }

  const needsBundle = opts.bundle
    || (format === "tex" && (chartPngs.size > 0 || prepared.assets.length > 0));
  if (needsBundle) {
    const zip = new JSZip();
    zip.file(outputName, output);
    if (format === "tex") {
      const tex = output.toString("utf8");
      const extra = new Map<string, string>();
      for (const match of tex.matchAll(/\\(?:includegraphics|input|include|import|subimport)(?:\[[^\]]*\])?\{([^}]+)\}(?:\{([^}]+)\})?/g)) {
        const rel = (match[2] ? `${match[1]}/${match[2]}` : match[1]!).trim();
        if (!rel || path.isAbsolute(rel)) {
          throw new DocumentError("worker-failed", "Generated TeX references an absolute path");
        }
          const resolved = await resolveTexInclude(opts.preparedDir, workdir, mystOutput, rel)
          .catch(() => {
            throw new DocumentError(
              "worker-failed",
              `Generated TeX references an unavailable resource: ${rel.slice(0, 120)}`,
            );
          });
        extra.set(resolved.zipPath, resolved.absPath);
      }
      for (const [zipPath, abs] of extra) {
        zip.file(zipPath, await fs.readFile(abs));
      }
    }
    zip.file("cabinetCharts.json", snapshotsJson(prepared));
    output = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    filename = `${stem}.zip`;
    contentType = CONTENT_TYPES.zip;
  }

  await fs.writeFile(opts.outputPath, output);
  return { filename, contentType, warnings };
}

async function resolveTexInclude(
  root: string,
  workdir: string,
  texPath: string,
  rel: string,
): Promise<{ absPath: string; zipPath: string }> {
  const realRoot = await fs.realpath(root).catch(() => null);
  if (!realRoot) {
    throw new DocumentError("worker-failed", "Generated TeX references an unavailable resource");
  }
  for (const base of [path.dirname(texPath), workdir]) {
    const candidate = path.resolve(base, rel);
    const real = await fs.realpath(candidate).catch(() => null);
    if (!real) continue;
    const inside = path.relative(realRoot, real);
    if (inside.startsWith("..") || path.isAbsolute(inside)) continue;
    const stat = await fs.stat(real).catch(() => null);
    if (stat?.isFile()) {
      return { absPath: real, zipPath: inside.split(path.sep).join("/") };
    }
  }
  throw new DocumentError("worker-failed", "Generated TeX references an unavailable resource");
}

export async function compileLatexToPdf(
  texPath: string,
  prepared: PreparedChartDocument,
  opts: MystExportOptions,
  run: typeof runDocumentCommand,
  homeDir: string,
): Promise<Buffer> {
  const find = opts.findLatex ?? (() => findExecutable("xelatex"));
  const xelatex = find();
  if (!xelatex) {
    throw new DocumentError(
      "worker-failed",
      "To export to PDF, LaTeX (xelatex) must be installed on this system.",
    );
  }
  const texDir = path.dirname(texPath);
  const texBase = path.basename(texPath);
  const pdfName = texBase.replace(/\.tex$/i, ".pdf");
  const env = childEnv(homeDir, {
    openin_any: "p",
    openout_any: "p",
    shell_escape: "f",
  });
  for (let pass = 0; pass < 2; pass++) {
    await run(xelatex, [
      "-no-shell-escape",
      "-interaction=nonstopmode",
      "-halt-on-error",
      `-output-directory=${texDir}`,
      texBase,
    ], { cwd: texDir, env, timeoutMs: 100_000 });
  }
  const pdfPath = path.join(texDir, pdfName);
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(pdfPath);
  } catch {
    throw new DocumentError("worker-failed", "LaTeX did not produce the expected PDF output");
  }
  if (bytes.length < 8 || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new DocumentError("worker-failed", "LaTeX output is not a valid PDF");
  }
  return bytes;
}
