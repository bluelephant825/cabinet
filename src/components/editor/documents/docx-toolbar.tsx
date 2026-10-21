"use client";

/**
 * Compact Cabinet-native formatting toolbar for the DOCX editor frame.
 * Every command goes through docx-toolbar-commands.ts against the vendored
 * GenOffice schema — upstream's full Ribbon is App.tsx-coupled and was never
 * vendored.
 */
import type { Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { useEffect, useRef, useState } from "react";
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  BarChart3,
  Bold,
  Image as ImageIcon,
  Italic,
  Link,
  List,
  ListOrdered,
  MessageSquare,
  PenLine,
  Minus,
  Outdent,
  Indent,
  PanelTop,
  Redo2,
  Save,
  Search,
  SeparatorHorizontal,
  SlidersHorizontal,
  Strikethrough,
  Subscript,
  Superscript,
  Table,
  Trash2,
  Underline,
  Undo2,
} from "lucide-react";

import { useLocale } from "@/i18n/use-locale";
import { useLocalFonts } from "./use-local-fonts";
import { fontFamiliesFor } from "../../../vendor/genoffice/apps/docs/src/renderer/font-list";
import { HIGHLIGHT_CSS } from "../../../vendor/genoffice/apps/docs/src/renderer/editor/marks";
import {
  LINE_SPACING_OPTIONS,
  PARA_SPACING_PT_OPTIONS,
  applyDocumentStyle,
  applyParagraphAttrs,
  applyParagraphStyle,
  changeIndent,
  chartDataTablePmNodes,
  insertBreak,
  insertHorizontalRule,
  imageBlockJson,
  insertImageBlock,
  insertTable,
  lineSpacingPatch,
  paragraphSpacingPatch,
  setAlign,
  setLink,
  setTextStyle,
  tableAddColumnAfter,
  tableAddRowAfter,
  tableDeleteColumn,
  tableDeleteRow,
  tableDeleteTable,
  tableMergeCells,
  tableSplitCell,
  toggleList,
  toggleVertAlign,
  type AlignKey,
  type DocxFormatState,
  type ListKind,
  type ParagraphStyleKey,
  type StyleEntry,
} from "./docx-toolbar-commands";
import { readImageFile } from "./docx-image-file";
import { ChartEditor } from "@/components/charts/chart-editor";
import { createChartSpec } from "@/lib/charts/templates";
import { chartPresentation } from "@/lib/charts/presentation";
import { chartTableRows } from "@/lib/charts/table";
import type { ChartInput } from "@/lib/charts/types";
import {
  DocxChartInsertError,
  docxChartAvailableWidth,
  nextDocxChartAttempt,
  runDocxChartInsert,
  type DocxChartAttempt,
  type DocxChartSection,
} from "./docx-chart-insert";

const FONT_SIZES_PT = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 72];

function docxIndexAtAnchor(doc: PmNode, pos: number): number | null {
  let containing: number | null = null;
  let prior: number | null = null;
  let next: number | null = null;
  doc.forEach((node, offset) => {
    const idx = typeof node.attrs?.docxIndex === "number" ? node.attrs.docxIndex as number : null;
    if (offset + node.nodeSize <= pos) {
      if (idx != null) prior = idx;
    } else if (offset <= pos) {
      if (idx != null) containing = idx;
    } else if (next == null && idx != null) {
      next = idx;
    }
  });
  return containing ?? prior ?? next;
}

type UpstreamLang = Parameters<typeof fontFamiliesFor>[0];
function upstreamLang(locale: string | undefined): UpstreamLang {
  switch (locale) {
    case "zh-CN":
      return "zh" as UpstreamLang;
    case "zh-TW":
      return "zh-TW" as UpstreamLang;
    case "ja":
      return "ja" as UpstreamLang;
    case "ko":
      return "ko" as UpstreamLang;
    default:
      return "en" as UpstreamLang;
  }
}

