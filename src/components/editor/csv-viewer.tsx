"use client";

import { useEffect, useState, useMemo } from "react";
import { Code2, Save, Download, Sparkles } from "lucide-react";
import { ViewerToolbar } from "@/components/layout/viewer-toolbar";
import { ViewerLayout } from "@/components/layout/viewer-layout";
import { ToolbarButton } from "@/components/layout/toolbar-button";
import { useLocale } from "@/i18n/use-locale";
import { useStore } from "zustand";
import { csvAssetUrl } from "@/lib/csv/document";
import { getCsvDocument } from "@/stores/csv-documents";
import { useCabinetsStore } from "@/stores/cabinets-store";
import { useAnalysisStore } from "@/stores/analysis-store";

interface CsvViewerProps {
  path: string;
  title: string;
}

export function CsvViewer({ path }: CsvViewerProps) {
  const { t } = useLocale();
  const openWithDataset = useAnalysisStore((s) => s.openWithDataset);
  const cabinet = useCabinetsStore((state) => state.activeCabinet);
  const cabinetLoaded = useCabinetsStore((state) => state.loaded);
  const document = useMemo(() => getCsvDocument(path, cabinet), [path, cabinet]);
  const { rows, rawText, sourceMode, dirty, saveStatus, loadStatus,
    updateCell, updateSource, addRow, addColumn, deleteRow, toggleSource, save: handleSave } = useStore(document);
  const [editCell, setEditCell] = useState<{ r: number; c: number } | null>(null);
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
    return () => { void document.getState().close(); };
  }, [document, cabinetLoaded]);

  const headers = rows[0] || [];
  const dataRows = rows.slice(1);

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
            label={saving ? t("common:states.saving") : saveStatus === "error" ? t("csvViewer:retry") : t("common:actions.save")}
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
        {saveStatus === "error" ? t("csvViewer:saveFailed") : saving ? t("common:states.saving") : dirty ? t("csvViewer:unsaved") : saveStatus === "saved" ? t("common:states.saved") : null}
      </div>
      {!ready ? (
        <div className="p-6" role={loadStatus === "error" ? "alert" : "status"}>
          {loadStatus === "error" ? t("csvViewer:loadFailed") : t("common:states.loading")}
          {loadStatus === "error" && <button className="ms-3 underline focus-visible:outline" onClick={() => { if (!cabinetLoaded) void useCabinetsStore.getState().load(true); else void document.getState().load(); }}>{t("csvViewer:retry")}</button>}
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
        <div className="flex-1 overflow-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead className="sticky top-0 z-10">
              <tr className="bg-muted/80 backdrop-blur-sm">
                <th className="border border-border px-1 py-1 text-center text-[10px] text-muted-foreground w-8">
                  #
                </th>
                {headers.map((header, c) => (
                  <th
                    key={c}
                    className="border border-border px-3 py-1.5 text-left font-medium text-foreground min-w-[100px]"
                  >
                    {editCell?.r === 0 && editCell?.c === c ? (
                      <input
                        autoFocus
                        className="w-full bg-transparent outline-none"
                        value={header}
                        onChange={(e) => updateCell(0, c, e.target.value)}
                        onBlur={() => setEditCell(null)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === "Escape") setEditCell(null);
                          if (e.key === "Tab") {
                            e.preventDefault();
                            setEditCell({ r: 0, c: c + 1 < headers.length ? c + 1 : 0 });
                          }
                        }}
                      />
                    ) : (
                      <span
                        className="cursor-text"
                        onDoubleClick={() => setEditCell({ r: 0, c })}
                      >
                        {header || "\u00A0"}
                      </span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {dataRows.map((row, ri) => {
                const r = ri + 1; // actual row index (0 is header)
                return (
                  <tr
                    key={ri}
                    className="hover:bg-accent/30 transition-colors group"
                  >
                    <td className="border border-border px-1 py-1 text-center text-[10px] text-muted-foreground/50">
                      <span className="group-hover:hidden">{ri + 1}</span>
                      <button
                        className="hidden group-hover:inline text-red-400 hover:text-red-300 text-[10px]"
                        onClick={() => deleteRow(r)}
                        title={t("csvViewer:deleteRow")}
                      >
                        ×
                      </button>
                    </td>
                    {headers.map((_, c) => {
                      const value = row[c] ?? "";
                      const isEditing = editCell?.r === r && editCell?.c === c;
                      return (
                        <td
                          key={c}
                          className="border border-border px-3 py-1.5"
                        >
                          {isEditing ? (
                            <input
                              autoFocus
                              className="w-full bg-transparent outline-none"
                              value={value}
                              onChange={(e) => updateCell(r, c, e.target.value)}
                              onBlur={() => setEditCell(null)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") setEditCell(null);
                                if (e.key === "Enter") setEditCell({ r: r + 1, c });
                                if (e.key === "Tab") {
                                  e.preventDefault();
                                  if (e.shiftKey) {
                                    setEditCell({ r, c: Math.max(0, c - 1) });
                                  } else {
                                    setEditCell({
                                      r: c + 1 >= headers.length ? r + 1 : r,
                                      c: c + 1 >= headers.length ? 0 : c + 1,
                                    });
                                  }
                                }
                              }}
                            />
                          ) : (
                            <span
                              className="cursor-text"
                              onDoubleClick={() => setEditCell({ r, c })}
                            >
                              {value || "\u00A0"}
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* Add row/column buttons */}
          <div className="flex items-center gap-2 px-4 py-2 border-t border-border">
            <button
              onClick={addRow}
              className="text-[11px] text-muted-foreground hover:text-foreground transition-colors px-2 py-1 rounded hover:bg-accent"
            >
              {t("csvViewer:addRow")}
            </button>
            <button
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
