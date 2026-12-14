import type {
  BookSearchMatch,
  EpubPrefetchPayload,
  FootnotePeekData,
  ReaderAppearanceSettings,
  ReadingAnnotation,
  ReadingDocument,
  ReadingProgress,
  TocItem,
} from "../types";
import { applyRendererLayout, buildReaderCss, resolveHighlightFill } from "./styles";
import {
  findAnnotationForSelection,
  findMergeTargets,
  pickVisibleAnchorRect,
  unionCfis,
  type AnchorRect,
} from "./selection-anchor";
import { computeTextSelectionRects } from "./selection-rects";

export interface SelectionEventPayload {
  cfi: string;
  text: string;
  chapterTitle?: string;
  chapterHref?: string;
  anchorRect: AnchorRect;
  existingAnnotation?: ReadingAnnotation;
  mergeTargets: ReadingAnnotation[];
  mergedCfi?: string;
}

export interface FoliateControllerCallbacks {
  onReady?: (info: { title: string; author: string; toc: TocItem[] }) => void;
  onRelocate?: (progress: ReadingProgress) => void;
  onSelection?: (selection: SelectionEventPayload | null) => void;
  onAnnotationClick?: (annotation: ReadingAnnotation, anchorRect: AnchorRect) => void;
  onFootnote?: (footnote: FootnotePeekData | null) => void;
  onError?: (error: Error) => void;
}

interface FoliateViewElement extends HTMLElement {
  book?: {
    toc?: unknown[];
    metadata?: { title?: unknown; author?: unknown };
    sections?: Array<{
      id?: string;
      href?: string;
      size?: number;
      createDocument?: () => Promise<Document>;
    }>;
  };
  renderer?: {
    setAttribute(name: string, value: string): void;
    setStyles?(css: string | [string, string]): void;
    getContents?(): Array<{ doc: Document; index: number; overlayer?: unknown }>;
  };
  open(book: unknown): Promise<void>;
  init(opts?: { lastLocation?: string; showTextStart?: boolean }): Promise<void>;
  goTo(target: string | number | { fraction: number }): Promise<unknown>;
  goToFraction(fraction: number): Promise<unknown>;
  prev(distance?: number): Promise<void>;
  next(distance?: number): Promise<void>;
  close(): void;
  getCFI(index: number, range?: Range): string;
  addAnnotation(annotation: { value: string; [k: string]: unknown }, remove?: boolean): Promise<unknown>;
  deleteAnnotation(annotation: { value: string }): Promise<unknown>;
  search(opts: { query: string; wholeWords?: boolean; matchCase?: boolean }): AsyncGenerator<unknown>;
  clearSearch(): void;
}

function normalizeToc(raw: unknown): TocItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const obj = item as { label?: unknown; href?: unknown; subitems?: unknown };
      const label = typeof obj.label === "string" ? obj.label.trim() : "";
      const href = typeof obj.href === "string" ? obj.href : "";
      const subitems = normalizeToc(obj.subitems);
      return {
        label: label || href || "Section",
        href,
        ...(subitems.length > 0 ? { subitems } : {}),
      } satisfies TocItem;
    })
    .filter((v): v is TocItem => v !== null);
}

