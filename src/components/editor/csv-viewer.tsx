"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code2, Save, Download, Sparkles } from "lucide-react";
import { ViewerToolbar } from "@/components/layout/viewer-toolbar";
import { ViewerLayout } from "@/components/layout/viewer-layout";
import { ToolbarButton } from "@/components/layout/toolbar-button";
import { useLocale } from "@/i18n/use-locale";
import { useStore } from "zustand";
import { csvAssetUrl } from "@/lib/csv/document";
import {
  computeVirtualRows,
  CSV_OVERSCAN_ROWS,
  CSV_ROW_HEIGHT,
} from "@/lib/csv/virtual-rows";
import { getCsvDocument } from "@/stores/csv-documents";
import { useCabinetsStore } from "@/stores/cabinets-store";
import { useAnalysisStore } from "@/stores/analysis-store";

interface CsvViewerProps {
  path: string;
  title: string;
}

interface CsvDataRowProps {
  row: string[];
  dataRowIndex: number; // 0-based index in dataRows (actual CSV row = dataRowIndex + 1)
  colCount: number;
  editingCol: number | null;
  deleteLabel: string;
  onStartEdit: (r: number, c: number) => void;
  onUpdateCell: (r: number, c: number, value: string) => void;
  onStopEdit: () => void;
  onMoveEdit: (r: number, c: number) => void;
  onDeleteRow: (r: number) => void;
}

const CsvDataRow = memo(function CsvDataRow({
  row,
  dataRowIndex,
  colCount,
  editingCol,
  deleteLabel,
  onStartEdit,
  onUpdateCell,
  onStopEdit,
  onMoveEdit,
  onDeleteRow,
}: CsvDataRowProps) {
  const r = dataRowIndex + 1; // actual row index (0 is header)
  return (
    <tr
      aria-rowindex={r + 1}
      data-row-index={r}
      style={{ height: CSV_ROW_HEIGHT }}
      className="hover:bg-accent/30 transition-colors group"
    >
      <td className="border border-border px-1 py-1 text-center text-[10px] text-muted-foreground/50 w-10">
        <span className="group-hover:hidden">{dataRowIndex + 1}</span>
        <button
          type="button"
          className="hidden group-hover:inline focus-visible:inline text-red-400 hover:text-red-300 text-[10px] focus-visible:outline"
          onClick={() => onDeleteRow(r)}
          title={deleteLabel}
          aria-label={deleteLabel}
        >
          ×
        </button>
      </td>
      {Array.from({ length: colCount }, (_, c) => {
        const value = row[c] ?? "";
        const isEditing = editingCol === c;
        return (
          <td
            key={c}
            className="border border-border px-3 py-1.5 max-w-[320px] truncate"
          >
            {isEditing ? (
              <input
                autoFocus
                className="w-full bg-transparent outline-none"
                value={value}
                onChange={(e) => onUpdateCell(r, c, e.target.value)}
                onBlur={onStopEdit}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    onStopEdit();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    onMoveEdit(r + 1, c);
                  } else if (e.key === "Tab") {
                    e.preventDefault();
                    if (e.shiftKey) {
                      if (c > 0) onMoveEdit(r, c - 1);
                      else if (r > 1) onMoveEdit(r - 1, Math.max(0, colCount - 1));
                    } else {
                      onMoveEdit(
                        c + 1 >= colCount ? r + 1 : r,
                        c + 1 >= colCount ? 0 : c + 1
                      );
                    }
                  }
                }}
              />
            ) : (
              <span
                className="block w-full cursor-text truncate"
                tabIndex={-1}
                onDoubleClick={() => onStartEdit(r, c)}
              >
                {value || "\u00A0"}
              </span>
            )}
          </td>
        );
      })}
    </tr>
  );
});

