import type { DocumentErrorCode } from "./errors";

/**
 * Wire contracts shared between the daemon document service, the Next.js API
 * proxy routes, and (later) editor UI + agent tools. Everything here is plain
 * JSON-serializable data — document bytes NEVER travel through these payloads
 * (they go through temp files / streaming bodies).
 *
 * The PDF op shapes below intentionally mirror the vendored GenOffice
 * `TextEditInput` / `ImageEditInput` unions so the worker layer can pass them
 * straight through, while keeping this module free of vendor imports.
 */

export type DocumentFormat = "docx" | "pdf" | "xlsx" | "pptx";

export type DocumentActor =
  | { kind: "user" }
  | { kind: "agent"; id: string; runId?: string };

export interface OpenRequest {
  virtualPath: string;
  actor?: DocumentActor;
}

export interface OpenResult {
  sessionId: string;
  virtualPath: string;
  format: DocumentFormat;
  revision: string;
  size: number;
  capabilities: { edit: boolean; convert: boolean; view?: boolean };
  readOnlyReason?: string;
}

export type DocxParagraph = {
  /** Stable identity for patches — currently `p<docxIndex>` (see worker-ops). */
  id: string;
  index: number;
  text: string;
  style?: string;
  kind: string;
};

export interface DocxInspectResult {
  format: "docx";
  paragraphs: DocxParagraph[];
  images: number;
  tables: number;
  truncated?: boolean;
}

export interface PdfTextLine {
  /** Stable within one inspection: `p<pageIndex>l<lineIndex>`. */
  id: string;
  text: string;
  bounds: [number, number, number, number];
}

export interface PdfPageInspect {
  index: number;
  width: number;
  height: number;
  rotation: number;
  textLines: PdfTextLine[];
  imageCount: number;
}

export interface PdfInspectResult {
  format: "pdf";
  pageCount: number;
  pages: PdfPageInspect[];
  truncated?: boolean;
}

export interface XlsxInspectResult {
  format: "xlsx";
  name: string;
  sheets: { id: string; name: string; rows: number; columns: number }[];
  cellCount: number;
  truncated?: boolean;
}

export interface PptxInspectResult {
  format: "pptx";
  slideCount: number;
  slides: { index: number; title: string; text: string; notes: string }[];
  truncated?: boolean;
}

export type InspectResult =
  | DocxInspectResult
  | PdfInspectResult
  | XlsxInspectResult
  | PptxInspectResult;

// ── pdf page geometry (Step 5 editor overlay) ──────────────────────────────

export interface PdfGeometryLine {
  /** Stable within one geometry call: `p<pageIndex>l<lineIndex>` (same scheme
      as inspect, so ids stay stable across calls on unchanged bytes). */
  id: string;
  text: string;
  bounds: Rect4;
  fontName?: string;
  fontSize?: number;
  /** False when the text is not a top-level page object (e.g. drawn inside a
      Form XObject) and therefore cannot be matched by the text-edit engine. */
  editable: boolean;
  reason?: string;
}

export interface PdfGeometryImage {
  /** Stable within one geometry call: `p<pageIndex>i<objectIndex>`. */
  id: string;
  bounds: Rect4;
  /** Source pixel dimensions (0 when the metadata is unavailable). */
  width: number;
  height: number;
  /** Position in the page's object list — the match key the engine re-finds. */
  objectIndex: number;
  /** Painted after the page's first text run (covers text it overlaps). */
  aboveText: boolean;
}

export interface PdfPageGeometry {
  index: number;
  width: number;
  height: number;
  /** Display rotation in degrees (0/90/180/270). */
  rotation: number;
  /** Page crop box [left, bottom, right, top] in PDF user space. */
  cropBox: Rect4;
  textLines: PdfGeometryLine[];
  images: PdfGeometryImage[];
}

export interface PdfGeometryResult {
  format: "pdf";
  pages: PdfPageGeometry[];
  /** True when the document declares an /Encrypt dictionary. */
  encrypted: boolean;
  /** True when a /Sig signature field was found — saving invalidates it. */
  signed: boolean;
}

