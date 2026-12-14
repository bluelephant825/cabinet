"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";

import { ViewerLayout } from "@/components/layout/viewer-layout";
import { ToolbarButton } from "@/components/layout/toolbar-button";
import { SafeHtml } from "@/components/ui/safe-html";
import { XlsxEditorHost } from "@/components/editor/documents/xlsx-editor-host";
import { useAnalysisStore } from "@/stores/analysis-store";
import { cn } from "@/lib/utils";
import { useLocale } from "@/i18n/use-locale";
import { OfficeChrome } from "./office-chrome";
import {
  encodeAssetPath,
  parseWorkbookForPreview,
  rowsToHtmlTable,
  type PreviewSheet,
} from "./xlsx-preview-utils";

interface Props {
  path: string;
  title: string;
}

async function loadSidecarFallbackSheets(path: string): Promise<PreviewSheet[]> {
  const infoRes = await fetch(`/api/analysis/xlsx/sheets?path=${encodeURIComponent(path)}`);
  if (!infoRes.ok) {
    throw new Error(`Fallback workbook inspection failed (${infoRes.status})`);
  }
  const info = (await infoRes.json()) as {
    sheets?: Array<{ name: string; rowCount?: number; columnCount?: number }>;
  };
  const sheetList = Array.isArray(info.sheets) ? info.sheets : [];
  if (sheetList.length === 0) {
    return [{ name: "Sheet1", html: "", emptyMessage: "This workbook contains no worksheets." }];
  }

  const results: PreviewSheet[] = [];
  for (const sheet of sheetList.slice(0, 16)) {
    if ((sheet.rowCount ?? 0) === 0 || (sheet.columnCount ?? 0) === 0) {
      results.push({ name: sheet.name, html: "", emptyMessage: "This sheet is empty." });
      continue;
    }
    try {
      const execRes = await fetch("/api/analysis/execute", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tool: "tabular_query",
          params: {
            source: { path, sheet: sheet.name },
            limit: 200,
          },
        }),
      });
      if (!execRes.ok) {
        results.push({
          name: sheet.name,
          html: "",
          emptyMessage: `Could not preview sheet "${sheet.name}" (${execRes.status}).`,
        });
        continue;
      }
      const payload = (await execRes.json()) as {
        step?: {
          table?: {
            columns?: Array<{ name: string }>;
            rows?: unknown[][];
            totalRows?: number;
            truncated?: boolean;
          };
        };
      };
      const table = payload.step?.table;
      const cols = (table?.columns ?? []).map((c) => c.name);
      const rows = table?.rows ?? [];
      if (cols.length === 0 && rows.length === 0) {
        results.push({ name: sheet.name, html: "", emptyMessage: "This sheet is empty." });
      } else {
        results.push({ name: sheet.name, html: rowsToHtmlTable(cols, rows) });
      }
    } catch {
      results.push({
        name: sheet.name,
        html: "",
        emptyMessage: `Could not preview sheet "${sheet.name}".`,
      });
    }
  }
  return results;
}

/** Read-only spreadsheet preview with resilient SheetJS parsing and xlsx-sidecar fallback. */
function ReadOnlySpreadsheet({ path, reason }: { path: string; reason?: string }) {
  const [sheets, setSheets] = useState<PreviewSheet[] | null>(null);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSheets(null);
    void Promise.all([import("xlsx"), fetch(`/api/assets/${encodeAssetPath(path)}`)])
      .then(async ([XLSX, response]) => {
        if (!response.ok) throw new Error(`Failed to load file (${response.status})`);
        const bytes = await response.arrayBuffer();
        let parsed: PreviewSheet[];
        try {
          parsed = parseWorkbookForPreview(XLSX, bytes);
        } catch (sheetJsError) {
          try {
            parsed = await loadSidecarFallbackSheets(path);
          } catch {
            throw sheetJsError;
          }
        }
        if (cancelled) return;
        const firstPopulated = parsed.findIndex((s) => !s.emptyMessage);
        setSheets(parsed);
        setActive(firstPopulated >= 0 ? firstPopulated : 0);
        setLoading(false);
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Failed to parse spreadsheet");
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  const current = useMemo(() => sheets?.[active] ?? null, [sheets, active]);
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {reason ? (
        <div className="px-4 py-2 text-xs text-muted-foreground bg-muted/40 border-b">
          {reason}
        </div>
      ) : null}
      {sheets && sheets.length > 1 ? (
        <div className="flex items-center gap-0.5 border-b border-border bg-muted/40 px-2 overflow-x-auto scrollbar-none">
          {sheets.map((sheet, index) => (
            <button
              key={`${sheet.name}-${index}`}
              type="button"
              onClick={() => setActive(index)}
              className={cn(
                "px-3 py-1.5 text-[12px] rounded-t whitespace-nowrap transition-colors",
                index === active
                  ? "bg-background text-foreground font-medium border-t border-x border-border -mb-px"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {sheet.name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex-1 overflow-auto">
        {loading && !error ? (
          <div className="h-full flex items-center justify-center text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin mr-2" />
            Parsing spreadsheet…
          </div>
        ) : null}
        {error ? (
          <div className="h-full flex items-center justify-center text-sm text-destructive px-6 text-center">
            {error}
          </div>
        ) : null}
        {current && !current.emptyMessage ? (
          <SafeHtml html={current.html} profile="table" className="xlsx-sheet p-3 text-[12px]" />
        ) : null}
        {current?.emptyMessage ? (
          <div className="h-full flex items-center justify-center text-sm text-muted-foreground px-6 text-center">
            {current.emptyMessage}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function XlsxViewer({ path, title }: Props) {
  const { t } = useLocale();
  const openWithDataset = useAnalysisStore((s) => s.openWithDataset);
  const [status, setStatus] = useState<{ dirty: boolean; saving: boolean; error?: string }>({
    dirty: false,
    saving: false,
  });
  const extLabel = path.toLowerCase().endsWith(".xlsm") ? "XLSM" : "XLSX";
  const statusBadge =
    status.dirty || status.saving || status.error ? (
      <span className="rounded-md border px-2 py-0.5 text-xs text-muted-foreground">
        {status.error
          ? status.error
          : status.saving
            ? t("docxEditor:saving")
            : t("docxEditor:unsaved")}
      </span>
    ) : null;

  return (
    <ViewerLayout
      toolbar={
        <OfficeChrome
          path={path}
          title={title}
          extLabel={extLabel}
          status={statusBadge}
          actions={
            <ToolbarButton
              icon={Sparkles}
              label="Analyze with AI"
              title="Analyze workbook sheets in AI Research & Knowledge Analysis (macros are never executed)"
              onClick={() => openWithDataset(path)}
            />
          }
        />
      }
    >
      <div className="flex-1 min-h-0 flex flex-col relative">
        <XlsxEditorHost
          path={path}
          onStatus={setStatus}
          fallback={(reason) => <ReadOnlySpreadsheet path={path} reason={reason} />}
        />
      </div>
    </ViewerLayout>
  );
}