function ToolButton({
  testId,
  title,
  pressed,
  disabled,
  onClick,
  children,
}: {
  testId: string;
  title: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      className={`doc-frame-btn${pressed ? " active" : ""}`}
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function DocxToolbar({
  editor,
  readOnly,
  formatState,
  onSave,
  dirty,
  saving,
  allocateNumId,
  installedFonts,
  findOpen,
  onToggleFind,
  commentsOpen,
  commentCount,
  onToggleComments,
  changesOpen,
  onToggleChanges,
  hfOpen,
  onToggleHeaderFooter,
  tableOpen,
  onToggleTable,
  styleEntries,
  virtualPath,
  sections,
}: {
  editor: Editor | null;
  readOnly: boolean;
  formatState: DocxFormatState | null;
  onSave: () => void;
  dirty: boolean;
  saving: boolean;
  allocateNumId: (kind: ListKind) => string | null;
  /** Daemon fonts/list inventory; empty → Local Font Access fallback. */
  installedFonts?: readonly string[];
  findOpen?: boolean;
  onToggleFind?: () => void;
  commentsOpen?: boolean;
  commentCount?: number;
  onToggleComments?: () => void;
  changesOpen?: boolean;
  onToggleChanges?: () => void;
  hfOpen?: boolean;
  onToggleHeaderFooter?: () => void;
  tableOpen?: boolean;
  onToggleTable?: () => void;
  /** Gallery paragraph styles of the document (listParagraphStyles). */
  styleEntries?: readonly StyleEntry[];
  virtualPath?: string;
  sections?: readonly DocxChartSection[];
}) {
  const { t, locale } = useLocale();
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const [chartDraft, setChartDraft] = useState<ChartInput | null>(null);
  const [chartBusy, setChartBusy] = useState(false);
  const [chartTable, setChartTable] = useState(false);
  const chartAnchorRef = useRef<{ at: number; doc: unknown; docxIndex: number | null } | null>(null);
  const chartAttemptRef = useRef<DocxChartAttempt | null>(null);
  const chartAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      chartAbortRef.current?.abort();
      chartAttemptRef.current = null;
      chartAnchorRef.current = null;
    },
    [editor, virtualPath],
  );
  const fs = formatState;
  const disabled = readOnly || !editor;
  const act = (fn: (e: Editor) => boolean | void) => () => {
    if (editor) fn(editor);
  };

  const alignLabels: Record<AlignKey, string> = {
    left: t("docxEditor:tbAlignLeft"),
    center: t("docxEditor:tbAlignCenter"),
    right: t("docxEditor:tbAlignRight"),
    justify: t("docxEditor:tbAlignJustify"),
  };
  const fonts = fontFamiliesFor(upstreamLang(locale));
  const fontOptions = fs?.font && !fonts.includes(fs.font) ? [fs.font, ...fonts] : fonts;
  const local = useLocalFonts();
  // Daemon inventory preferred; queryLocalFonts is the fallback (loaded on the
  // select's first interaction — the API needs user activation).
  const installed = (installedFonts?.length ? installedFonts : local.families).filter(
    (f) => !fonts.includes(f) && f !== fs?.font,
  );
  const loadLocalFonts = () => {
    if (!installedFonts?.length) local.load();
  };
  const sizePt = fs?.sizeHalfPoints ? fs.sizeHalfPoints / 2 : null;
  const sizeOptions =
    sizePt != null && !FONT_SIZES_PT.includes(sizePt)
      ? [sizePt, ...FONT_SIZES_PT]
      : FONT_SIZES_PT;

  const pickImage = async (file: File | undefined) => {
    if (!editor || !file) return;
    const res = await readImageFile(file);
    if (!res.ok) {
      window.alert(
        t(res.reason === "size" ? "docxEditor:tbImageTooLarge" : "docxEditor:tbImageUnsupported"),
      );
      return;
    }
    insertImageBlock(editor, res.dataUrl, res, res.altText);
  };

  const promptLink = () => {
    if (!editor) return;
    const next = window.prompt(t("docxEditor:tbLinkPrompt"), fs?.linkHref ?? "https://");
    if (next == null) return;
    const href = next.trim();
    setLink(editor, href === "" ? null : href);
  };

  const openChartInsert = () => {
    if (!editor || !virtualPath) return;
    const { doc, selection } = editor.state;
    const at = selection.$from.depth >= 1 ? selection.$from.after(1) : doc.content.size;
    chartAnchorRef.current = { at, doc, docxIndex: docxIndexAtAnchor(doc, at) };
    setChartDraft((draft) => draft ?? (createChartSpec("bar") as ChartInput));
  };

  const applyChartInsert = async (input: ChartInput) => {
    if (!editor || !virtualPath || chartBusy) return;
    const ed = editor;
    const docPath = virtualPath;
    let anchor = chartAnchorRef.current;
    if (!anchor || anchor.doc !== ed.state.doc) {
      const { doc, selection } = ed.state;
      const at = selection.$from.depth >= 1 ? selection.$from.after(1) : doc.content.size;
      anchor = { at, doc, docxIndex: docxIndexAtAnchor(doc, at) };
      chartAnchorRef.current = anchor;
    }
    const captured = anchor;
    setChartBusy(true);
    const controller = new AbortController();
    chartAbortRef.current = controller;
    const attempt = nextDocxChartAttempt(
      chartAttemptRef.current,
      input,
      docPath,
      docxChartAvailableWidth(sections, captured.docxIndex),
    );
    chartAttemptRef.current = attempt;
    try {
      const availableWidth = docxChartAvailableWidth(sections, captured.docxIndex);
      await runDocxChartInsert({
        input,
        documentPath: docPath,
        availableWidth,
        signal: controller.signal,
        attempt,
        onLateAsset: (assetPath) => {
          window.alert(t("docxEditor:tbChartAssetSaved", { path: assetPath }));
        },
        isCurrent: () =>
          !controller.signal.aborted
          && chartAbortRef.current === controller
          && ed.state.doc === captured.doc,
        buildNodes: (prepared) => {
          const presentation = chartPresentation(prepared.snapshot.chart);
          let binary = "";
          for (let offset = 0; offset < prepared.bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...prepared.bytes.subarray(offset, offset + 0x8000));
          }
          const node = imageBlockJson(
            `data:image/png;base64,${btoa(binary)}`,
            { widthPx: prepared.width, heightPx: prepared.height },
            presentation.altText,
          );
          if (!node) {
            throw new DocxChartInsertError("Could not build the chart image block", {
              assetPath: prepared.assetPath,
              createdPath: prepared.createdPath,
            });
          }
          const content: Record<string, unknown>[] = [node];
          if (presentation.caption) {
            content.push({
              type: "docParagraph",
              content: [{ type: "text", text: presentation.caption }],
            });
          }
          if (chartTable) {
            content.push(...chartDataTablePmNodes(chartTableRows(prepared.snapshot.chart)));
          }
          if (captured.at >= ed.state.doc.content.size) content.push({ type: "docParagraph" });
          return content;
        },
        apply: (_prepared, nodes) => {
          const ok = ed.chain().focus().insertContentAt(captured.at, nodes).run();
          if (!ok) {
            throw new DocxChartInsertError("Chart insertion into the document failed");
          }
        },
      });
      if (!controller.signal.aborted && chartAbortRef.current === controller) {
        setChartDraft(null);
        chartAttemptRef.current = null;
        chartAnchorRef.current = null;
      }
    } catch (err) {
      const assetPath = (err instanceof DocxChartInsertError
        ? err.assetPath ?? err.createdPath
        : undefined) ?? attempt.assetPath;
      const message = err instanceof Error ? err.message : t("docxEditor:tbChartInsertFailed");
      if (controller.signal.aborted) {
        if (assetPath) window.alert(t("docxEditor:tbChartAssetSaved", { path: assetPath }));
      } else if (chartAbortRef.current === controller) {
        setChartDraft(input);
        window.alert(
          assetPath
            ? `${message}. ${t("docxEditor:tbChartAssetSaved", { path: assetPath })}`
            : message,
        );
      }
    } finally {
      if (chartAbortRef.current === controller) {
        setChartBusy(false);
        chartAbortRef.current = null;
      }
    }
  };

  return (
    <div className="doc-frame-toolbar" data-testid="docx-toolbar">
      <div className="doc-frame-group">
        <ToolButton
          testId="docx-tb-find"
          title={t("docxEditor:tbFind")}
          pressed={findOpen}
          disabled={!editor}
          onClick={() => onToggleFind?.()}
        >
          <Search size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-comments"
          title={t("docxEditor:tbComments")}
          pressed={commentsOpen}
          disabled={!editor}
          onClick={() => onToggleComments?.()}
        >
          <MessageSquare size={14} />
          {commentCount ? <span data-testid="docx-tb-comments-count">{commentCount}</span> : null}
        </ToolButton>
        <ToolButton
          testId="docx-tb-changes"
          title={t("docxEditor:tbChanges")}
          pressed={changesOpen}
          disabled={!editor}
          onClick={() => onToggleChanges?.()}
        >
          <PenLine size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-headers-footers"
          title={t("docxEditor:tbHeadersFooters")}
          pressed={hfOpen}
          disabled={!editor}
          onClick={() => onToggleHeaderFooter?.()}
        >
          <PanelTop size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-undo"
          title={t("docxEditor:tbUndo")}
          disabled={disabled || !fs?.canUndo}
          onClick={act((e) => e.chain().focus().undo().run())}
        >
          <Undo2 size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-redo"
          title={t("docxEditor:tbRedo")}
          disabled={disabled || !fs?.canRedo}
          onClick={act((e) => e.chain().focus().redo().run())}
        >
          <Redo2 size={14} />
        </ToolButton>
      </div>
      <span className="doc-frame-sep" />
      <div className="doc-frame-group">
        <select
          data-testid="docx-tb-style"
          className="doc-frame-select"
          title={t("docxEditor:tbStyle")}
          aria-label={t("docxEditor:tbStyle")}
          disabled={disabled}
          value={fs?.paragraphStyle ?? "p"}
          onMouseDown={(e) => e.stopPropagation()}
          onChange={(e) => {
            if (editor) applyParagraphStyle(editor, e.target.value as ParagraphStyleKey);
          }}
        >
          <option value="p">{t("docxEditor:tbStyleNormal")}</option>
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <option key={n} value={`h${n}`}>
              {t("docxEditor:tbStyleHeading", { level: n })}
            </option>
          ))}
        </select>
        {styleEntries && styleEntries.length > 0 ? (
          <select
            data-testid="docx-tb-styles-gallery"
            className="doc-frame-select"
            title={t("docxEditor:tbStylesGallery")}
            aria-label={t("docxEditor:tbStylesGallery")}
            disabled={disabled}
            value={fs?.styleId ?? styleEntries.find((st) => st.isDefault)?.styleId ?? ""}
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => {
              const entry = styleEntries.find((st) => st.styleId === e.target.value);
              if (editor && entry) applyDocumentStyle(editor, entry);
            }}
          >
            {fs?.styleId && !styleEntries.some((st) => st.styleId === fs.styleId) ? (
              <option value={fs.styleId}>{fs.styleId}</option>
            ) : null}
            {styleEntries.map((st) => (
              <option key={st.styleId} value={st.styleId}>
                {st.name}
              </option>
            ))}
          </select>
        ) : null}
        <select
          data-testid="docx-tb-font"
          className="doc-frame-select"
          title={t("docxEditor:tbFont")}
          aria-label={t("docxEditor:tbFont")}
          disabled={disabled}
          value={fs?.font ?? ""}
          onMouseDown={(e) => {
            e.stopPropagation();
            loadLocalFonts();
          }}
          onFocus={loadLocalFonts}
          onChange={(e) => {
            if (editor) setTextStyle(editor, { font: e.target.value || null });
          }}
        >
          <option value="">{t("docxEditor:tbFontDefault")}</option>
          {fontOptions.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
          {installed.length > 0 && (
            <optgroup label={t("docxEditor:tbInstalledFonts")}>
              {installed.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <select
          data-testid="docx-tb-size"
          className="doc-frame-select doc-frame-select-narrow"
          title={t("docxEditor:tbSize")}
          aria-label={t("docxEditor:tbSize")}
          disabled={disabled}
          value={sizePt != null ? String(sizePt) : ""}
          onChange={(e) => {
            if (!editor) return;
            const pt = Number(e.target.value);
            if (pt > 0) setTextStyle(editor, { sizeHalfPoints: Math.round(pt * 2) });
          }}
        >
          <option value="">–</option>
          {sizeOptions.map((pt) => (
            <option key={pt} value={String(pt)}>
              {pt}
            </option>
          ))}
        </select>
      </div>
      <span className="doc-frame-sep" />
      <div className="doc-frame-group">
        <ToolButton
          testId="docx-tb-bold"
          title={t("docxEditor:tbBold")}
          pressed={fs?.bold}
          disabled={disabled}
          onClick={act((e) => e.chain().focus().toggleMark("bold").run())}
        >
          <Bold size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-italic"
          title={t("docxEditor:tbItalic")}
          pressed={fs?.italic}
          disabled={disabled}
          onClick={act((e) => e.chain().focus().toggleMark("italic").run())}
        >
          <Italic size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-underline"
          title={t("docxEditor:tbUnderline")}
          pressed={fs?.underline}
          disabled={disabled}
          onClick={act((e) => e.chain().focus().toggleMark("underline").run())}
        >
          <Underline size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-strike"
          title={t("docxEditor:tbStrike")}
          pressed={fs?.strike}
          disabled={disabled}
          onClick={act((e) => e.chain().focus().toggleMark("strike").run())}
        >
          <Strikethrough size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-superscript"
          title={t("docxEditor:tbSuperscript")}
          pressed={fs?.vertAlign === "superscript"}
          disabled={disabled}
          onClick={act((e) => toggleVertAlign(e, "superscript"))}
        >
          <Superscript size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-subscript"
          title={t("docxEditor:tbSubscript")}
          pressed={fs?.vertAlign === "subscript"}
          disabled={disabled}
          onClick={act((e) => toggleVertAlign(e, "subscript"))}
        >
          <Subscript size={14} />
        </ToolButton>
        <input
          type="color"
          data-testid="docx-tb-color"
          className="doc-frame-color"
          title={t("docxEditor:tbColor")}
          aria-label={t("docxEditor:tbColor")}
          disabled={disabled}
          value={`#${(fs?.color ?? "000000").toLowerCase()}`}
          onMouseDown={(e) => e.stopPropagation()}
          onChange={(e) => {
            if (editor) setTextStyle(editor, { color: e.target.value.slice(1).toUpperCase() });
          }}
        />
        <ToolButton
          testId="docx-tb-color-clear"
          title={t("docxEditor:tbColorClear")}
          disabled={disabled || !fs?.color}
          onClick={act((e) => setTextStyle(e, { color: null }))}
        >
          ×
        </ToolButton>
        <select
          data-testid="docx-tb-highlight"
          className="doc-frame-select doc-frame-select-narrow"
          title={t("docxEditor:tbHighlight")}
          aria-label={t("docxEditor:tbHighlight")}
          disabled={disabled}
          value={fs?.highlight ?? ""}
          onChange={(e) => {
            if (editor) setTextStyle(editor, { highlight: e.target.value || null });
          }}
        >
          <option value="">{t("docxEditor:tbHighlightNone")}</option>
          {Object.keys(HIGHLIGHT_CSS).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <span className="doc-frame-sep" />
      <div className="doc-frame-group">
        {(["left", "center", "right", "justify"] as AlignKey[]).map((a) => {
          const icons = {
            left: AlignLeft,
            center: AlignCenter,
            right: AlignRight,
            justify: AlignJustify,
          } as const;
          const Icon = icons[a];
          return (
            <ToolButton
              key={a}
              testId={`docx-tb-align-${a}`}
              title={alignLabels[a]}
              pressed={fs?.align === a}
              disabled={disabled}
              onClick={act((e) => setAlign(e, a))}
            >
              <Icon size={14} />
            </ToolButton>
          );
        })}
      </div>
      <span className="doc-frame-sep" />
      <div className="doc-frame-group">
        <select
          data-testid="docx-tb-line-spacing"
          className="doc-frame-select doc-frame-select-narrow"
          title={t("docxEditor:tbLineSpacing")}
          aria-label={t("docxEditor:tbLineSpacing")}
          disabled={disabled}
          value={fs?.lineSpacing != null ? String(fs.lineSpacing) : ""}
          onChange={(e) => {
            const mult = Number(e.target.value);
            if (editor && mult > 0) applyParagraphAttrs(editor, lineSpacingPatch(mult));
          }}
        >
          <option value="">–</option>
          {(fs?.lineSpacing != null && !LINE_SPACING_OPTIONS.some((m) => m === fs.lineSpacing)
            ? [fs.lineSpacing, ...LINE_SPACING_OPTIONS]
            : LINE_SPACING_OPTIONS
          ).map((m) => (
            <option key={m} value={String(m)}>
              {m}
            </option>
          ))}
        </select>
        {(["before", "after"] as const).map((which) => {
          const current = which === "before" ? fs?.spaceBeforePt : fs?.spaceAfterPt;
          const label = t(which === "before" ? "docxEditor:tbSpaceBefore" : "docxEditor:tbSpaceAfter");
          return (
            <select
              key={which}
              data-testid={`docx-tb-space-${which}`}
              className="doc-frame-select doc-frame-select-narrow"
              title={label}
              aria-label={label}
              disabled={disabled}
              value={current != null ? String(current) : ""}
              onChange={(e) => {
                if (e.target.value === "") return;
                if (editor) applyParagraphAttrs(editor, paragraphSpacingPatch(which, Number(e.target.value)));
              }}
            >
              <option value="">{which === "before" ? "↑" : "↓"}</option>
              {(current != null && !PARA_SPACING_PT_OPTIONS.some((v) => v === current)
                ? [current, ...PARA_SPACING_PT_OPTIONS]
                : PARA_SPACING_PT_OPTIONS
              ).map((pt) => (
                <option key={pt} value={String(pt)}>
                  {pt}
                </option>
              ))}
            </select>
          );
        })}
      </div>
      <span className="doc-frame-sep" />
      <div className="doc-frame-group">
        <ToolButton
          testId="docx-tb-bullets"
          title={t("docxEditor:tbBullets")}
          pressed={fs?.listKind === "bullet"}
          disabled={disabled}
          onClick={act((e) => toggleList(e, "bullet", allocateNumId))}
        >
          <List size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-numbering"
          title={t("docxEditor:tbNumbering")}
          pressed={fs?.listKind === "ordered"}
          disabled={disabled}
          onClick={act((e) => toggleList(e, "ordered", allocateNumId))}
        >
          <ListOrdered size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-outdent"
          title={t("docxEditor:tbOutdent")}
          disabled={disabled}
          onClick={act((e) => changeIndent(e, -1))}
        >
          <Outdent size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-indent"
          title={t("docxEditor:tbIndent")}
          disabled={disabled}
          onClick={act((e) => changeIndent(e, 1))}
        >
          <Indent size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-link"
          title={t("docxEditor:tbLink")}
          pressed={fs?.linkHref != null}
          disabled={disabled}
          onClick={promptLink}
        >
          <Link size={14} />
        </ToolButton>
      </div>
      <span className="doc-frame-sep" />
      <div className="doc-frame-group">
        <ToolButton
          testId="docx-tb-page-break"
          title={t("docxEditor:tbPageBreak")}
          disabled={disabled}
          onClick={act(insertBreak)}
        >
          <SeparatorHorizontal size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-hr"
          title={t("docxEditor:tbHorizontalRule")}
          disabled={disabled}
          onClick={act(insertHorizontalRule)}
        >
          <Minus size={14} />
        </ToolButton>
        <ToolButton
          testId="docx-tb-image"
          title={t("docxEditor:tbInsertImage")}
          disabled={disabled}
          onClick={() => imageInputRef.current?.click()}
        >
          <ImageIcon size={14} />
        </ToolButton>
        <input
          ref={imageInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif"
          data-testid="docx-tb-image-input"
          hidden
          onChange={(e) => {
            void pickImage(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        {virtualPath ? (
          <ToolButton
            testId="docx-tb-chart"
            title={t("docxEditor:tbInsertChart")}
            disabled={disabled || chartBusy}
            onClick={openChartInsert}
          >
            <BarChart3 size={14} />
          </ToolButton>
        ) : null}
        <ToolButton
          testId="docx-tb-table-insert"
          title={t("docxEditor:tbInsertTable")}
          disabled={disabled}
          onClick={act((e) => insertTable(e, 3, 3))}
        >
          <Table size={14} />
        </ToolButton>
        {fs?.inTable ? (
          <>
            <ToolButton
              testId="docx-tb-table-props"
              title={t("docxEditor:tbTableProperties")}
              pressed={tableOpen}
              disabled={!editor}
              onClick={() => onToggleTable?.()}
            >
              <SlidersHorizontal size={14} />
            </ToolButton>
            <ToolButton
              testId="docx-tb-table-row-add"
              title={t("docxEditor:tbAddRow")}
              disabled={disabled}
              onClick={act(tableAddRowAfter)}
            >
              +{t("docxEditor:tbRow")}
            </ToolButton>
            <ToolButton
              testId="docx-tb-table-col-add"
              title={t("docxEditor:tbAddCol")}
              disabled={disabled}
              onClick={act(tableAddColumnAfter)}
            >
              +{t("docxEditor:tbCol")}
            </ToolButton>
            <ToolButton
              testId="docx-tb-table-row-del"
              title={t("docxEditor:tbDeleteRow")}
              disabled={disabled}
              onClick={act(tableDeleteRow)}
            >
              −{t("docxEditor:tbRow")}
            </ToolButton>
            <ToolButton
              testId="docx-tb-table-col-del"
              title={t("docxEditor:tbDeleteCol")}
              disabled={disabled}
              onClick={act(tableDeleteColumn)}
            >
              −{t("docxEditor:tbCol")}
            </ToolButton>
            <ToolButton
              testId="docx-tb-table-merge"
              title={t("docxEditor:tbMergeCells")}
              disabled={disabled || !fs.canMergeCells}
              onClick={act(tableMergeCells)}
            >
              ⇄
            </ToolButton>
            <ToolButton
              testId="docx-tb-table-split"
              title={t("docxEditor:tbSplitCell")}
              disabled={disabled || !fs.canSplitCell}
              onClick={act(tableSplitCell)}
            >
              ⇅
            </ToolButton>
            <ToolButton
              testId="docx-tb-table-delete"
              title={t("docxEditor:tbDeleteTable")}
              disabled={disabled}
              onClick={act(tableDeleteTable)}
            >
              <Trash2 size={14} />
            </ToolButton>
          </>
        ) : null}
      </div>
      <div className="doc-frame-group doc-frame-save">
        <button
          type="button"
          data-testid="docx-tb-save"
          className="doc-frame-btn doc-frame-save-btn"
          title={t("docxEditor:tbSave")}
          disabled={saving || readOnly}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onSave}
        >
          <Save size={14} />
          {saving ? t("docxEditor:saving") : t("docxEditor:tbSave")}
          {dirty ? <span className="doc-frame-dirty" aria-hidden="true" /> : null}
        </button>
      </div>
      {chartDraft ? (
        <div className="doc-frame-chart-dialog" data-testid="docx-tb-chart-dialog">
          <ChartEditor
            value={chartDraft}
            documentPath={virtualPath}
            onApply={(value) => void applyChartInsert(value)}
            onCancel={() => {
              chartAbortRef.current?.abort();
              setChartDraft(null);
              chartAttemptRef.current = null;
              chartAnchorRef.current = null;
            }}
          />
          <label className="doc-frame-chart-table-option" data-testid="docx-tb-chart-table-option">
            <input
              type="checkbox"
              checked={chartTable}
              disabled={chartBusy}
              onChange={(e) => setChartTable(e.target.checked)}
            />
            {t("docxEditor:tbChartIncludeDataTable")}
          </label>
        </div>
      ) : null}
    </div>
  );
}