/** Installed-font inventory reported by the worker `listFonts` op. */
export interface FontListResult {
  /** Every distinct installed family name, sorted — usable by the DOCX engine. */
  docxFamilies: string[];
  /** Families with at least one embeddable face (glyf/CFF, no color tables). */
  pdfFamilies: string[];
  /** Curated EDIT_FONTS ids whose files are usable on this machine. */
  editFontIds: string[];
}

export interface PdfGeometryRequest {
  sessionId?: string;
  virtualPath?: string;
  /** 0-based page indexes; absent = all pages. */
  pages?: number[];
}

export interface InspectRequest {
  sessionId?: string;
  virtualPath?: string;
}

export interface ReadRequest {
  sessionId?: string;
  virtualPath?: string;
  page?: number;
  paragraphRange?: [number, number];
}

export interface ReadResult {
  text: string;
}

export interface SearchRequest {
  sessionId?: string;
  virtualPath?: string;
  query: string;
}

export interface SearchMatch {
  id: string;
  page?: number;
  snippet: string;
  bounds?: [number, number, number, number];
}

export interface SearchResult {
  matches: SearchMatch[];
}

export type Rect4 = [number, number, number, number];
export type Rgb = [number, number, number];

/** Mirrors vendored `TextEditInput` (apps/pdf/shared/ipc.ts). */
export interface PdfTextEdit {
  pageIndex: number;
  rect: Rect4;
  oldText: string;
  newText: string;
  fontSize: number;
  newFontSize?: number;
  newColor?: Rgb;
  colorRuns?: { start: number; end: number; color: Rgb }[];
  styleRuns?: {
    start: number;
    end: number;
    color?: Rgb;
    font?: string;
    size?: number;
    bold?: boolean;
    italic?: boolean;
  }[];
  newFont?: string;
  newBold?: boolean;
  newItalic?: boolean;
  /** Baseline origin (PDF user space) for the rebuilt first line — paragraph
      edits anchor the whole block; absent = the anchor object's position. */
  origin?: [number, number];
  /** Baseline-to-baseline step between '\n' lines in PDF pt. */
  lineLeading?: number;
  /** Per-'\n'-line horizontal offset from origin.x (centered/right reflow). */
  lineXOffsets?: number[];
  align?: "left" | "center" | "right";
  /** Renderer-side metadata for reopening a paragraph draft. */
  blockSource?: string;
  /** Move the matched run as-is by this PDF-user-space delta. */
  translate?: [number, number];
}

export type PdfImageLayer = "belowText" | "aboveText";

/** Mirrors vendored `ImageEditInput` (apps/pdf/shared/ipc.ts). */
export type PdfImageEdit =
  | { kind: "insertImage"; pageIndex: number; image: string; rect: Rect4; layer: PdfImageLayer; rotate?: number }
  | {
      kind: "transformImage";
      pageIndex: number;
      oldRect: Rect4;
      rect: Rect4;
      layer?: PdfImageLayer;
      quarterTurns?: number;
    }
  | {
      kind: "replaceImage";
      pageIndex: number;
      oldRect: Rect4;
      rect: Rect4;
      image: string;
      layer?: PdfImageLayer;
      quarterTurns?: number;
    }
  | { kind: "deleteImage"; pageIndex: number; oldRect: Rect4 };

/** Mirrors vendored `TextInsertInput` (apps/pdf/shared/ipc.ts). */
export interface PdfTextInsert {
  pageIndex: number;
  /** First-line baseline origin in PDF user space. */
  origin: [number, number];
  /** '\n' creates stacked text objects. */
  text: string;
  fontSize: number;
  color: Rgb;
  font?: string;
  bold?: boolean;
  italic?: boolean;
  lineLeading?: number;
  lineXOffsets?: number[];
  align?: "left" | "center" | "right";
  rotate?: number;
}

export type DocumentPatchOp =
  | {
      kind: "replaceParagraphText";
      /** DocxParagraph.id from inspect (currently `p<docxIndex>`). */
      paragraphId: string;
      expectedText: string;
      newText: string;
    }
  | { kind: "pdfTextEdit"; edit: PdfTextEdit }
  | { kind: "pdfTextInsert"; insert: PdfTextInsert }
  | { kind: "pdfImageOp"; op: PdfImageEdit };

