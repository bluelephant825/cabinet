"use client";

import type {
  DictionaryLookupResult,
  EpubPrefetchPayload,
  LibraryDataAdapter,
  LibraryItemRecord,
  LibraryShelfRecord,
  OpdsCatalogRecord,
  OpdsFeedRecord,
  ReaderAppearanceSettings,
  ReaderSettingsStore,
  ReadingAnnotation,
  ReadingAnnotationStore,
  ReadingDocument,
  ReadingDocumentSource,
  ReadingProgress,
  ReadingProgressStore,
  VocabularyRecord,
} from "@/vendor/ebook-reader";
import { DEFAULT_READER_APPEARANCE } from "@/vendor/ebook-reader";
import { useAppStore } from "@/stores/app-store";
import { useEditorStore } from "@/stores/editor-store";
import { useTreeStore } from "@/stores/tree-store";
import { findNodeByPath } from "@/lib/cabinets/tree";
import { ROOT_CABINET_PATH } from "@/lib/cabinets/paths";
import { convertArticleToEpubBlob } from "@/lib/library/rss-to-epub";

const READER_SETTINGS_KEY = "cabinet.ebook.readerSettings.v1";

export function createCabinetSettingsStore(initialTheme?: "light" | "dark"): ReaderSettingsStore {
  return {
    load(): ReaderAppearanceSettings {
      if (typeof window === "undefined") return DEFAULT_READER_APPEARANCE;
      try {
        const raw = window.localStorage.getItem(READER_SETTINGS_KEY);
        if (raw) {
          return { ...DEFAULT_READER_APPEARANCE, ...JSON.parse(raw) };
        }
      } catch {}
      return {
        ...DEFAULT_READER_APPEARANCE,
        theme: initialTheme === "dark" ? "dark" : "light",
      };
    },
    save(patch: Partial<ReaderAppearanceSettings>): ReaderAppearanceSettings {
      const next = { ...this.load(), ...patch };
      try {
        window.localStorage.setItem(READER_SETTINGS_KEY, JSON.stringify(next));
      } catch {}
      return next;
    },
  };
}

