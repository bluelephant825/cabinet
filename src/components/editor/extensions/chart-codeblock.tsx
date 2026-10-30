"use client";

import {
  NodeViewWrapper,
  NodeViewContent,
  type NodeViewProps,
} from "@tiptap/react";
import { useMemo, useState } from "react";
import { useTheme } from "@/components/theme-provider";
import { BarChart3, Code, Eye, Pencil } from "lucide-react";

import { ChartEditor } from "@/components/charts/chart-editor";
import { ResolvedChartView } from "@/components/charts/resolved-chart";
import { parseChartSource } from "@/lib/charts/parse";
import { useLocale } from "@/i18n/use-locale";
import { useEditorStore } from "@/stores/editor-store";
import type { ChartInput } from "@/lib/charts/types";

const PRE_CLASS = "rounded-md bg-muted p-4 font-mono text-sm";

export function ChartCodeBlockView({ node, editor, getPos, selected }: NodeViewProps) {
  const { t } = useLocale();
  const { resolvedTheme } = useTheme();
  const { currentPath, content } = useEditorStore();
  const source = node.textContent;
  const [mode, setMode] = useState<"preview" | "source" | "edit">(() =>
    source.trim() ? "preview" : "source",
  );

  const parsed = useMemo(() => parseChartSource(source), [source]);

  const applySpec = (value: ChartInput) => {
    const pos = getPos();
    if (typeof pos !== "number" || !editor.isEditable) return;
    const newSource = JSON.stringify(value, null, 2);
    editor
      .chain()
      .command(({ tr, dispatch }) => {
        if (dispatch) {
          tr.insertText(newSource, pos + 1, pos + node.nodeSize - 1);
        }
        return true;
      })
      .run();
    setMode("preview");
  };

  const selectBlock = () => {
    const pos = getPos();
    if (editor.isEditable && typeof pos === "number") {
      editor.chain().setNodeSelection(pos).focus(undefined, { scrollIntoView: false }).run();
    }
  };

  return (
    <NodeViewWrapper
      as="div"
      className={`group relative my-3 overflow-hidden rounded-lg border border-border bg-card ${selected ? "ring-2 ring-primary" : ""}`}
      data-cabinet-chart-source={source}
      data-cabinet-chart-format="fence"
    >
      <div
        className="absolute right-2 top-2 z-10 inline-flex items-center overflow-hidden rounded-md border border-border text-xs opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
        contentEditable={false}
      >
        <button
          type="button"
          onClick={selectBlock}
          className="inline-flex items-center gap-1 bg-background px-2 py-1 text-muted-foreground hover:bg-accent"
          aria-label={t("chartEditor:selectChart")}
        >
          <BarChart3 className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={() => setMode("source")}
          className={`inline-flex items-center gap-1 px-2 py-1 ${mode === "source" ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-accent"}`}
        >
          <Code className="h-3 w-3" /> {t("chartEditor:tab.source")}
        </button>
        <button
          type="button"
          onClick={() => setMode("preview")}
          className={`inline-flex items-center gap-1 px-2 py-1 ${mode === "preview" ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-accent"}`}
        >
          <Eye className="h-3 w-3" /> {t("chartEditor:tab.preview")}
        </button>
        <button
          type="button"
          onClick={() => editor.isEditable && setMode("edit")}
          className={`inline-flex items-center gap-1 px-2 py-1 ${mode === "edit" ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-accent"}`}
        >
          <Pencil className="h-3 w-3" /> {t("chartEditor:tab.edit")}
        </button>
      </div>

      {mode === "preview" && (
        <div
          className="p-4"
          contentEditable={false}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => {
            e.stopPropagation();
            if (e.button !== 0 || !editor.isEditable ||
                (e.target as Element).closest("button, input, textarea, select, a")) return;
            // Keep native caret placement from replacing the block selection.
            e.preventDefault();
            selectBlock();
          }}
        >
          {parsed.ok ? (
            <ResolvedChartView
              input={parsed.value}
              documentPath={currentPath ?? ""}
              documentContent={content || undefined}
              theme={resolvedTheme === "dark" ? "dark" : "light"}
            />
          ) : (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {parsed.errors.map((e, i) => (
                <div key={i}>{e.path ? `${e.path}: ` : ""}{e.message}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {mode === "edit" && parsed.ok && (
        <div className="p-3" contentEditable={false} onPointerDown={(e) => e.stopPropagation()}>
          <ChartEditor
            value={parsed.value}
            onApply={applySpec}
            onCancel={() => setMode("preview")}
            documentPath={currentPath ?? undefined}
            documentContent={content || undefined}
          />
        </div>
      )}
      {mode === "edit" && !parsed.ok && (
        <div className="p-3" contentEditable={false}>
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {t("chartEditor:invalidSource")}
          </div>
          <button
            type="button"
            className="mt-2 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
            onClick={() => setMode("source")}
          >
            {t("chartEditor:tab.source")}
          </button>
        </div>
      )}

      <pre className={mode === "source" ? `${PRE_CLASS} my-0! rounded-none!` : "hidden"}>
        <NodeViewContent<"code"> as="code" />
      </pre>
    </NodeViewWrapper>
  );
}
