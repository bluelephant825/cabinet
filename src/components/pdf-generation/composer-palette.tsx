"use client";

/**
 * Left pane of the PDF composer: searchable component palette grouped by
 * catalog category. Items are draggable into the outline AND clickable —
 * a click inserts after the selected block (or appends to the body).
 * The Templates group inserts a template's body nodes as a re-id'd group.
 */
import { useMemo, useState } from "react";
import { useDraggable } from "@dnd-kit/core";
import { Search, type LucideIcon } from "lucide-react";

import { PDF_COMPONENTS, type PdfComponentSpec } from "@/lib/documents/pdf-component-catalog";
import { usePdfComposerStore } from "@/lib/documents/pdf-composer-store";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/i18n/use-locale";
import { cn } from "@/lib/utils";
import { catalogIcon } from "./icons";
import { componentLabel } from "./labels";
import { PDF_BLOCKS, type PdfBlock } from "@/lib/documents/pdf-block-catalog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import Image from "next/image";

import blankTemplate from "@/lib/documents/pdf-templates/blank.json";

const CATEGORY_ORDER = ["Content", "Layout", "Data", "Media", "Status", "Document"] as const;

void blankTemplate; // blank has no meaningful body group to insert.

function PaletteItem({ spec, icon: Icon }: { spec: PdfComponentSpec; icon: LucideIcon }) {
  const { t } = useLocale();
  const insertPalette = usePdfComposerStore((s) => s.insertPalette);
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `palette-${spec.type}`,
    data: { kind: "palette", type: spec.type },
  });
  return (
    <button
      ref={setNodeRef}
      type="button"
      {...listeners}
      {...attributes}
      onClick={() => insertPalette(spec.type)}
      className={cn(
        "flex w-full select-none items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent cursor-grab active:cursor-grabbing",
        isDragging && "opacity-40",
      )}
      data-palette-type={spec.type}
    >
      <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{componentLabel(t, spec.type, spec.label)}</span>
    </button>
  );
}

function BlockItem({ block, onSelect }: { block: PdfBlock; onSelect: () => void }) {
  const { attributes, listeners, setNodeRef } = useDraggable({ id: `block-${block.id}`, data: { kind: "block", blockId: block.id } });
  return <button type="button" ref={setNodeRef} {...attributes} {...listeners} onClick={onSelect}
    className="mb-2 w-full cursor-grab rounded-md border border-border p-2 text-left hover:bg-accent" data-block-id={block.id}>
    <Image src={`/document-editor/pdf-blocks/${block.id}.png`} alt="" width={320} height={450} unoptimized className="mb-2 h-28 w-full rounded border border-border bg-white object-contain" />
    <span className="block text-xs font-medium">{block.label}</span>
    <span className="mt-1 block text-[10px] text-muted-foreground">{block.description}</span>
  </button>;
}

export function ComposerPalette() {
  const { t } = useLocale();
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("components");
  const [chosen, setChosen] = useState<PdfBlock | null>(null);
  const [bands, setBands] = useState(false);
  const [pageBreak, setPageBreak] = useState(false);
  const [category, setCategory] = useState("");

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CATEGORY_ORDER.map((cat) => ({
      cat,
      items: PDF_COMPONENTS.filter(
        (c) => c.category === cat && (!q || c.label.toLowerCase().includes(q) || c.type.includes(q) || ({ callout: "alert", graph: "chart", image: "pdf image" }[c.type] ?? "").includes(q)),
      ),
    })).filter((g) => g.items.length > 0);
  }, [query]);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="pdf-palette">
      <div className="flex gap-1 p-2 pb-0">
        {["components", "blocks"].map((key) => <button type="button" key={key} onClick={() => setTab(key)} aria-pressed={key === tab} className={cn("flex-1 rounded px-1 py-1 text-[10px]", key === tab && "bg-accent")}>
          {t(`pdfBuilder:${key}`)} ({key === "components" ? 24 : 20})
        </button>)}
      </div>
      <div className="p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tab === "components" ? t("pdfBuilder:searchComponents") : t("pdfBuilder:searchBlocks")}
            className="h-8 pl-7 text-xs"
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {tab === "blocks" && <>
          <select className="mb-2 h-7 w-full rounded border border-input bg-background text-xs" value={category} onChange={(e) => setCategory(e.target.value)} aria-label={t("pdfBuilder:category")}>
            <option value="">{t("pdfBuilder:allCategories")}</option>
            {[...new Set(PDF_BLOCKS.map((b) => b.category))].map((cat) => <option key={cat}>{cat}</option>)}
          </select>
          {PDF_BLOCKS.filter((b) => (!category || category === b.category) && `${b.label} ${b.description}`.toLowerCase().includes(query.trim().toLowerCase())).map((b) => <BlockItem key={b.id} block={b} onSelect={() => setChosen(b)} />)}
        </>}
        {tab === "components" && groups.map((g) => (
          <div key={g.cat} className="mb-3">
            <div className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
              {t(`pdfComposer:categories.${g.cat}`)}
            </div>
            {g.items.map((spec) => (
              <PaletteItem key={spec.type} spec={spec} icon={catalogIcon(spec.icon)} />
            ))}
          </div>
        ))}
      </div>
      <Dialog open={!!chosen} onOpenChange={(open) => { if (!open) setChosen(null); }}>
        <DialogContent>
          <DialogTitle>{chosen?.label}</DialogTitle>
          <p className="text-sm text-muted-foreground">{chosen?.description}</p>
          {chosen && <Image src={`/document-editor/pdf-blocks/${chosen.id}.png`} alt={t("pdfBuilder:previewBlock")} width={320} height={450} unoptimized className="mx-auto max-h-80 w-auto border border-border object-contain" />}
          <p className="text-xs">{t("pdfBuilder:scaffoldHint")}</p>
          <label className="flex gap-2 text-xs"><input type="checkbox" checked={bands} onChange={(e) => setBands(e.target.checked)} />{t("pdfBuilder:includeBands")}</label>
          <label className="flex gap-2 text-xs"><input type="checkbox" checked={pageBreak} onChange={(e) => setPageBreak(e.target.checked)} />{t("pdfBuilder:startNewPage")}</label>
          <Button onClick={() => { if (chosen) usePdfComposerStore.getState().insertBlock(chosen.id, { bands, pageBreak }); setChosen(null); }}>{t("pdfBuilder:insertBlock")}</Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