function encodeVirtualPath(vpath: string): string {
  return vpath
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

export function createCabinetDocumentSource(
  virtualPath: string,
  fallbackTitle: string
): ReadingDocumentSource {
  return {
    async search(_documentId, query, opts) {
      const qs = new URLSearchParams({
        path: virtualPath,
        q: query,
        limit: String(opts?.limit ?? 100),
      });
      if (opts?.matchCase) qs.set("matchCase", "1");
      if (opts?.wholeWord) qs.set("wholeWord", "1");
      const res = await fetch(`/api/ebooks/search?${qs.toString()}`);
      if (!res.ok) return [];
      const data = (await res.json()) as {
        matches?: Array<{
          spineIndex: number;
          href: string;
          chapterTitle?: string | null;
          pre: string;
          matchText: string;
          post: string;
        }>;
      };
      return (data.matches ?? []).map((m) => ({
        href: m.href,
        spineIndex: m.spineIndex,
        chapterTitle: m.chapterTitle ?? undefined,
        excerpt: { pre: m.pre, match: m.matchText, post: m.post },
      }));
    },
    async open(documentId: string): Promise<ReadingDocument> {
      const assetUrl = `/api/assets/${encodeVirtualPath(virtualPath)}`;
      try {
        const res = await fetch(
          `/api/ebooks/prefetch?path=${encodeURIComponent(virtualPath)}`
        );
        if (res.ok) {
          const prefetch = (await res.json()) as EpubPrefetchPayload;
          if (prefetch && prefetch.sizes && Object.keys(prefetch.sizes).length > 0) {
            return {
              id: documentId,
              format: "epub",
              title: fallbackTitle,
              virtualPath,
              prefetch,
              readEntry: async (entryPath: string) => {
                const entryRes = await fetch(
                  `/api/ebooks/entry?path=${encodeURIComponent(virtualPath)}&entry=${encodeURIComponent(entryPath)}`
                );
                if (!entryRes.ok) return null;
                return new Uint8Array(await entryRes.arrayBuffer());
              },
              loadBlob: async () => {
                const r = await fetch(assetUrl);
                if (!r.ok) throw new Error(`Failed to fetch EPUB (${r.status})`);
                return r.blob();
              },
            };
          }
        }
      } catch {
        // Fall through to full blob fetch if prefetch endpoint is unavailable.
      }
      return {
        id: documentId,
        format: "epub",
        title: fallbackTitle,
        virtualPath,
        loadBlob: async () => {
          const r = await fetch(assetUrl);
          if (!r.ok) throw new Error(`Failed to fetch EPUB (${r.status})`);
          return r.blob();
        },
      };
    },
  };
}

export function createCabinetRssDocumentSource(
  fallbackTitle: string
): ReadingDocumentSource {
  return {
    async open(documentId: string): Promise<ReadingDocument> {
      const res = await fetch(`/api/library/rss-articles/${encodeURIComponent(documentId)}`);
      if (!res.ok) {
        throw new Error(`Failed to load saved article (${res.status})`);
      }
      const data = (await res.json()) as {
        article: {
          itemId: string;
          articleId: string;
          feedName: string;
          title: string;
          author: string;
          url?: string | null;
          publishedAt?: string | null;
          html?: string;
          text?: string;
        };
      };
      const art = data.article;
      return {
        id: documentId,
        format: "article",
        title: art.title || fallbackTitle,
        author: art.author || art.feedName,
        loadBlob: () =>
          convertArticleToEpubBlob({
            id: art.articleId,
            title: art.title,
            author: art.author,
            feedName: art.feedName,
            url: art.url,
            publishedAt: art.publishedAt,
            html: art.html,
            text: art.text,
          }),
      };
    },
  };
}

export function createCabinetProgressStore(): ReadingProgressStore {
  return {
    async load(documentId: string): Promise<ReadingProgress | null> {
      const res = await fetch(`/api/library/items/${encodeURIComponent(documentId)}`);
      if (!res.ok) return null;
      const data = (await res.json()) as { item?: LibraryItemRecord };
      return data.item?.progress ?? null;
    },
    async save(documentId: string, progress: ReadingProgress): Promise<void> {
      await fetch(`/api/library/items/${encodeURIComponent(documentId)}/progress`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cfi: progress.cfi,
          fraction: progress.fraction,
          chapterHref: progress.chapterHref ?? null,
          chapterTitle: progress.chapterTitle ?? null,
          currentPage: progress.currentPage ?? null,
          totalPages: progress.totalPages ?? null,
        }),
      });
    },
    async loadLocations(documentId: string): Promise<Uint8Array | null> {
      const res = await fetch(
        `/api/library/items/${encodeURIComponent(documentId)}/locations`
      );
      if (res.status !== 200) return null;
      return new Uint8Array(await res.arrayBuffer());
    },
    async saveLocations(documentId: string, data: Uint8Array): Promise<void> {
      const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
      await fetch(`/api/library/items/${encodeURIComponent(documentId)}/locations`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body,
      });
    },
  };
}

export function createCabinetAnnotationStore(): ReadingAnnotationStore {
  return {
    async list(documentId: string): Promise<ReadingAnnotation[]> {
      const res = await fetch(
        `/api/library/items/${encodeURIComponent(documentId)}/annotations`
      );
      if (!res.ok) return [];
      const data = (await res.json()) as { annotations?: ReadingAnnotation[] };
      return data.annotations ?? [];
    },
    async save(documentId, annotation): Promise<ReadingAnnotation> {
      const res = await fetch(
        `/api/library/items/${encodeURIComponent(documentId)}/annotations`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(annotation),
        }
      );
      if (!res.ok) throw new Error(`Failed to save annotation (${res.status})`);
      const data = (await res.json()) as { annotation: ReadingAnnotation };
      // Sibling `<book>.notes.md` may have been created; refresh tree quietly.
      void useTreeStore.getState().loadTree();
      return data.annotation;
    },
    async delete(documentId: string, annotationId: string): Promise<void> {
      await fetch(
        `/api/library/items/${encodeURIComponent(documentId)}/annotations/${encodeURIComponent(annotationId)}`,
        { method: "DELETE" }
      );
    },
  };
}

