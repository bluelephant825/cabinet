import type {
  ExportSettings,
  PageOrientation,
  PaperSize,
} from "@/lib/ui/export-settings";
import { renderChartStatic, resolveChartBatch } from "@/lib/charts/client";
import { findChartMdx } from "@/lib/charts/mdx";
import { parseChartSource } from "@/lib/charts/parse";
import { chartTableRows } from "@/lib/charts/table";
import { DEFAULT_CHART_HEIGHT } from "@/lib/charts/themes";
import type { ChartInput } from "@/lib/charts/types";
import { isGlType } from "@/lib/charts/gallery-types";

export const PRINT_ROOT_ID = "cabinet-pdf-print-root";
export const PRINT_STYLE_ID = "cabinet-pdf-page-style";
export const PRINT_MARGIN_MM = 15;

const PAPER_DIMENSIONS_MM: Record<PaperSize, { width: number; height: number }> = {
  a4: { width: 210, height: 297 },
  letter: { width: 215.9, height: 279.4 },
};

export interface PreparedPrintExport {
  paperSize: PaperSize;
  orientation: Exclude<PageOrientation, "auto">;
  cleanup: () => void;
}

export interface PrintExportContext {
  documentPath: string;
  documentContent?: string;
}

export function printableWidthMm(paperSize: PaperSize): number {
  return Math.round(
    (PAPER_DIMENSIONS_MM[paperSize].width - PRINT_MARGIN_MM * 2) * 10
  ) / 10;
}

export function printableHeightMm(
  paperSize: PaperSize,
  orientation: Exclude<PageOrientation, "auto">
): number {
  const paper = PAPER_DIMENSIONS_MM[paperSize];
  const height = orientation === "landscape" ? paper.width : paper.height;
  return Math.round((height - PRINT_MARGIN_MM * 2) * 10) / 10;
}

export function resolvePrintOrientation(
  settings: ExportSettings,
  fixedContentWidthsPx: readonly number[]
): Exclude<PageOrientation, "auto"> {
  if (settings.orientation !== "auto") return settings.orientation;
  const printableWidthPx = (printableWidthMm(settings.paperSize) / 25.4) * 96;
  return fixedContentWidthsPx.some((width) => width > printableWidthPx / 0.75)
    ? "landscape"
    : "portrait";
}

export function buildPrintPageRule(
  paperSize: PaperSize,
  orientation: Exclude<PageOrientation, "auto">
): string {
  const size = paperSize === "a4" ? "A4" : "Letter";
  return `@page { size: ${size} ${orientation}; margin: ${PRINT_MARGIN_MM}mm; }`;
}

export function sanitizePdfFilename(value: string): string {
  const sanitized = value
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "");
  const base = sanitized || "page";
  return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
}

function fixedContentWidths(editor: HTMLElement): number[] {
  return Array.from(
    editor.querySelectorAll<HTMLElement>("table, pre, svg, canvas, iframe")
  ).map((element) =>
    Math.max(element.scrollWidth, element.getBoundingClientRect().width)
  );
}

function waitForFonts(): Promise<unknown> {
  return "fonts" in document ? document.fonts.ready : Promise.resolve();
}

function waitForImage(image: HTMLImageElement): Promise<unknown> {
  if (image.complete) return image.decode?.().catch(() => undefined) ?? Promise.resolve();
  return new Promise((resolve) => {
    image.addEventListener("load", resolve, { once: true });
    image.addEventListener("error", resolve, { once: true });
  });
}

