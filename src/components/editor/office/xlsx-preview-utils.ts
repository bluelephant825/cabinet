import type * as XlsxNamespace from "xlsx";

export interface PreviewSheet {
  name: string;
  html: string;
  emptyMessage?: string;
}

const CELL_KEY_RE = /^[A-Z]{1,3}[1-9][0-9]*$/;

export function encodeAssetPath(virtualPath: string): string {
  return virtualPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function escapeHtmlCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = typeof value === "object" ? JSON.stringify(value) : String(value);
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function rowsToHtmlTable(columns: string[], rows: unknown[][]): string {
  const thead =
    columns.length > 0
      ? `<thead><tr>${columns.map((col) => `<th>${escapeHtmlCell(col)}</th>`).join("")}</tr></thead>`
      : "";
  const tbody = rows
    .map(
      (row) =>
        `<tr>${row.map((cell) => `<td>${escapeHtmlCell(cell)}</td>`).join("")}</tr>`,
    )
    .join("");
  return `<table>${thead}<tbody>${tbody}</tbody></table>`;
}

/**
 * SheetJS 0.18.5's `sheet_to_html` calls `decode_range(ws["!ref"])` without
 * checking whether `ws["!ref"]` is defined, throwing
 * `Cannot read properties of undefined (reading 'indexOf')` on empty sheets,
 * chartsheets, or worksheets emitted without a `<dimension>` element.
 */
export function ensureSheetRef(
  XLSX: typeof XlsxNamespace,
  ws: XlsxNamespace.WorkSheet | undefined,
): string | null {
  if (!ws || typeof ws !== "object") return null;
  const existing = ws["!ref"];
  if (typeof existing === "string" && existing.trim().length > 0) {
    return existing;
  }

  let minR = Number.POSITIVE_INFINITY;
  let minC = Number.POSITIVE_INFINITY;
  let maxR = -1;
  let maxC = -1;

  for (const key of Object.keys(ws)) {
    if (key.startsWith("!") || !CELL_KEY_RE.test(key)) continue;
    try {
      const addr = XLSX.utils.decode_cell(key);
      if (addr.r < minR) minR = addr.r;
      if (addr.c < minC) minC = addr.c;
      if (addr.r > maxR) maxR = addr.r;
      if (addr.c > maxC) maxC = addr.c;
    } catch {
      // Ignore malformed keys
    }
  }

  if (maxR < 0 || maxC < 0) return null;
  const computed = XLSX.utils.encode_range({
    s: { r: minR, c: minC },
    e: { r: maxR, c: maxC },
  });
  ws["!ref"] = computed;
  return computed;
}

export function parseWorkbookForPreview(
  XLSX: typeof XlsxNamespace,
  bytes: ArrayBuffer | Uint8Array,
): PreviewSheet[] {
  let workbook: XlsxNamespace.WorkBook;
  try {
    // Disable formula parsing in read-only preview: SheetJS 0.18.5 throws
    // `Cannot read properties of undefined (reading 'indexOf')` on modern
    // dynamic array formulas (`<f t="array">`) without a `ref` attribute, and
    // read-only preview displays cached cell values anyway.
    workbook = XLSX.read(bytes, {
      type: "array",
      cellDates: true,
      cellStyles: true,
      cellFormula: false,
    });
  } catch {
    workbook = XLSX.read(bytes, {
      type: "array",
      cellDates: false,
      cellStyles: false,
      cellFormula: false,
      cellNF: false,
      cellHTML: false,
    });
  }

  const sheetNames = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : [];
  if (sheetNames.length === 0) {
    return [{ name: "Sheet1", html: "", emptyMessage: "This workbook contains no worksheets." }];
  }

  return sheetNames.map((name) => {
    const ws = workbook.Sheets?.[name] as (XlsxNamespace.WorkSheet & { "!type"?: string }) | undefined;
    if (!ws) {
      return { name, html: "", emptyMessage: "This sheet is empty." };
    }
    if (ws["!type"] === "chart") {
      return {
        name,
        html: "",
        emptyMessage: "Chart sheet — embedded Excel charts are not rendered in read-only table preview.",
      };
    }

    const ref = ensureSheetRef(XLSX, ws);
    if (!ref) {
      return { name, html: "", emptyMessage: "This sheet is empty." };
    }

    try {
      const html = XLSX.utils.sheet_to_html(ws, { editable: false });
      return { name, html };
    } catch {
      try {
        const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, {
          header: 1,
          raw: false,
          defval: "",
        });
        if (aoa.length === 0) {
          return { name, html: "", emptyMessage: "This sheet is empty." };
        }
        return { name, html: rowsToHtmlTable([], aoa) };
      } catch (err) {
        return {
          name,
          html: "",
          emptyMessage: `Could not preview sheet "${name}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  });
}
