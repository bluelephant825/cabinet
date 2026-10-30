"use client";

import { Node, mergeAttributes } from "@tiptap/core";
import {
  ReactNodeViewRenderer,
  NodeViewWrapper,
  type NodeViewProps,
} from "@tiptap/react";
import { useMemo, useState } from "react";
import { useTheme } from "@/components/theme-provider";
import { BarChart3, Pencil } from "lucide-react";

import { ChartEditor } from "@/components/charts/chart-editor";
import { ResolvedChartView } from "@/components/charts/resolved-chart";
import { findChartMdx, serializeChartMdx } from "@/lib/charts/mdx";
import { useLocale } from "@/i18n/use-locale";
import { useEditorStore } from "@/stores/editor-store";
import type { ChartInput } from "@/lib/charts/types";

function ChartMdxView({ node, updateAttributes, editor, getPos, selected }: NodeViewProps) {
  const { t } = useLocale();
  const { resolvedTheme } = useTheme();
  const { currentPath, content } = useEditorStore();
  const source = String(node.attrs.source ?? "");
  const [editing, setEditing] = useState(false);
  const [sourceDraft, setSourceDraft] = useState(source);

  const match = useMemo(() => findChartMdx(source)[0] ?? null, [source]);

  const apply = (value: ChartInput) => {
    updateAttributes({ source: serializeChartMdx(value, match?.height) });
    setEditing(false);
  };

  const applySourceDraft = () => {
    updateAttributes({ source: sourceDraft });
    const next = findChartMdx(sourceDraft)[0];
    if (next && !next.error && next.input) setEditing(false);
  };

  const selectBlock = () => {
    const pos = getPos();
    if (editor.isEditable && typeof pos === "number") {
      editor.chain().setNodeSelection(pos).focus(undefined, { scrollIntoView: false }).run();
    }
  };

  return (
    <NodeViewWrapper
      className={`chart-mdx-block my-3 overflow-hidden rounded-lg border border-border bg-card ${selected ? "ring-2 ring-primary" : ""}`}
      data-cabinet-chart-source={source}
      data-cabinet-chart-format="mdx"
    >
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5" contentEditable={false}>
        <button
          type="button"
          onClick={selectBlock}
          className="inline-flex items-center gap-1.5 rounded font-mono text-xs text-primary hover:bg-accent"
          aria-label={t("chartEditor:selectChart")}
        >
          <BarChart3 className="h-3.5 w-3.5" />
          {"<Chart />"}
        </button>
        <button
          type="button"
          onClick={() => {
            if (!editor.isEditable) return;
            setSourceDraft(source);
            setEditing((v) => !v);
          }}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent"
          aria-label={editing ? t("chartEditor:doneEditing") : t("chartEditor:editChart")}
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      </div>

      {editing && match?.input ? (
        <div className="p-3" contentEditable={false} onPointerDown={(e) => e.stopPropagation()}>
          <ChartEditor
            value={match.input}
            onApply={apply}
            onCancel={() => setEditing(false)}
            documentPath={currentPath ?? undefined}
            documentContent={content || undefined}
          />
        </div>
      ) : editing ? (
        <div className="flex flex-col gap-2 p-3" contentEditable={false} onPointerDown={(e) => e.stopPropagation()}>
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {match?.error ?? t("chartEditor:invalidSource")}
          </div>
          <textarea
            className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
            rows={6}
            spellCheck={false}
            value={sourceDraft}
            onChange={(e) => setSourceDraft(e.target.value)}
            aria-label={t("chartEditor:tab.source")}
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
            >
              {t("chartEditor:cancel")}
            </button>
            <button
              type="button"
              onClick={applySourceDraft}
              className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:opacity-90"
            >
              {t("chartEditor:apply")}
            </button>
          </div>
        </div>
      ) : (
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
          {match?.input ? (
            <ResolvedChartView
              input={match.input}
              documentPath={currentPath ?? ""}
              documentContent={content || undefined}
              height={match.height}
              theme={resolvedTheme === "dark" ? "dark" : "light"}
            />
          ) : (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {match?.error ?? t("chartEditor:invalidSource")}
            </div>
          )}
        </div>
      )}
    </NodeViewWrapper>
  );
}

export const ChartMdx = Node.create({
  name: "chartMdx",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      source: { default: "" },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-cabinet-chart="true"]',
        getAttrs: (el) => ({
          source: (el as HTMLElement).getAttribute("data-chart-source") ?? "",
        }),
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes({
        "data-cabinet-chart": "true",
        "data-chart-source": String(HTMLAttributes.source ?? ""),
      }),
      "chart",
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ChartMdxView);
  },
});