async function waitForPrintAssets(root: HTMLElement): Promise<void> {
  const assets = [
    waitForFonts(),
    ...Array.from(root.querySelectorAll("img")).map(waitForImage),
  ];
  await Promise.race([
    Promise.allSettled(assets),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
}

async function replaceChartNodes(
  clone: HTMLElement,
  context: PrintExportContext | undefined,
  printableWidthPx: number,
  printableHeightPx: number,
  blobUrls: string[],
): Promise<void> {
  const hosts = Array.from(clone.querySelectorAll<HTMLElement>("[data-cabinet-chart-source]"));
  if (hosts.length === 0) return;
  if (!context?.documentPath) {
    throw new Error("Chart print export requires the document path");
  }
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 120_000);
  try {
    const entries = hosts.map((host) => {
      const source = host.getAttribute("data-cabinet-chart-source") ?? "";
      const format = host.getAttribute("data-cabinet-chart-format") ?? "fence";
      let input: ChartInput | undefined;
      let mdxHeight: number | undefined;
      if (format === "mdx") {
        const match = findChartMdx(source)[0];
        if (match?.input && !match.error) {
          input = match.input;
          mdxHeight = match.height;
        }
      } else {
        const parsed = parseChartSource(source);
        if (parsed.ok) input = parsed.value;
      }
      if (!input) {
        throw new Error(`Chart source is invalid: ${source.slice(0, 120)}`);
      }
      return { host, input, mdxHeight };
    });
    const snapshots = await resolveChartBatch(
      context.documentPath,
      entries.map((entry) => entry.input),
      controller.signal,
      context.documentContent,
    );
    const widthPx = Math.max(1, Math.floor(printableWidthPx));
    for (const [index, entry] of entries.entries()) {
      const chart = snapshots[index].chart;
      const requestedHeight = entry.mdxHeight ?? chart.options?.height ?? DEFAULT_CHART_HEIGHT;
      const heightPx = Math.max(60, Math.min(requestedHeight, Math.floor(printableHeightPx)));
      const format = isGlType(chart.type) ? "png" : "svg";
      const { bytes } = await renderChartStatic(
        {
          input: chart as ChartInput,
          documentPath: context.documentPath,
          format,
          width: widthPx,
          height: heightPx,
          theme: "light",
        },
        controller.signal,
      );
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: format === "png" ? "image/png" : "image/svg+xml" }));
      blobUrls.push(url);
      const image = document.createElement("img");
      image.src = url;
      image.alt = chart.altText ?? chart.title ?? "chart";
      image.style.width = "100%";
      image.style.height = "auto";
      image.style.display = "block";
      const figure = document.createElement("figure");
      figure.style.cssText =
        "margin:0 0 12px;background:#ffffff;padding:8px;border-radius:4px;break-inside:avoid;page-break-inside:avoid";
      figure.appendChild(image);
      if (chart.caption) {
        const caption = document.createElement("figcaption");
        caption.textContent = chart.caption;
        caption.style.cssText = "font-size:10pt;color:#6b7280;text-align:center;margin-top:4px";
        figure.appendChild(caption);
      }
      const nodes: Node[] = [figure];
      if (entry.host.querySelector("table")) {
        const rows = chartTableRows(chart);
        const table = document.createElement("table");
        table.style.cssText = "border-collapse:collapse;font-size:9pt;margin:0 0 12px;width:100%";
        const thead = table.createTHead();
        const headRow = thead.insertRow();
        for (const label of rows.header) {
          const cell = document.createElement("th");
          cell.textContent = label;
          cell.style.cssText = "border:1px solid #e5e7eb;padding:2px 8px;text-align:left";
          headRow.appendChild(cell);
        }
        const tbody = table.createTBody();
        for (const row of rows.body) {
          const tr = tbody.insertRow();
          for (const value of row) {
            const cell = tr.insertCell();
            cell.textContent = value;
            cell.style.cssText = "border:1px solid #e5e7eb;padding:2px 8px;text-align:left";
          }
        }
        nodes.push(table);
      }
      entry.host.replaceChildren(...nodes);
    }
  } finally {
    clearTimeout(deadline);
  }
}

export async function preparePrintExport(
  editor: HTMLElement,
  settings: ExportSettings,
  context?: PrintExportContext
): Promise<PreparedPrintExport> {
  document.getElementById(PRINT_ROOT_ID)?.remove();
  document.getElementById(PRINT_STYLE_ID)?.remove();
  document.body.removeAttribute("data-cabinet-pdf-export");

  const orientation = resolvePrintOrientation(settings, fixedContentWidths(editor));
  const root = document.createElement("main");
  root.id = PRINT_ROOT_ID;
  root.dir = editor.dir || document.documentElement.dir || "ltr";
  root.style.setProperty(
    "--cabinet-printable-height",
    `${printableHeightMm(settings.paperSize, orientation)}mm`
  );

  const clone = editor.cloneNode(true) as HTMLElement;
  clone.removeAttribute("contenteditable");
  clone.removeAttribute("spellcheck");
  clone.querySelectorAll<HTMLElement>("[contenteditable], [spellcheck], [tabindex]").forEach((element) => {
    element.removeAttribute("contenteditable");
    element.removeAttribute("spellcheck");
    element.removeAttribute("tabindex");
  });
  clone
    .querySelectorAll("button, .image-resize-handle, .column-resize-handle, [data-drag-handle]")
    .forEach((element) => element.remove());
  root.appendChild(clone);

  const style = document.createElement("style");
  style.id = PRINT_STYLE_ID;
  style.textContent = buildPrintPageRule(settings.paperSize, orientation);
  document.head.appendChild(style);
  document.body.appendChild(root);
  document.body.setAttribute("data-cabinet-pdf-export", "true");

  const blobUrls: string[] = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const url of blobUrls) URL.revokeObjectURL(url);
    root.remove();
    style.remove();
    document.body.removeAttribute("data-cabinet-pdf-export");
  };

  try {
    const paper = PAPER_DIMENSIONS_MM[settings.paperSize];
    const printableWidthPx =
      (((orientation === "landscape" ? paper.height : paper.width) - PRINT_MARGIN_MM * 2) / 25.4) * 96;
    const printableHeightPx = (printableHeightMm(settings.paperSize, orientation) / 25.4) * 96;
    if (clone.querySelector("[data-cabinet-chart-source]")) {
      await replaceChartNodes(clone, context, printableWidthPx, printableHeightPx, blobUrls);
    }
    await waitForPrintAssets(root);
    return { paperSize: settings.paperSize, orientation, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