export interface PatchDiagnostic {
  index: number;
  code: string;
  message: string;
}

export interface PatchRequest {
  sessionId: string;
  baseRevision: string;
  ops: DocumentPatchOp[];
  actor?: DocumentActor;
}

export interface PatchResult {
  revision: string;
  applied: number;
  diagnostics: PatchDiagnostic[];
  /** The mutated file — the request carries only sessionId, so the response
      reports it back for callers that need to attribute the change. */
  virtualPath: string;
}

export interface SaveCopyRequest {
  virtualPath: string;
  destinationVirtualPath: string;
  baseRevision: string;
  actor?: DocumentActor;
}

export interface SaveCopyResult {
  virtualPath: string;
  revision: string;
  size: number;
}

export type ConvertTarget = "docx" | "md" | "mdx";

export interface ConvertRequest {
  virtualPath: string;
  baseRevision: string;
  /** Output format — defaults to "docx" so existing callers stay unchanged. */
  target?: ConvertTarget;
  destinationVirtualPath?: string;
  actor?: DocumentActor;
  /** BCP-47 OCR language hints passed to the selected provider. */
  languageHints?: string[];
  /** Re-run after a `degraded` failure: write the output anyway. */
  acknowledgeDegraded?: boolean;
}

/** Per-page conversion outcome — mirrors upstream PageResult. */
export interface ConvertPageResult {
  /** 1-based page number */
  page: number;
  status: "ok" | "degraded" | "scanned" | "ocr";
  reason?: string;
  confidence?: number;
}

/** What `POST /documents/convert/plan` returns — destination preview + scan info. */
export interface ConvertPlanResult {
  destinationVirtualPath: string;
  target: ConvertTarget;
  sourceFormat: DocumentFormat;
  /** Planned sibling image folder (markdown targets only). */
  assetsVirtualPath?: string;
  pageCount: number;
  /** 1-based page numbers detected as scans (no usable text layer). */
  scannedPages: number[];
  ocr: { available: boolean; reason?: string; languages: string[] };
}

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface JobProgress {
  phase: "scan" | "ocr" | "convert" | "write" | "markdown";
  page: number;
  pageCount: number;
}

export interface JobResult {
  layout?: import("./pdf-preview-layout").PdfPreviewLayout;
  sourceRevision?: string;
  compositionWarnings?: { nodeId?: string; code: string; message: string }[];
  virtualPath?: string;
  revision?: string;
  size?: number;
  /** Every file the job created (the main output plus each extracted image). */
  createdPaths?: string[];
  /** Virtual path of the image assets folder (markdown targets, images only). */
  assetsVirtualPath?: string;
  pageCount?: number;
  pageResults?: ConvertPageResult[];
  scannedDocument?: boolean;
  warnings?: string[];
  /** OCR engine metadata when recognition ran, null otherwise. */
  ocr?: { provider: string; version: string } | null;
  /** Output written despite empty pages (acknowledgeDegraded re-run). */
  degraded?: boolean;
  /** Set once the Next route has recorded the history mutation for this job. */
  mutationRecorded?: boolean;
  /** PDFCN composition preview: cache key for GET /documents/preview/:key. */
  previewKey?: string;
  /** True when a preview result was served from the render cache. */
  cached?: boolean;
  /** Chart render artifact: cache key for GET /documents/charts/artifacts/:key. */
  chartArtifactKey?: string;
  /** Document export artifact: cache key for GET /documents/exports/:key. */
  exportArtifactKey?: string;
  /** Document export snapshots: cache key for GET /documents/exports/:key/snapshots. */
  exportSnapshotKey?: string;
  filename?: string;
  contentType?: string;
  /** Snapshot ids captured for charts embedded in a document export. */
  snapshotIds?: string[];
  /** Snapshot ids captured for chart nodes in a composition render. */
  chartSnapshotIds?: string[];
  snapshotId?: string;
  format?: string;
  width?: number;
  height?: number;
}

export interface JobInfo {
  jobId: string;
  kind: string;
  status: JobStatus;
  progress?: JobProgress;
  result?: JobResult;
  error?: { code: DocumentErrorCode; message: string; details?: Record<string, unknown> };
  createdAt: string;
}