function buildPrefetchForView(
  prefetch: EpubPrefetchPayload,
  readEntry: (entryPath: string) => Promise<Uint8Array | null>
) {
  const textCache = new Map<string, string>();
  const addText = (key: string | undefined, value: string | undefined) => {
    if (!key || value === undefined) return;
    const clean = key.replace(/^\.?\//, "");
    textCache.set(key, value);
    textCache.set(clean, value);
  };
  addText("META-INF/container.xml", prefetch.container);
  addText(prefetch.opf_path, prefetch.opf);
  addText(prefetch.nav_path, prefetch.nav);
  addText(prefetch.ncx_path, prefetch.ncx);
  addText("META-INF/encryption.xml", prefetch.encryption);
  if (prefetch.sections) {
    for (const [k, v] of Object.entries(prefetch.sections)) {
      addText(k, v);
    }
  }
  const sizes = new Map<string, number>();
  for (const [k, v] of Object.entries(prefetch.sizes || {})) {
    sizes.set(k, v);
    const clean = k.replace(/^\.?\//, "");
    if (!sizes.has(clean)) sizes.set(clean, v);
  }
  return {
    textCache,
    sizes,
    readEntry,
    toc: prefetch.toc,
  };
}

function extractMetadataText(val: unknown): string {
  if (typeof val === "string") return val;
  if (Array.isArray(val) && val.length > 0) return extractMetadataText(val[0]);
  if (val && typeof val === "object") {
    const o = val as { name?: unknown; title?: unknown; en?: unknown };
    if (typeof o.name === "string") return o.name;
    if (typeof o.title === "string") return o.title;
    if (typeof o.en === "string") return o.en;
    const first = Object.values(o).find((v) => typeof v === "string");
    if (typeof first === "string") return first;
  }
  return "";
}

export class FoliateReaderController {
  private container: HTMLElement | null = null;
  private view: FoliateViewElement | null = null;
  private overlayerClass: {
    highlight: (rects: DOMRectList | DOMRect[], opts?: { color?: string }) => SVGElement;
  } | null = null;
  private callbacks: FoliateControllerCallbacks;
  private settings: ReaderAppearanceSettings;
  private annotations = new Map<string, ReadingAnnotation>();
  private annotationsByCfi = new Map<string, ReadingAnnotation>();
  private currentChapterTitle = "";
  private currentChapterHref = "";
  private attachedDocs = new WeakSet<Document>();
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;

  constructor(settings: ReaderAppearanceSettings, callbacks: FoliateControllerCallbacks = {}) {
    this.settings = { ...settings };
    this.callbacks = callbacks;
  }

  async open(
    container: HTMLElement,
    doc: ReadingDocument,
    initialLocation?: string | null,
    initialAnnotations: ReadingAnnotation[] = []
  ): Promise<void> {
    this.destroy();
    this.destroyed = false;
    this.container = container;
    this.setAnnotationsMap(initialAnnotations);

    const [{ makeBook }, { Overlayer }] = await Promise.all([
      import("../foliate-js-runtime/view.js"),
      import("../foliate-js-runtime/overlayer.js"),
    ]);
    if (this.destroyed) return;
    this.overlayerClass = Overlayer;

    const view = document.createElement("foliate-view") as FoliateViewElement;
    view.style.display = "block";
    view.style.width = "100%";
    view.style.height = "100%";
    container.innerHTML = "";
    container.appendChild(view);
    this.view = view;

    this.bindViewEvents(view);

    let book: unknown;
    if (doc.prefetch && doc.readEntry) {
      const stub = new File(
        [new Uint8Array([0x50, 0x4b, 0x03, 0x04])],
        `${doc.title || "book"}.epub`,
        { type: "application/epub+zip" }
      );
      const prefetchObj = buildPrefetchForView(doc.prefetch, doc.readEntry);
      book = await makeBook(stub, Promise.resolve(prefetchObj));
    } else if (doc.loadBlob) {
      const blob = await doc.loadBlob();
      const file = new File([blob], `${doc.title || "book"}.epub`, {
        type: "application/epub+zip",
      });
      book = await makeBook(file);
    } else {
      throw new Error("ReadingDocument provides neither prefetch+readEntry nor loadBlob");
    }

    if (this.destroyed) return;

    await view.open(book);
    if (this.destroyed) return;

    this.applyAppearance(this.settings);

    this.resizeObserver = new ResizeObserver(() => {
      if (this.view?.renderer && this.container) {
        applyRendererLayout(this.view.renderer, this.settings, this.container.clientWidth);
      }
    });
    this.resizeObserver.observe(container);

    try {
      await view.init(
        initialLocation ? { lastLocation: initialLocation } : { showTextStart: true }
      );
    } catch {
      await view.init({ showTextStart: true });
    }
    if (this.destroyed) return;

    // Re-apply styles after init so the first section picks up theme/typography cleanly.
    this.applyAppearance(this.settings);

    const toc = normalizeToc(view.book?.toc ?? doc.prefetch?.toc ?? []);
    const title = extractMetadataText(view.book?.metadata?.title) || doc.title;
    const author = extractMetadataText(view.book?.metadata?.author) || doc.author || "";
    this.callbacks.onReady?.({ title, author, toc });

    // Render existing annotations into the newly opened view.
    await this.syncAnnotations(initialAnnotations);
  }

  private setAnnotationsMap(list: ReadingAnnotation[]) {
    this.annotations.clear();
    this.annotationsByCfi.clear();
    for (const a of list) {
      this.annotations.set(a.id, a);
      if (a.cfi) this.annotationsByCfi.set(a.cfi, a);
    }
  }

  private bindViewEvents(view: FoliateViewElement) {
    view.addEventListener("relocate", (event: Event) => {
      if (this.destroyed) return;
      const detail = (event as CustomEvent).detail as {
        cfi?: string;
        fraction?: number;
        tocItem?: { label?: string; href?: string };
        location?: { current?: number; total?: number };
      };
      this.currentChapterTitle = detail.tocItem?.label?.trim() || this.currentChapterTitle;
      this.currentChapterHref = detail.tocItem?.href || this.currentChapterHref;
      this.callbacks.onRelocate?.({
        cfi: detail.cfi ?? null,
        fraction: typeof detail.fraction === "number" ? detail.fraction : 0,
        chapterHref: detail.tocItem?.href ?? null,
        chapterTitle: detail.tocItem?.label?.trim() ?? null,
        currentPage:
          typeof detail.location?.current === "number" ? detail.location.current + 1 : null,
        totalPages: typeof detail.location?.total === "number" ? detail.location.total : null,
      });
    });

    view.addEventListener("load", (event: Event) => {
      if (this.destroyed) return;
      const detail = (event as CustomEvent).detail as { doc?: Document; index?: number };
      if (!detail.doc || typeof detail.index !== "number") return;
      this.attachSectionListeners(detail.doc, detail.index);
      // Draw annotations for loaded section.
      for (const ann of this.annotations.values()) {
        if (ann.kind === "highlight" && ann.cfi) {
          void this.view?.addAnnotation({ value: ann.cfi, color: ann.color ?? "yellow" }).catch(() => {});
        }
      }
    });

    view.addEventListener("draw-annotation", (event: Event) => {
      const detail = (event as CustomEvent).detail as {
        draw: (
          fn: (rects: DOMRectList | DOMRect[], opts?: { color?: string }) => SVGElement,
          opts?: { color?: string }
        ) => void;
        annotation: { value: string; color?: string };
      };
      if (!this.overlayerClass) return;
      const stored = this.annotationsByCfi.get(detail.annotation.value);
      const fill = resolveHighlightFill(stored?.color ?? detail.annotation.color);
      detail.draw(this.overlayerClass.highlight, { color: fill });
    });

    view.addEventListener("show-annotation", (event: Event) => {
      const detail = (event as CustomEvent).detail as {
        value: string;
        range?: Range;
      };
      const ann = this.annotationsByCfi.get(detail.value);
      if (!ann || !this.container) return;
      const rect = this.computeRangeViewportRect(detail.range);
      if (rect) {
        this.callbacks.onAnnotationClick?.(ann, rect);
      }
    });
  }

  private computeRangeViewportRect(range?: Range): AnchorRect | null {
    if (!range || !this.container) return null;
    const doc = range.startContainer.ownerDocument;
    const frameEl = doc?.defaultView?.frameElement as HTMLElement | null;
    const frameRect = frameEl?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const hostRect = this.container.getBoundingClientRect();
    const rawRects = computeTextSelectionRects(range);
    const fallbackRects =
      rawRects.length > 0
        ? rawRects
        : Array.from(range.getClientRects()).map((r) => ({
            left: r.left,
            top: r.top,
            width: r.width,
            height: r.height,
          }));
    const translated = fallbackRects.map((r) => ({
      left: r.left + frameRect.left - hostRect.left,
      top: r.top + frameRect.top - hostRect.top,
      width: r.width,
      height: r.height,
    }));
    return pickVisibleAnchorRect(translated, {
      left: 8,
      top: 8,
      right: Math.max(16, hostRect.width - 8),
      bottom: Math.max(16, hostRect.height - 8),
    });
  }

  private attachSectionListeners(doc: Document, index: number) {
    if (this.attachedDocs.has(doc)) return;
    this.attachedDocs.add(doc);

    const handleSelectionEnd = () => {
      if (this.destroyed || !this.view) return;
      const sel = doc.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        this.callbacks.onSelection?.(null);
        return;
      }
      const text = sel.toString().trim();
      if (!text) {
        this.callbacks.onSelection?.(null);
        return;
      }
      const range = sel.getRangeAt(0);
      let cfi = "";
      try {
        cfi = this.view.getCFI(index, range);
      } catch {
        return;
      }
      const anchorRect = this.computeRangeViewportRect(range);
      if (!anchorRect || !cfi) return;

      const matchable = Array.from(this.annotations.values()).map((a) => ({
        ...a,
        type: a.kind,
        location: a.cfi,
        selectedText: a.quote,
      }));
      const existing = findAnnotationForSelection(matchable, cfi, text);
      const mergeTargets = existing ? [] : findMergeTargets(matchable, cfi);
      const mergedCfi =
        mergeTargets.length > 0
          ? unionCfis([cfi, ...mergeTargets.map((m) => m.cfi)]) ?? cfi
          : undefined;

      this.callbacks.onSelection?.({
        cfi,
        text,
        chapterTitle: this.currentChapterTitle || undefined,
        chapterHref: this.currentChapterHref || undefined,
        anchorRect,
        existingAnnotation: existing,
        mergeTargets,
        mergedCfi,
      });
    };

    doc.addEventListener("mouseup", () => {
      window.setTimeout(handleSelectionEnd, 20);
    });
    doc.addEventListener("touchend", () => {
      window.setTimeout(handleSelectionEnd, 180);
    });
    doc.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        void this.next();
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        void this.prev();
      }
    });

    // Footnote / citation lens: intercept noteref link clicks and show inline popover
    // instead of jumping the reader away from the current paragraph.
    doc.addEventListener(
      "click",
      (e: MouseEvent) => {
        if (this.destroyed || !this.view || !this.container) return;
        const target = e.target as Element | null;
        const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
        if (!anchor) return;
        const rawHref = (anchor.getAttribute("href") || "").trim();
        if (!rawHref || /^(https?:|mailto:|tel:)/i.test(rawHref)) return;
        const hashIdx = rawHref.indexOf("#");
        if (hashIdx === -1) return;

        const epubType = (
          anchor.getAttribute("epub:type") ||
          anchor.getAttributeNS("http://www.idpf.org/2007/ops", "type") ||
          ""
        ).toLowerCase();
        const role = (anchor.getAttribute("role") || "").toLowerCase();
        const frag = rawHref.slice(hashIdx + 1);
        const isNoteref =
          epubType.includes("noteref") ||
          epubType.includes("annoref") ||
          role === "doc-noteref" ||
          Boolean(anchor.closest("sup")) ||
          Boolean(anchor.querySelector("sup")) ||
          /(^|[-_])(fn|ftn|note|endnote|footnote|ref)\d*/i.test(frag);

        if (!isNoteref || epubType.includes("backlink") || role === "doc-backlink") return;

        e.preventDefault();
        e.stopPropagation();

        const rect = this.computeElementViewportRect(anchor);
        const label = (anchor.textContent || "").trim() || "Note";
        void this.resolveFootnoteTarget(doc, index, rawHref).then((resolved) => {
          if (this.destroyed) return;
          if (resolved && resolved.text) {
            this.callbacks.onFootnote?.({
              label,
              text: resolved.text,
              href: resolved.fullHref,
              anchorRect: rect ?? { left: 24, top: 80, width: 24, height: 18 },
            });
          } else {
            // Fall back to regular navigation if no footnote target element was found.
            void this.goTo(resolved?.fullHref || rawHref).catch(() => {});
          }
        });
      },
      true
    );
  }

  private computeElementViewportRect(el: Element): AnchorRect | null {
    if (!this.container) return null;
    const doc = el.ownerDocument;
    const frameEl = doc?.defaultView?.frameElement as HTMLElement | null;
    const frameRect = frameEl?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const hostRect = this.container.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return null;
    return {
      left: r.left + frameRect.left - hostRect.left,
      top: r.top + frameRect.top - hostRect.top,
      width: Math.max(16, r.width),
      height: Math.max(16, r.height),
    };
  }

  private async resolveFootnoteTarget(
    currentDoc: Document,
    sectionIndex: number,
    rawHref: string
  ): Promise<{ text: string; fullHref: string } | null> {
    const [filePart, rawFrag] = rawHref.split("#");
    const frag = decodeURIComponent(rawFrag || "").trim();
    if (!frag) return null;

    const currentSectionHref = this.view?.book?.sections?.[sectionIndex]?.href || "";
    let fullHref = rawHref;
    let targetDoc: Document | null = null;

    if (!filePart) {
      targetDoc = currentDoc;
      fullHref = currentSectionHref ? `${currentSectionHref}#${frag}` : `#${frag}`;
    } else {
      const baseDir = currentSectionHref.includes("/")
        ? currentSectionHref.slice(0, currentSectionHref.lastIndexOf("/") + 1)
        : "";
      const resolvedPath = new URL(filePart, `https://book.local/${baseDir}`).pathname.replace(
        /^\//,
        ""
      );
      fullHref = `${resolvedPath}#${frag}`;
      const sections = this.view?.book?.sections ?? [];
      const targetSec = sections.find((s) => {
        const sh = (s.href || "").replace(/^\.?\//, "");
        return sh === resolvedPath || sh.endsWith(`/${resolvedPath}`) || resolvedPath.endsWith(`/${sh}`);
      });
      if (targetSec?.createDocument) {
        try {
          targetDoc = await targetSec.createDocument();
        } catch {
          targetDoc = null;
        }
      }
    }

    if (!targetDoc) return { text: "", fullHref };

    const targetEl =
      targetDoc.getElementById(frag) ||
      targetDoc.querySelector(`[name="${frag.replace(/"/g, '\\"')}"]`);
    if (!targetEl) return { text: "", fullHref };

    // If the anchor target is an empty <a> inside a note paragraph/li, read its parent container.
    const containerEl =
      (targetEl.textContent || "").trim().length < 8 && targetEl.parentElement
        ? targetEl.parentElement
        : targetEl;

    const clone = containerEl.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('a[role="doc-backlink"], a[epub\\:type~="backlink"]').forEach((n) => n.remove());
    const cleaned = (clone.textContent || "")
      .replace(/[↩↑↵]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1200);
    return { text: cleaned, fullHref };
  }

  /**
   * Extract clean reading text from the currently loaded section(s) for Read Aloud TTS.
   */
  getCurrentSectionText(): string {
    const contents = this.view?.renderer?.getContents?.() ?? [];
    const blocks: string[] = [];
    for (const item of contents) {
      const body = item.doc?.body;
      if (!body) continue;
      const clone = body.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("script, style, nav, svg").forEach((el) => el.remove());
      const elems = clone.querySelectorAll("h1, h2, h3, h4, p, li, blockquote");
      if (elems.length > 0) {
        elems.forEach((el) => {
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (t) blocks.push(t);
        });
      } else {
        const fallback = (clone.textContent || "").replace(/\s+/g, " ").trim();
        if (fallback) blocks.push(fallback);
      }
    }
    return blocks.join("\n\n");
  }

  applyAppearance(settings: ReaderAppearanceSettings): void {
    this.settings = { ...settings };
    if (!this.view?.renderer) return;
    if (this.container) {
      applyRendererLayout(this.view.renderer, this.settings, this.container.clientWidth);
    }
    this.view.renderer.setStyles?.(buildReaderCss(this.settings));
  }

  async syncAnnotations(nextList: ReadingAnnotation[]): Promise<void> {
    const prevCfis = new Set(this.annotationsByCfi.keys());
    this.setAnnotationsMap(nextList);
    if (!this.view) return;

    for (const oldCfi of prevCfis) {
      if (!this.annotationsByCfi.has(oldCfi)) {
        await this.view.deleteAnnotation({ value: oldCfi }).catch(() => {});
      }
    }
    for (const ann of nextList) {
      if (ann.kind === "highlight" && ann.cfi) {
        await this.view
          .addAnnotation({ value: ann.cfi, color: ann.color ?? "yellow" })
          .catch(() => {});
      }
    }
  }

  clearSelection(): void {
    const contents = this.view?.renderer?.getContents?.() ?? [];
    for (const item of contents) {
      item.doc.getSelection()?.removeAllRanges();
    }
    this.callbacks.onSelection?.(null);
  }

  async goTo(target: string | number): Promise<void> {
    if (!this.view) return;
    await this.view.goTo(target);
  }

  async goToFraction(fraction: number): Promise<void> {
    if (!this.view) return;
    await this.view.goToFraction(Math.max(0, Math.min(1, fraction)));
  }

  async prev(): Promise<void> {
    if (!this.view) return;
    await this.view.prev();
  }

  async next(): Promise<void> {
    if (!this.view) return;
    await this.view.next();
  }

  async search(query: string, limit = 100): Promise<BookSearchMatch[]> {
    if (!this.view || !query.trim()) return [];
    const results: BookSearchMatch[] = [];
    const seen = new Set<string>();
    try {
      for await (const item of this.view.search({ query: query.trim() })) {
        if (this.destroyed || results.length >= limit) break;
        if (!item || typeof item !== "object") continue;
        const obj = item as {
          label?: string;
          cfi?: string;
          excerpt?: { pre?: string; match?: string; post?: string };
          subitems?: Array<{ cfi: string; excerpt: { pre?: string; match?: string; post?: string } }>;
        };
        if (Array.isArray(obj.subitems)) {
          for (const sub of obj.subitems) {
            if (results.length >= limit) break;
            if (sub.cfi && !seen.has(sub.cfi)) {
              seen.add(sub.cfi);
              results.push({
                cfi: sub.cfi,
                excerpt: sub.excerpt ?? {},
                chapterTitle: obj.label,
              });
            }
          }
        } else if (obj.cfi && !seen.has(obj.cfi)) {
          seen.add(obj.cfi);
          results.push({ cfi: obj.cfi, excerpt: obj.excerpt ?? {} });
        }
      }
    } catch {
      // ignore cancelled/unsupported search errors
    }
    return results;
  }

  clearSearch(): void {
    try {
      this.view?.clearSearch();
    } catch {}
  }

  destroy(): void {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.view) {
      try {
        this.view.close();
      } catch {}
      this.view.remove();
      this.view = null;
    }
    this.container = null;
  }
}
