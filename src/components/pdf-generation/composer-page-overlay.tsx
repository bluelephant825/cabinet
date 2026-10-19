"use client";

import { useDraggable, useDroppable } from "@dnd-kit/core";
import { componentSpec } from "@/lib/documents/pdf-component-catalog";
import { locateIn, usePdfComposerStore, type PdfRegion } from "@/lib/documents/pdf-composer-store";
import type { PdfNodeFragment } from "@/lib/documents/pdf-preview-layout";
import { useLocale } from "@/i18n/use-locale";
import { cn } from "@/lib/utils";

function Zone({ id, region, parentId, index, depth, style }: {
  id: string; region: PdfRegion; parentId: string | null; index: number; depth: number; style: React.CSSProperties;
}) {
  const { setNodeRef, isOver } = useDroppable({ id, data: { region, parentId, index, depth } });
  const dragging = usePdfComposerStore((s) => s.activeDrag);
  const valid = usePdfComposerStore((s) => s.dropValid);
  return <div ref={setNodeRef} style={style} className={cn("pointer-events-none absolute", dragging && isOver && (valid ? "bg-primary/20 ring-2 ring-primary" : "bg-destructive/20 ring-2 ring-destructive"))} />;
}
function PageNode({ fragment, scale }: { fragment: PdfNodeFragment; scale: number }) {
  const { t } = useLocale();
  const composition = usePdfComposerStore((s) => s.composition)!;
  const selected = usePdfComposerStore((s) => s.selectedId === fragment.nodeId);
  const select = usePdfComposerStore((s) => s.select);
  const location = locateIn(composition, fragment.nodeId);
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({ id: `page-node-${fragment.page}-${fragment.nodeId}`, data: { kind: "node", id: fragment.nodeId } });
  if (!location) return null;
  const spec = componentSpec(location.node.type);
  const horizontal = location.parentId ? ["columns"].includes(locateIn(composition, location.parentId)?.node.type ?? "") || locateIn(composition, location.parentId)?.node.props?.direction === "horizontal" : false;
  const part = spec?.allowsChildren ? 25 : 50;
  const { region, parentId, depth } = fragment;
  const edge = (after: boolean): React.CSSProperties => horizontal ? { top: 0, bottom: 0, width: `${part}%`, [after ? "right" : "left"]: 0 } : { left: 0, right: 0, height: `${part}%`, [after ? "bottom" : "top"]: 0 };
  return <div className="pointer-events-none absolute" style={{ left: fragment.x * scale, top: fragment.y * scale, width: Math.max(fragment.width * scale, 8), height: Math.max(fragment.height * scale, 8), zIndex: depth + 2 }}>
    <button ref={setNodeRef} type="button" {...attributes} {...listeners} data-page-node={fragment.nodeId}
      aria-label={`${t("pdfBuilder:selectComponent")}: ${spec?.label ?? location.node.type}`}
      onClick={() => select(fragment.nodeId)}
      onKeyDown={(e) => {
        if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          e.stopPropagation();
          const state = usePdfComposerStore.getState();
          if (!state.activeDrag && !state.remove(fragment.nodeId)) {
            window.dispatchEvent(new CustomEvent("cabinet:toast", { detail: { kind: "info", message: t("pdfComposer:removedUndo") } }));
          }
        }
        else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); usePdfComposerStore.getState().moveBy(fragment.nodeId, e.key === "ArrowUp" ? -1 : 1); }
        else listeners?.onKeyDown?.(e);
      }}
      className={cn("pointer-events-auto absolute inset-0 h-full w-full cursor-grab border border-transparent text-left hover:border-primary/60 active:cursor-grabbing", selected && "border-primary ring-1 ring-primary", isDragging && "bg-primary/10")}
    />
    {selected && <span className="absolute -top-5 left-0 whitespace-nowrap rounded bg-primary px-1 text-[10px] text-primary-foreground">{spec?.label}</span>}
    {selected && parentId && <button type="button" className="pointer-events-auto absolute -top-5 right-0 rounded bg-background px-1 text-[10px] text-foreground shadow" onClick={() => select(parentId)}>{t("pdfBuilder:parent")}</button>}
    <Zone id={`page-before-${fragment.page}-${fragment.nodeId}`} region={region} parentId={parentId} index={location.index} depth={depth} style={edge(false)} />
    <Zone id={`page-after-${fragment.page}-${fragment.nodeId}`} region={region} parentId={parentId} index={location.index + 1} depth={depth} style={edge(true)} />
    {spec?.allowsChildren && <Zone id={`page-inside-${fragment.page}-${fragment.nodeId}`} region={region} parentId={fragment.nodeId} index={location.node.children?.length ?? 0} depth={depth + 0.5}
      style={horizontal ? { top: 0, bottom: 0, left: "25%", right: "25%" } : { left: 0, right: 0, top: "25%", bottom: "25%" }} />}
  </div>;
}
export function ComposerPageOverlay({ page, scale }: { page: number; scale: number }) {
  const composition = usePdfComposerStore((s) => s.composition);
  const preview = usePdfComposerStore((s) => s.preview);
  const dirty = usePdfComposerStore((s) => s.dirty);
  const revision = usePdfComposerStore((s) => s.sourceRevision);
  if (!composition || !preview.layout || preview.rendering || dirty || preview.sourceRevision !== revision) return null;
  const size = preview.layout.pages[page];
  if (!size) return null;
  return <div className="pointer-events-none absolute inset-0" data-testid="pdf-page-overlay">
    {(["header", "body", "footer"] as const).map((region) => <Zone key={region} id={`page-root-${page}-${region}`} region={region} parentId={null} index={composition[region]?.length ?? 0} depth={-1}
      style={{ left: composition.page.margins.left * scale, width: (size.widthPt - composition.page.margins.left - composition.page.margins.right) * scale,
        top: (region === "header" ? 0 : region === "footer" ? size.heightPt - composition.page.margins.bottom : composition.page.margins.top) * scale,
        height: (region === "body" ? size.heightPt - composition.page.margins.top - composition.page.margins.bottom : region === "header" ? composition.page.margins.top : composition.page.margins.bottom) * scale }} />)}
    {preview.layout.fragments.filter((f) => f.page === page).map((fragment, i) => <PageNode key={`${fragment.nodeId}-${i}`} fragment={fragment} scale={scale} />)}
  </div>;
}