export interface DocumentErrorPayload {
  code: DocumentErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

// ── DOCX editor model / save plan (Step 4) ─────────────────────────────────
//
// The vendored renderer works directly on the engine's parsed model. `blocks`,
// `sections`, `themeFonts` and `themeColors` are already plain JSON; `styles`
// and `numbering` are Maps upstream and ship here as entry arrays so the model
// crosses the worker → daemon → Next → iframe boundary with JSON.stringify.

/** Structural copy of the engine's `CommentInfo` (word/comments.xml entry). */
export interface DocxComment {
  id: string;
  author: string;
  initials?: string;
  /** ISO timestamp from w:date */
  date?: string;
  /** plain text, paragraphs joined with \n */
  text: string;
  /** Reply: the parent comment's w:id */
  parentId?: string;
  /** Resolved (w15:done) */
  done?: boolean;
  paraId?: string;
}

/** Read-only summary of the default header/footer (see docx-header-footer.ts). */
export interface DocxHeaderFooterInfo {
  header: string[];
  footer: string[];
  headerImages: number;
  footerImages: number;
  watermark: string | null;
  differentFirstPage: boolean;
  differentOddEven: boolean;
}

export type XlsxCellValue = string | number | boolean | null;

export interface XlsxCellModel {
  row: number;
  column: number;
  value: XlsxCellValue;
  formula?: string;
  styleIndex?: number;
}

export interface XlsxStyleModel {
  fontFamily?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  fontColor?: string;
  fillColor?: string;
  numberFormat?: string;
  horizontalAlignment?: string;
  verticalAlignment?: string;
  wrapText?: boolean;
  textRotation?: number;
  indent?: number;
  borderTop?: { style: string; color?: string };
  borderBottom?: { style: string; color?: string };
  borderLeft?: { style: string; color?: string };
  borderRight?: { style: string; color?: string };
}

export interface XlsxSheetModel {
  id: string;
  name: string;
  rowCount: number;
  columnCount: number;
  cells: XlsxCellModel[];
  merges: { startRow: number; startColumn: number; endRow: number; endColumn: number }[];
  rows: { row: number; height?: number; hidden: boolean }[];
  columnWidths: {
    startColumn: number;
    endColumn: number;
    width?: number;
    hidden: boolean;
  }[];
  hidden: boolean;
  showGridLines: boolean;
}

export interface XlsxDocumentModel {
  format: "xlsx";
  name: string;
  activeTab: number;
  styles: XlsxStyleModel[];
  sheets: XlsxSheetModel[];
  /** True when the safety cap prevented loading every used cell. */
  truncated: boolean;
}

export interface XlsxCellEdit {
  sheetId: string;
  row: number;
  column: number;
  writeValue: boolean;
  value: XlsxCellValue;
  formula?: string;
  style?: Record<string, unknown>;
  styleReset?: boolean;
}

export interface XlsxSheetPlan {
  renames: { sheetName: string; newName: string }[];
  additions: { sheetId: string; name: string; sourceSheetName?: string }[];
  removals: string[];
  hiddenChanges: { sheetName: string; hidden: boolean }[];
  orderChanged: boolean;
  order: string[];
}

export interface XlsxStructuralOps {
  sheetId: string;
  ops: (
    | {
        kind: "merge-cells" | "unmerge-cells";
        range: { startRow: number; endRow: number; startColumn: number; endColumn: number };
      }
    | {
        kind: "set-row-size" | "set-col-size";
        start: number;
        end: number;
        size: number | null;
      }
    | {
        kind: "set-rows-hidden" | "set-cols-hidden";
        start: number;
        end: number;
        hidden: boolean;
      }
  )[];
}

export interface XlsxSavePlan {
  edits: XlsxCellEdit[];
  structuralOps?: XlsxStructuralOps[];
  sheetPlan?: XlsxSheetPlan;
}

export interface XlsxLoadRequest {
  sessionId: string;
}

export interface XlsxSaveRequest {
  sessionId: string;
  baseRevision: string;
  plan: XlsxSavePlan;
  actor?: DocumentActor;
}

export interface XlsxSaveResult {
  revision: string;
  virtualPath: string;
}

export interface PptxRunModel {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  fontSize?: number;
  fontFamily?: string;
  color?: string;
}

export interface PptxParagraphModel {
  runs: PptxRunModel[];
  align?: "left" | "center" | "right" | "justify";
}

export interface PptxTextElementModel {
  id: string;
  groupId?: string;
  name?: string;
  type: "text" | "shape";
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  fill?: string;
  stroke?: string;
  paragraphs: PptxParagraphModel[];
}

export interface PptxSlideModel {
  index: number;
  width: number;
  height: number;
  background?: string;
  elements: PptxTextElementModel[];
  notes: string;
}

export interface PptxDocumentModel {
  format: "pptx";
  slides: PptxSlideModel[];
  truncated: boolean;
}

export interface PptxTextEdit {
  slideIndex: number;
  elementId: string;
  paragraphs: PptxParagraphModel[];
}

export interface PptxNotesEdit {
  slideIndex: number;
  text: string;
}

export interface PptxSavePlan {
  textEdits: PptxTextEdit[];
  notesEdits: PptxNotesEdit[];
}

export interface PptxLoadRequest {
  sessionId: string;
}

export interface PptxSaveRequest {
  sessionId: string;
  baseRevision: string;
  plan: PptxSavePlan;
  actor?: DocumentActor;
}

export interface PptxSaveResult {
  revision: string;
  virtualPath: string;
}

export interface DocxDocumentModel {
  format: "docx";
  /** engine `Block[]` — plain JSON objects (imageDataUrl is a data URL). */
  blocks: unknown[];
  /** engine `SectionInfo[]` from readSections(). */
  sections: unknown[];
  /** `styles` Map entries: [styleId, StyleInfo]. */
  styles: [string, unknown][];
  /** `numbering` Map entries: [numId, NumberingDef]. */
  numbering: [string, unknown][];
  themeFonts: unknown | null;
  themeColors: unknown | null;
  /** `fontTable` (word/fontTable.xml entries) — drives text-run font factors. */
  fontTable?: unknown[] | null;
  /** `docDefaults` (w:docDefaults display defaults) — list-numbering storage. */
  docDefaults?: unknown | null;
  /** Every comment in word/comments.xml (replies carry `parentId`). */
  comments?: DocxComment[];
  /** Default header/footer text for the frame's read-only panel. */
  headerFooter?: DocxHeaderFooterInfo;
  /** Count of images whose data URL exceeded the per-image cap and were
   *  replaced with a placeholder flag on the block (`imageOversized: true`). */
  oversizedImages: number;
}

/**
 * Structural copy of the vendored `SaveBlock` union
 * (src/vendor/genoffice/packages/docx-engine/src/patch.ts). The frame builds
 * real `SaveBlock[]` via the vendored `pmDocToSavePlan`; this shape is what
 * crosses the wire, so nested engine payloads (GeneratedBlock, NewImage,
 * NewChart) are typed `unknown` here but carry their verbatim JSON form.
 */
export type DocxSaveBlock = (
  | { kind: "original"; docxIndex: number }
  | { kind: "generated"; block: unknown }
  | {
      kind: "xml";
      xml: string;
      docxIndex?: number;
      replaceImage?: { base64: string; mime: "image/png" | "image/jpeg" | "image/gif" };
    }
  | { kind: "image"; image: unknown }
  | { kind: "chart"; chart: unknown; extentPx?: { w: number; h: number } }
) & {
  revision?: { kind: "ins" | "del"; author: string; date?: string; id?: string };
};

export interface DocxSavePlan {
  saveBlocks: DocxSaveBlock[];
  /**
   * Chart data edits from `pmDocToSavePlan().chartPatches`: each entry patches
   * a chart's own zip part (the body paragraph stays byte-identical). The
   * worker applies them into `options.partXml`.
   */
  chartPatches?: { partPath: string; patch: unknown }[];
  /** Optional engine `SaveOptions` subset (JSON-serializable fields only). */
  options?: Record<string, unknown>;
}

export interface DocxLoadRequest {
  sessionId: string;
}

export interface DocxSaveRequest {
  sessionId: string;
  baseRevision: string;
  plan: DocxSavePlan;
  actor?: DocumentActor;
}

export interface DocxSaveResult {
  revision: string;
  virtualPath: string;
}