export function CsvViewer({ path }: CsvViewerProps) {
  const { t } = useLocale();
  const openWithDataset = useAnalysisStore((s) => s.openWithDataset);
  const cabinet = useCabinetsStore((state) => state.activeCabinet);
  const cabinetLoaded = useCabinetsStore((state) => state.loaded);
  const document = useMemo(() => getCsvDocument(path, cabinet), [path, cabinet]);
  const {
    rows,
    rawText,
    sourceMode,
    dirty,
    saveStatus,
    loadStatus,
    updateCell,
    updateSource,
    addRow,
    addColumn,
    deleteRow,
    toggleSource,
    save: handleSave,
  } = useStore(document);
  const [editCell, setEditCell] = useState<{ r: number; c: number } | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const scrollRafRef = useRef<number | null>(null);

  const saving = saveStatus === "saving";
  const ready = cabinetLoaded && loadStatus === "ready";
  const csvUrl = csvAssetUrl(path);

  useEffect(() => {
    if (!cabinetLoaded) {
      void useCabinetsStore.getState().load().then(() => {
        if (!useCabinetsStore.getState().loaded) document.setState({ loadStatus: "error" });
      });
      return;
    }
    void document.getState().load();
    return () => {
      void document.getState().close();
    };
  }, [document, cabinetLoaded]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || sourceMode || !ready) return;
    const measure = () => {
      const h = el.clientHeight;
      if (h > 0) setViewportHeight(h);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [sourceMode, ready]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop(nextTop);
    });
  }, []);

  const headers = useMemo(() => rows[0] ?? [], [rows]);
  const dataRowCount = Math.max(0, rows.length - 1);
  const colCount = headers.length;

  const virtualWindow = useMemo(
    () =>
      computeVirtualRows(
        dataRowCount,
        scrollTop,
        viewportHeight,
        CSV_ROW_HEIGHT,
        CSV_OVERSCAN_ROWS
      ),
    [dataRowCount, scrollTop, viewportHeight]
  );

  const handleStartEdit = useCallback((r: number, c: number) => {
    setEditCell({ r, c });
  }, []);

  const handleStopEdit = useCallback(() => {
    setEditCell(null);
  }, []);

  const handleMoveEdit = useCallback(
    (nextR: number, nextC: number) => {
      const totalRows = document.getState().rows.length;
      if (nextR < 0 || nextR >= totalRows) {
        setEditCell(null);
        return;
      }
      setEditCell({ r: nextR, c: nextC });
      const el = scrollContainerRef.current;
      if (el && nextR > 0) {
        const targetTop = (nextR - 1) * CSV_ROW_HEIGHT;
        const targetBottom = targetTop + CSV_ROW_HEIGHT;
        const headerOffset = CSV_ROW_HEIGHT;
        if (targetTop < el.scrollTop) {
          el.scrollTop = targetTop;
          setScrollTop(targetTop);
        } else if (targetBottom + headerOffset > el.scrollTop + el.clientHeight) {
          const nextScroll = Math.max(0, targetBottom + headerOffset - el.clientHeight);
          el.scrollTop = nextScroll;
          setScrollTop(nextScroll);
        }
      }
    },
    [document]
  );

  const handleDeleteRow = useCallback(
    (r: number) => {
      deleteRow(r);
      setEditCell((prev) => {
        if (!prev) return null;
        if (prev.r === r) return null;
        if (prev.r > r) return { r: prev.r - 1, c: prev.c };
        return prev;
      });
      requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container) return;
        const targetRow = Math.max(1, Math.min(r, document.getState().rows.length - 1));
        const btn = container.querySelector<HTMLElement>(
          `tr[data-row-index="${targetRow}"] button`
        );
        btn?.focus({ preventScroll: true });
      });
    },
    [deleteRow, document]
  );

  const deleteRowLabel = t("csvViewer:deleteRow");
  const visibleDataRows = useMemo(() => {
    const out: { row: string[]; dataRowIndex: number }[] = [];
    for (let di = virtualWindow.startIndex; di < virtualWindow.endIndex; di++) {
      const row = rows[di + 1];
      if (row) out.push({ row, dataRowIndex: di });
    }
    return out;
  }, [rows, virtualWindow.startIndex, virtualWindow.endIndex]);

  return (
    <ViewerLayout
      toolbar={
        <ViewerToolbar
          path={path}
          badge={`CSV${rows.length > 0 ? ` (${t("csvViewer:rowCount", { count: rows.length - 1 })})` : ""}`}
        >
          {dirty && (
            <ToolbarButton
              icon={Save}
              label={
                saving
                  ? t("common:states.saving")
                  : saveStatus === "error"
                    ? t("csvViewer:retry")
                    : t("common:actions.save")
              }
              disabled={saving}
              onClick={handleSave}
            />
          )}
          <ToolbarButton
            icon={Sparkles}
            label={t("csvViewer:analyze")}
            disabled={!ready}
            onClick={() => openWithDataset(path)}
          />
          <ToolbarButton
            icon={Code2}
            label={sourceMode ? t("csvViewer:table") : t("csvViewer:source")}
            disabled={!ready}
            active={sourceMode}
            onClick={toggleSource}
          />
          <ToolbarButton
            icon={Download}
            label={t("csvViewer:downloadCsv")}
            iconOnly
            onClick={() => window.open(csvUrl, "_blank")}
          />
        </ViewerToolbar>
      }
    >
      <div className="px-4 py-1 text-xs text-muted-foreground" role="status" aria-live="polite">
        {saveStatus === "error"
          ? t("csvViewer:saveFailed")
          : saving
            ? t("common:states.saving")
            : dirty
              ? t("csvViewer:unsaved")
              : saveStatus === "saved"
                ? t("common:states.saved")
                : null}
      </div>
      {!ready ? (
        <div className="p-6" role={loadStatus === "error" ? "alert" : "status"}>
          {loadStatus === "error" ? t("csvViewer:loadFailed") : t("common:states.loading")}
          {loadStatus === "error" && (
            <button
              type="button"
              className="ms-3 underline focus-visible:outline"
              onClick={() => {
                if (!cabinetLoaded) void useCabinetsStore.getState().load(true);
                else void document.getState().load();
              }}
            >
              {t("csvViewer:retry")}
            </button>
          )}
        </div>
      ) : sourceMode ? (
        <div className="flex-1 overflow-y-auto p-4">
          <textarea
            value={rawText}
            aria-label={t("csvViewer:source")}
            onChange={(e) => updateSource(e.target.value)}
            className="w-full h-full min-h-[calc(100vh-12rem)] bg-transparent font-mono text-[13px] leading-relaxed resize-none focus:outline-none"
            spellCheck={false}
          />
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="flex-1 overflow-auto"
        >
          <table
            role="grid"
            aria-rowcount={dataRowCount + 1}
            aria-colcount={colCount + 1}
            className="w-full border-collapse text-[13px] table-fixed"
          >
            <colgroup>
              <col style={{ width: 40 }} />
              {headers.map((_, c) => (
                <col key={c} style={{ width: 150, minWidth: 100 }} />
              ))}
            </colgroup>
            <thead className="sticky top-0 z-10">
              <tr aria-rowindex={1} className="bg-muted/80 backdrop-blur-sm">
                <th className="border border-border px-1 py-1 text-center text-[10px] text-muted-foreground w-10">
                  #
                </th>
                {headers.map((header, c) => (
                  <th
                    key={c}
                    className="border border-border px-3 py-1.5 text-start font-medium text-foreground truncate"
                  >
                    {editCell?.r === 0 && editCell?.c === c ? (
                      <input
                        autoFocus
                        className="w-full bg-transparent outline-none"
                        value={header}
                        onChange={(e) => updateCell(0, c, e.target.value)}
                        onBlur={handleStopEdit}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === "Escape") handleStopEdit();
                          if (e.key === "Tab") {
                            e.preventDefault();
                            handleMoveEdit(0, c + 1 < headers.length ? c + 1 : 0);
                          }
                        }}
                      />
                    ) : (
                      <span
                        className="block w-full cursor-text truncate"
                        onDoubleClick={() => handleStartEdit(0, c)}
                      >
                        {header || "\u00A0"}
                      </span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {virtualWindow.topSpacerHeight > 0 && (
                <tr aria-hidden="true" data-virtual-spacer="top">
                  <td
                    colSpan={colCount + 1}
                    style={{ height: virtualWindow.topSpacerHeight, padding: 0, border: 0 }}
                  />
                </tr>
              )}
              {visibleDataRows.map(({ row, dataRowIndex }) => {
                const actualRow = dataRowIndex + 1;
                return (
                  <CsvDataRow
                    key={dataRowIndex}
                    row={row}
                    dataRowIndex={dataRowIndex}
                    colCount={colCount}
                    editingCol={editCell?.r === actualRow ? editCell.c : null}
                    deleteLabel={deleteRowLabel}
                    onStartEdit={handleStartEdit}
                    onUpdateCell={updateCell}
                    onStopEdit={handleStopEdit}
                    onMoveEdit={handleMoveEdit}
                    onDeleteRow={handleDeleteRow}
                  />
                );
              })}
              {virtualWindow.bottomSpacerHeight > 0 && (
                <tr aria-hidden="true" data-virtual-spacer="bottom">
                  <td
                    colSpan={colCount + 1}
                    style={{ height: virtualWindow.bottomSpacerHeight, padding: 0, border: 0 }}
                  />
                </tr>
              )}
            </tbody>
          </table>

          {/* Add row/column buttons */}
          <div className="flex items-center gap-2 px-4 py-2 border-t border-border">
            <button
              type="button"
              onClick={addRow}
              className="text-[11px] text-muted-foreground hover:text-foreground transition-colors px-2 py-1 rounded hover:bg-accent"
            >
              {t("csvViewer:addRow")}
            </button>
            <button
              type="button"
              onClick={addColumn}
              className="text-[11px] text-muted-foreground hover:text-foreground transition-colors px-2 py-1 rounded hover:bg-accent"
            >
              {t("csvViewer:addColumn")}
            </button>
          </div>
        </div>
      )}
    </ViewerLayout>
  );
}