export async function openMarkdownNotesInCabinet(notesVirtualPath: string): Promise<void> {
  const tree = useTreeStore.getState();
  await tree.loadTree();
  const stem = notesVirtualPath.replace(/\.(md|mdx)$/i, "");
  const node =
    findNodeByPath(useTreeStore.getState().nodes, notesVirtualPath) ??
    findNodeByPath(useTreeStore.getState().nodes, stem);
  const target = node?.path ?? stem;
  tree.focusPath(target);
  await useEditorStore.getState().loadPage(target);
  const room = target.split("/")[0] || ROOT_CABINET_PATH;
  const app = useAppStore.getState();
  if (app.appMode === "browse") app.setAppMode("edit");
  app.setSection({ type: "page", cabinetPath: room });
}

export async function lookupDictionaryWordInCabinet(
  word: string
): Promise<DictionaryLookupResult | null> {
  const clean = word.trim();
  if (!clean) return null;
  const res = await fetch(`/api/library/dictionary?word=${encodeURIComponent(clean)}`);
  if (!res.ok) return null;
  const data = (await res.json()) as { entry?: DictionaryLookupResult | null };
  return data.entry ?? null;
}

export async function speakNativeTtsInCabinet(
  text: string,
  opts?: { rate?: number; voice?: string }
): Promise<boolean> {
  try {
    const res = await fetch("/api/ebooks/tts-speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, rate: opts?.rate ?? 1.0, voice: opts?.voice }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean; supported?: boolean };
    return Boolean(data.ok && data.supported);
  } catch {
    return false;
  }
}

export async function stopNativeTtsInCabinet(): Promise<void> {
  try {
    await fetch("/api/ebooks/tts-stop", { method: "POST" });
  } catch {
    // ignore
  }
}

export function openReadingFileInCabinet(virtualPath: string, cfi?: string): void {
  const norm = virtualPath.replace(/^\/+/, "");
  const room = norm.split("/")[0] || ROOT_CABINET_PATH;
  const app = useAppStore.getState();
  if (app.appMode === "browse") app.setAppMode("edit");
  app.setPendingEpubCfi(cfi ?? null);
  useTreeStore.getState().focusPath(norm);
  app.setSection({ type: "page", cabinetPath: room });
}

export function createCabinetLibraryAdapter(
  roomPath: string,
  opts?: { onOpenRssArticle?: (item: LibraryItemRecord, cfi?: string) => void }
): LibraryDataAdapter {
  const effectiveRoom = roomPath && roomPath !== ROOT_CABINET_PATH ? roomPath : "";

  return {
    async listLibrary(opts) {
      const qs = new URLSearchParams();
      const targetRoom = opts?.room && opts.room !== ROOT_CABINET_PATH ? opts.room : effectiveRoom;
      if (targetRoom) qs.set("room", targetRoom);
      if (opts?.sync !== undefined) qs.set("sync", opts.sync ? "1" : "0");
      const res = await fetch(`/api/library?${qs.toString()}`);
      if (!res.ok) throw new Error(`Library request failed (${res.status})`);
      const data = (await res.json()) as {
        items?: LibraryItemRecord[];
        shelves?: LibraryShelfRecord[];
        sync?: Awaited<ReturnType<LibraryDataAdapter["listLibrary"]>>["sync"];
      };
      return { items: data.items ?? [], shelves: data.shelves ?? [], sync: data.sync };
    },
    async updateItem(itemId, patch) {
      const res = await fetch(`/api/library/items/${encodeURIComponent(itemId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`Failed to update item (${res.status})`);
      const data = (await res.json()) as { item: LibraryItemRecord };
      return data.item;
    },
    async deleteItem(itemId) {
      const res = await fetch(`/api/library/items/${encodeURIComponent(itemId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Failed to delete book (${res.status})`);
      }
      await useTreeStore.getState().loadTree();
    },
    async resolveItemCover(itemId) {
      const res = await fetch(
        `/api/library/items/${encodeURIComponent(itemId)}/resolve-cover`,
        { method: "POST" }
      );
      if (!res.ok) return null;
      const data = (await res.json().catch(() => ({}))) as { item?: LibraryItemRecord };
      return data.item ?? null;
    },
    async listAnnotations(opts) {
      const qs = new URLSearchParams();
      const targetRoom = opts?.room && opts.room !== ROOT_CABINET_PATH ? opts.room : effectiveRoom;
      if (targetRoom) qs.set("room", targetRoom);
      if (opts?.kind) qs.set("kind", opts.kind);
      const res = await fetch(`/api/library/annotations?${qs.toString()}`);
      if (!res.ok) return [];
      const data = (await res.json()) as { annotations?: ReadingAnnotation[] };
      return data.annotations ?? [];
    },
    async updateAnnotationNote(annotation, note) {
      const res = await fetch(
        `/api/library/items/${encodeURIComponent(annotation.itemId)}/annotations`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: annotation.id,
            kind: annotation.kind,
            cfi: annotation.cfi,
            chapterHref: annotation.chapterHref,
            chapterTitle: annotation.chapterTitle,
            quote: annotation.quote,
            note: note.trim() || null,
            color: annotation.color,
          }),
        }
      );
      if (!res.ok) throw new Error(`Failed to update note (${res.status})`);
      const data = (await res.json()) as { annotation: ReadingAnnotation };
      return data.annotation;
    },
    async deleteAnnotation(itemId, annotationId) {
      await fetch(
        `/api/library/items/${encodeURIComponent(itemId)}/annotations/${encodeURIComponent(annotationId)}`,
        { method: "DELETE" }
      );
    },
    async createShelf(room, name) {
      const res = await fetch("/api/library/shelves", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomPath: room && room !== ROOT_CABINET_PATH ? room : effectiveRoom,
          name,
        }),
      });
      if (!res.ok) throw new Error(`Failed to create shelf (${res.status})`);
      const data = (await res.json()) as { shelf: LibraryShelfRecord };
      return data.shelf;
    },
    async renameShelf(shelfId, name) {
      await fetch(`/api/library/shelves/${encodeURIComponent(shelfId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
    },
    async deleteShelf(shelfId) {
      await fetch(`/api/library/shelves/${encodeURIComponent(shelfId)}`, {
        method: "DELETE",
      });
    },
    async setShelfMembership(shelfId, itemId, present) {
      await fetch(`/api/library/shelves/${encodeURIComponent(shelfId)}/items`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId, present }),
      });
    },
    async listVocabulary(room) {
      const qs = new URLSearchParams();
      const targetRoom = room && room !== ROOT_CABINET_PATH ? room : effectiveRoom;
      if (targetRoom) qs.set("room", targetRoom);
      const res = await fetch(`/api/library/vocabulary?${qs.toString()}`);
      if (!res.ok) return [];
      const data = (await res.json()) as { words?: VocabularyRecord[] };
      return data.words ?? [];
    },
    async createVocabulary(entry) {
      const res = await fetch("/api/library/vocabulary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...entry,
          roomPath:
            entry.roomPath && entry.roomPath !== ROOT_CABINET_PATH
              ? entry.roomPath
              : effectiveRoom,
        }),
      });
      if (!res.ok) throw new Error(`Failed to save word (${res.status})`);
      const data = (await res.json()) as { word: VocabularyRecord };
      return data.word;
    },
    async deleteVocabulary(id) {
      await fetch(`/api/library/vocabulary/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    },
    async importFiles(files) {
      const targetDir = effectiveRoom || "";
      const uploadDirUrl = targetDir ? `/api/upload/${encodeVirtualPath(targetDir)}` : "/api/upload";
      const errors: string[] = [];
      for (const file of Array.from(files)) {
        const res = await fetch(
          `${uploadDirUrl}?name=${encodeURIComponent(file.name)}&type=${encodeURIComponent(file.type || "application/epub+zip")}`,
          {
            method: "PUT",
            body: file,
          }
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          errors.push(`${file.name}: ${body.error || `Upload failed (${res.status})`}`);
          continue;
        }
        const uploaded = (await res.json().catch(() => ({}))) as {
          path?: string;
          filename?: string;
        };
        const uploadedPath =
          uploaded.path ||
          (uploaded.filename
            ? targetDir
              ? `${targetDir}/${uploaded.filename}`
              : uploaded.filename
            : undefined);
        if (uploadedPath) {
          const idxRes = await fetch("/api/library/index", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: uploadedPath }),
          });
          if (!idxRes.ok) {
            const idxBody = (await idxRes.json().catch(() => ({}))) as { error?: string };
            errors.push(`${file.name}: ${idxBody.error || `Indexing failed (${idxRes.status})`}`);
          }
        }
      }
      await useTreeStore.getState().loadTree();
      if (errors.length > 0) {
        throw new Error(errors.join("; "));
      }
    },
    openItem(item, cfi) {
      if (item.kind === "rss_article") {
        opts?.onOpenRssArticle?.(item, cfi);
        return;
      }
      if (!item.virtualPath) return;
      openReadingFileInCabinet(item.virtualPath, cfi);
    },
    openNotesFile(notesPath) {
      void openMarkdownNotesInCabinet(notesPath);
    },
    askAgentAboutAnnotation(annotation) {
      const pagePath = annotation.itemVirtualPath || "";
      window.dispatchEvent(
        new CustomEvent("cabinet:open-editor-chat", {
          detail: {
            pagePath,
            initialPrompt: `Help me synthesize this highlight from "${annotation.itemTitle || pagePath}":\n\n> ${annotation.quote}${annotation.note ? `\n\nMy note: ${annotation.note}` : ""}`,
          },
        })
      );
    },
    lookupWord(word) {
      return lookupDictionaryWordInCabinet(word);
    },
    async listOpdsCatalogs() {
      const res = await fetch("/api/library/opds/catalogs");
      if (!res.ok) return [];
      const data = (await res.json()) as { catalogs?: OpdsCatalogRecord[] };
      return data.catalogs ?? [];
    },
    async addOpdsCatalog(input) {
      const res = await fetch("/api/library/opds/catalogs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Failed to add catalog (${res.status})`);
      }
      const data = (await res.json()) as { catalog: OpdsCatalogRecord };
      return data.catalog;
    },
    async deleteOpdsCatalog(id) {
      await fetch(`/api/library/opds/catalogs/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    },
    async browseOpdsFeed(url) {
      const res = await fetch(`/api/library/opds/browse?url=${encodeURIComponent(url)}`);
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Failed to load OPDS feed (${res.status})`);
      }
      const data = (await res.json()) as { feed: OpdsFeedRecord };
      return data.feed;
    },
    async downloadOpdsBook(input) {
      const targetRoom =
        input.roomPath && input.roomPath !== ROOT_CABINET_PATH
          ? input.roomPath
          : effectiveRoom;
      const res = await fetch("/api/library/opds/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: input.url,
          title: input.title,
          roomPath: targetRoom || undefined,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Failed to download book (${res.status})`);
      }
      const data = (await res.json()) as { item: LibraryItemRecord };
      await useTreeStore.getState().loadTree();
      return data.item;
    },
  };
}
