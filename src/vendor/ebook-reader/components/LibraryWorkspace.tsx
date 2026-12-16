"use client";
/* eslint-disable @next/next/no-img-element */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BookA,
  Bookmark,
  BookOpen,
  Check,
  ChevronRight,
  Compass,
  Download,
  FileText,
  Filter,
  FolderPlus,
  Heart,
  Highlighter,
  Layers,
  LayoutGrid,
  List as ListIcon,
  Loader2,
  MoreVertical,
  Play,
  Plus,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
  Upload,
} from "lucide-react";
import type {
  LibraryDataAdapter,
  LibraryItemRecord,
  LibraryShelfRecord,
  OpdsCatalogRecord,
  OpdsEntryRecord,
  OpdsFeedRecord,
  ReadingAnnotation,
  VocabularyRecord,
} from "../types";
import { resolveHighlightAccent } from "../foliate/styles";
import {
  createLibraryLoadCoordinator,
  type LibrarySyncIssue,
} from "../library-loader";

export type LibrarySubView = "library" | "shelves" | "workbench" | "discover";
type WorkbenchTab = "highlights" | "notes" | "vocabulary" | "bookmarks";
type SortMode = "recent" | "added" | "title" | "author";
type WorkbenchSort = "newest" | "oldest" | "book";

export interface LibraryWorkspaceProps {
  roomPath: string;
  adapter: LibraryDataAdapter;
  initialSubView?: LibrarySubView;
  onSubViewChange?: (subView: LibrarySubView) => void;
  className?: string;
  syncLabels?: { incomplete: string; failed: string; retry: string };
}

const COVER_PALETTES = [
  ["#2c3e50", "#1a252f"],
  ["#4a3728", "#2d2017"],
  ["#283c36", "#182622"],
  ["#3d2c4a", "#261a2e"],
  ["#4a2c2c", "#2e1a1a"],
  ["#2b3d4f", "#1b2836"],
];

function hashTitle(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function ClothboundCover({ title, author, kind }: { title: string; author: string; kind: string }) {
  const [from, to] = COVER_PALETTES[hashTitle(title) % COVER_PALETTES.length];
  return (
    <div
      className="flex h-full w-full flex-col justify-between p-3.5 text-stone-100 select-none"
      style={{
        background: `linear-gradient(155deg, ${from} 0%, ${to} 100%)`,
      }}
    >
      <div className="flex items-center justify-between text-[9px] uppercase tracking-widest text-stone-300/75">
        <span>{kind === "pdf" ? "PDF" : kind === "rss_article" ? "ARTICLE" : "EPUB"}</span>
        <span className="h-px flex-1 mx-2 bg-stone-300/20" />
      </div>
      <div className="my-auto py-2">
        <div className="line-clamp-4 font-serif text-sm font-semibold leading-snug tracking-tight text-stone-50">
          {title}
        </div>
      </div>
      <div className="truncate border-t border-stone-300/20 pt-2 text-[11px] text-stone-300/85">
        {author || "Unknown Author"}
      </div>
    </div>
  );
}

function formatDateStamp(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toISOString().slice(0, 10);
}

const DEFAULT_SYNC_LABELS = {
  incomplete: "Some folders could not be read. Existing books and reading data have been kept.",
  failed: "Library refresh failed. Your last loaded books are still available.",
  retry: "Retry",
};

export function LibraryWorkspace({
  roomPath,
  adapter,
  initialSubView = "library",
  onSubViewChange,
  className = "",
  syncLabels = DEFAULT_SYNC_LABELS,
}: LibraryWorkspaceProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [subView, setSubView] = useState<LibrarySubView>(initialSubView);
  const [items, setItems] = useState<LibraryItemRecord[]>([]);
  const [shelves, setShelves] = useState<LibraryShelfRecord[]>([]);
  const [annotations, setAnnotations] = useState<ReadingAnnotation[]>([]);
  const [words, setWords] = useState<VocabularyRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncIssue, setSyncIssue] = useState<LibrarySyncIssue>(null);
  const coordinator = useMemo(
    () =>
      createLibraryLoadCoordinator(adapter, {
        onItems: (nextItems, nextShelves) => {
          setItems(nextItems);
          setShelves(nextShelves);
        },
        onSyncIssue: setSyncIssue,
        onLoadingChange: setLoading,
        onWorkbenchData: (nextAnns, nextWords) => {
          setAnnotations(nextAnns);
          setWords(nextWords);
        },
      }),
    [adapter]
  );
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  // Library filters
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [filterOpen, setFilterOpen] = useState(false);
  const [kindFilter, setKindFilter] = useState<"all" | "epub" | "pdf" | "rss_article">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "unread" | "reading" | "finished">("all");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [activeShelfId, setActiveShelfId] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>("recent");

  // Shelves creation
  const [newShelfName, setNewShelfName] = useState("");
  const [shelfMenuBookId, setShelfMenuBookId] = useState<string | null>(null);

  // Permanent book deletion confirmation dialog
  const [deleteTarget, setDeleteTarget] = useState<LibraryItemRecord | null>(null);
  const [deletingBook, setDeletingBook] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteDialogRef = useRef<HTMLDialogElement | null>(null);

  // Background AI cover resolution for coverless ebooks
  const [resolvingCoverIds, setResolvingCoverIds] = useState<Record<string, boolean>>({});
  const attemptedCoverIdsRef = useRef<Set<string>>(new Set());
  const coverQueueRef = useRef<string[]>([]);
  const activeCoverWorkersRef = useRef(0);
  const coverGenRef = useRef(0);

  // Workbench state
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>("highlights");
  const [workbenchQuery, setWorkbenchQuery] = useState("");
  const [groupByBook, setGroupByBook] = useState(false);
  const [workbenchSort, setWorkbenchSort] = useState<WorkbenchSort>("newest");
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingNoteText, setEditingNoteText] = useState("");
  const [newWord, setNewWord] = useState("");
  const [newWordDef, setNewWordDef] = useState("");
  const [lookingUpWord, setLookingUpWord] = useState(false);

  // Discover (OPDS) state
  const opdsEnabled = Boolean(adapter.listOpdsCatalogs && adapter.browseOpdsFeed);
  const [opdsCatalogs, setOpdsCatalogs] = useState<OpdsCatalogRecord[]>([]);
  const [activeCatalogId, setActiveCatalogId] = useState<string | null>(null);
  const [opdsFeed, setOpdsFeed] = useState<OpdsFeedRecord | null>(null);
  const [opdsHistory, setOpdsHistory] = useState<string[]>([]);
  const [opdsLoading, setOpdsLoading] = useState(false);
  const [opdsError, setOpdsError] = useState<string | null>(null);
  const [opdsQuery, setOpdsQuery] = useState("");
  const [addCatalogOpen, setAddCatalogOpen] = useState(false);
  const [newCatalogName, setNewCatalogName] = useState("");
  const [newCatalogUrl, setNewCatalogUrl] = useState("");
  const [downloadingUrls, setDownloadingUrls] = useState<Record<string, boolean>>({});
  const [downloadedItems, setDownloadedItems] = useState<Record<string, LibraryItemRecord>>({});

  useEffect(() => {
    setSubView(initialSubView);
  }, [initialSubView]);

  const selectSubView = useCallback(
    (next: LibrarySubView) => {
      setSubView(next);
      if (next !== "library") setActiveShelfId(null);
      onSubViewChange?.(next);
    },
    [onSubViewChange]
  );

  const browseOpdsUrl = useCallback(
    async (url: string, pushCurrentToHistory = false) => {
      if (!adapter.browseOpdsFeed) return;
      setOpdsLoading(true);
      setOpdsError(null);
      if (pushCurrentToHistory && opdsFeed?.feedUrl) {
        setOpdsHistory((prev) => [...prev, opdsFeed.feedUrl]);
      }
      try {
        const feed = await adapter.browseOpdsFeed(url);
        setOpdsFeed(feed);
      } catch (err) {
        setOpdsError(err instanceof Error ? err.message : "Failed to load OPDS catalog");
      } finally {
        setOpdsLoading(false);
      }
    },
    [adapter, opdsFeed?.feedUrl]
  );

  useEffect(() => {
    if (subView !== "discover" || !opdsEnabled || !adapter.listOpdsCatalogs) return;
    if (opdsCatalogs.length > 0) return;
    let cancelled = false;
    setOpdsLoading(true);
    void adapter
      .listOpdsCatalogs()
      .then((cats) => {
        if (cancelled) return;
        setOpdsCatalogs(cats);
        if (cats.length > 0) {
          setActiveCatalogId(cats[0].id);
          void browseOpdsUrl(cats[0].url, false);
        } else {
          setOpdsLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setOpdsError(err instanceof Error ? err.message : "Failed to load catalogs");
          setOpdsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [adapter, browseOpdsUrl, opdsCatalogs.length, opdsEnabled, subView]);

  const handleAddOpdsCatalog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adapter.addOpdsCatalog || !newCatalogName.trim() || !newCatalogUrl.trim()) return;
    setOpdsError(null);
    try {
      const created = await adapter.addOpdsCatalog({
        name: newCatalogName.trim(),
        url: newCatalogUrl.trim(),
      });
      setOpdsCatalogs((prev) => [...prev, created]);
      setActiveCatalogId(created.id);
      setNewCatalogName("");
      setNewCatalogUrl("");
      setAddCatalogOpen(false);
      setOpdsHistory([]);
      await browseOpdsUrl(created.url, false);
    } catch (err) {
      setOpdsError(err instanceof Error ? err.message : "Failed to add catalog");
    }
  };

  const handleDownloadOpdsEntry = async (entry: OpdsEntryRecord) => {
    if (!adapter.downloadOpdsBook || !entry.epubUrl) return;
    const url = entry.epubUrl;
    setDownloadingUrls((prev) => ({ ...prev, [url]: true }));
    setOpdsError(null);
    try {
      const item = await adapter.downloadOpdsBook({
        url,
        title: entry.title,
        roomPath,
      });
      setDownloadedItems((prev) => ({ ...prev, [url]: item }));
      setItems((prev) => [item, ...prev.filter((x) => x.id !== item.id)]);
    } catch (err) {
      setOpdsError(err instanceof Error ? err.message : "Failed to download book");
    } finally {
      setDownloadingUrls((prev) => ({ ...prev, [url]: false }));
    }
  };

  const filteredOpdsEntries = useMemo(() => {
    const entries = opdsFeed?.entries ?? [];
    const q = opdsQuery.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.author.toLowerCase().includes(q) ||
        (e.summary || "").toLowerCase().includes(q)
    );
  }, [opdsFeed?.entries, opdsQuery]);

  const loadAll = useCallback(
    async (sync = false) => {
      await coordinator.loadLibrary(roomPath, { forceSyncOnly: sync });
      if (subView === "workbench") {
        await coordinator.loadWorkbench(roomPath, true);
      }
    },
    [coordinator, roomPath, subView]
  );

  // Cached-first mount (`sync=0`) followed by one background sync (`sync=1`) per room.
  useEffect(() => {
    const coverGen = coverGenRef;
    coverGen.current++;
    coverQueueRef.current = [];
    attemptedCoverIdsRef.current.clear();
    setResolvingCoverIds({});
    setItems([]);
    setShelves([]);
    setAnnotations([]);
    setWords([]);
    setSyncIssue(null);
    void coordinator.loadLibrary(roomPath);
    return () => {
      coverGen.current++;
      coordinator.invalidate();
    };
  }, [coordinator, roomPath]);

  // Automatically ask the default AI agent to find or generate covers for ebooks
  // that have no embedded cover, bounded to 2 concurrent requests.
  useEffect(() => {
    const resolveCover = adapter.resolveItemCover;
    if (!resolveCover) return;
    const gen = coverGenRef.current;

    let enqueued = false;
    for (const item of items) {
      if (
        (item.kind === "epub" || item.kind === "pdf") &&
        !item.coverUrl &&
        !attemptedCoverIdsRef.current.has(item.id)
      ) {
        attemptedCoverIdsRef.current.add(item.id);
        coverQueueRef.current.push(item.id);
        enqueued = true;
      }
    }
    if (!enqueued) return;

    const drain = () => {
      while (activeCoverWorkersRef.current < 2 && coverQueueRef.current.length > 0) {
        const nextId = coverQueueRef.current.shift();
        if (!nextId) break;
        activeCoverWorkersRef.current++;
        setResolvingCoverIds((prev) => ({ ...prev, [nextId]: true }));
        void resolveCover(nextId)
          .then((updated) => {
            if (coverGenRef.current !== gen || !updated?.coverUrl) return;
            setItems((prev) =>
              prev.map((it) =>
                it.id === updated.id
                  ? { ...it, coverUrl: updated.coverUrl, updatedAt: updated.updatedAt }
                  : it
              )
            );
          })
          .catch(() => {
            // Keep fallback cover silently on failure.
          })
          .finally(() => {
            activeCoverWorkersRef.current = Math.max(0, activeCoverWorkersRef.current - 1);
            if (coverGenRef.current === gen) {
              setResolvingCoverIds((prev) => {
                if (!prev[nextId]) return prev;
                const copy = { ...prev };
                delete copy[nextId];
                return copy;
              });
              drain();
            }
          });
      }
    };

    drain();
  }, [adapter, items]);

  // Sync native confirmation <dialog> open state with deleteTarget.
  useEffect(() => {
    const dlg = deleteDialogRef.current;
    if (!dlg) return;
    if (deleteTarget) {
      if (!dlg.open) {
        if (typeof dlg.showModal === "function") dlg.showModal();
        else dlg.setAttribute("open", "");
      }
    } else if (dlg.open) {
      if (typeof dlg.close === "function") dlg.close();
      else dlg.removeAttribute("open");
    }
  }, [deleteTarget]);

  const handleConfirmDeleteBook = useCallback(async () => {
    if (!deleteTarget || !adapter.deleteItem || deletingBook) return;
    setDeletingBook(true);
    setDeleteError(null);
    const targetId = deleteTarget.id;
    try {
      await adapter.deleteItem(targetId);
      setItems((prev) => prev.filter((it) => it.id !== targetId));
      setShelves((prev) =>
        prev.map((sh) => ({
          ...sh,
          itemIds: sh.itemIds.filter((id) => id !== targetId),
        }))
      );
      setAnnotations((prev) => prev.filter((a) => a.itemId !== targetId));
      setDeleteTarget(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Failed to delete book");
    } finally {
      setDeletingBook(false);
    }
  }, [adapter, deleteTarget, deletingBook]);

  // Defer Workbench (annotations + vocabulary) fetches until the Workbench tab is opened.
  useEffect(() => {
    if (subView !== "workbench") return;
    void coordinator.loadWorkbench(roomPath);
  }, [coordinator, roomPath, subView]);

  const handleFilesSelected = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) => /\.(epub|pdf)$/i.test(f.name));
      if (list.length === 0) {
        setImportError("Please select an .epub or .pdf file.");
        return;
      }
      setImporting(true);
      setImportError(null);
      try {
        await adapter.importFiles(list);
        await loadAll(true);
      } catch (err) {
        setImportError(err instanceof Error ? err.message : "Failed to import book");
        await loadAll(true).catch(() => {});
      } finally {
        setImporting(false);
      }
    },
    [adapter, loadAll]
  );

  const handleToggleFavorite = useCallback(
    async (item: LibraryItemRecord, e: React.MouseEvent) => {
      e.stopPropagation();
      const updated = await adapter.updateItem(item.id, { favorite: !item.favorite });
      setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    },
    [adapter]
  );

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = items.filter((it) => {
      if (kindFilter !== "all" && it.kind !== kindFilter) return false;
      if (statusFilter !== "all" && it.status !== statusFilter) return false;
      if (favoritesOnly && !it.favorite) return false;
      if (activeShelfId && !it.shelfIds.includes(activeShelfId)) return false;
      if (q) {
        const hay = `${it.title} ${it.author} ${it.series ?? ""} ${it.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (sortMode === "title") return a.title.localeCompare(b.title);
      if (sortMode === "author") return (a.author || "").localeCompare(b.author || "");
      if (sortMode === "added") return (b.addedAt || "").localeCompare(a.addedAt || "");
      return (b.lastOpenedAt || b.addedAt || "").localeCompare(a.lastOpenedAt || a.addedAt || "");
    });
  }, [items, kindFilter, statusFilter, favoritesOnly, activeShelfId, query, sortMode]);

  const filteredWorkbenchAnnotations = useMemo(() => {
    const q = workbenchQuery.trim().toLowerCase();
    const list = annotations.filter((a) => {
      if (workbenchTab === "highlights" && a.kind !== "highlight") return false;
      if (workbenchTab === "notes" && a.kind !== "note" && !a.note?.trim()) return false;
      if (workbenchTab === "bookmarks" && a.kind !== "bookmark") return false;
      if (q) {
        const hay = `${a.quote} ${a.note ?? ""} ${a.itemTitle ?? ""} ${a.itemAuthor ?? ""} ${a.chapterTitle ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (workbenchSort === "oldest") return a.createdAt.localeCompare(b.createdAt);
      if (workbenchSort === "book") {
        return (a.itemTitle || "").localeCompare(b.itemTitle || "") || b.createdAt.localeCompare(a.createdAt);
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [annotations, workbenchTab, workbenchQuery, workbenchSort]);

  const groupedAnnotations = useMemo(() => {
    if (!groupByBook) return null;
    const map = new Map<string, { title: string; author: string; list: ReadingAnnotation[] }>();
    for (const ann of filteredWorkbenchAnnotations) {
      const key = ann.itemId;
      const entry = map.get(key) ?? {
        title: ann.itemTitle || "Untitled Book",
        author: ann.itemAuthor || "",
        list: [],
      };
      entry.list.push(ann);
      map.set(key, entry);
    }
    return Array.from(map.entries());
  }, [filteredWorkbenchAnnotations, groupByBook]);

  const filteredWords = useMemo(() => {
    const q = workbenchQuery.trim().toLowerCase();
    if (!q) return words;
    return words.filter((w) =>
      `${w.word} ${w.definition ?? ""} ${w.contextQuote ?? ""} ${w.itemTitle ?? ""}`
        .toLowerCase()
        .includes(q)
    );
  }, [words, workbenchQuery]);

  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  const uniqueAnnotatedBooksCount = useMemo(
    () => new Set(filteredWorkbenchAnnotations.map((a) => a.itemId)).size,
    [filteredWorkbenchAnnotations]
  );

  const handleCreateShelf = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newShelfName.trim()) return;
    const created = await adapter.createShelf(roomPath, newShelfName.trim());
    setShelves((prev) => [...prev, created]);
    setNewShelfName("");
  };

  const handleToggleShelfMembership = async (shelfId: string, item: LibraryItemRecord) => {
    const present = !item.shelfIds.includes(shelfId);
    await adapter.setShelfMembership(shelfId, item.id, present);
    await loadAll(false);
  };

  const handleSaveWordForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWord.trim()) return;
    const created = await adapter.createVocabulary({
      roomPath,
      word: newWord.trim(),
      definition: newWordDef.trim() || null,
    });
    setWords((prev) => [created, ...prev]);
    setNewWord("");
    setNewWordDef("");
  };

  const activeShelf = activeShelfId ? shelves.find((s) => s.id === activeShelfId) ?? null : null;

  return (
    <div
      className={`flex h-full min-h-0 flex-col bg-background text-foreground ${className}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files?.length) {
          void handleFilesSelected(e.dataTransfer.files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".epub,.pdf"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleFilesSelected(e.target.files);
            e.target.value = "";
          }
        }}
      />

      {/* Top Sub-View Bar (Library · Shelves · Workbench + Search) */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3">
        <nav aria-label="Library sections" className="flex items-center gap-1 rounded-lg bg-muted/50 p-1">
          {(
            [
              ["library", "Library", BookOpen],
              ["shelves", "Shelves", Layers],
              ["workbench", "Workbench", Highlighter],
              ...(opdsEnabled ? ([["discover", "Discover", Compass]] as const) : []),
            ] as const
          ).map(([id, label, Icon]) => {
            const active = subView === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => selectSubView(id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-background text-foreground shadow-xs ring-1 ring-border/70"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>

        <div className="relative min-w-52 flex-1 max-w-md">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={
              subView === "workbench"
                ? workbenchQuery
                : subView === "discover"
                  ? opdsQuery
                  : query
            }
            onChange={(e) => {
              if (subView === "workbench") setWorkbenchQuery(e.target.value);
              else if (subView === "discover") setOpdsQuery(e.target.value);
              else setQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                subView === "discover" &&
                opdsQuery.trim() &&
                opdsFeed?.searchUrl &&
                opdsFeed.searchUrl.includes("{searchTerms}")
              ) {
                const target = opdsFeed.searchUrl.replace(
                  "{searchTerms}",
                  encodeURIComponent(opdsQuery.trim())
                );
                void browseOpdsUrl(target, true);
              }
            }}
            placeholder={
              subView === "workbench"
                ? "Search highlights, notes, or bookmarks"
                : subView === "discover"
                  ? "Filter or search OPDS catalog..."
                  : "Search books, authors, or tags"
            }
            className="h-8 w-full rounded-md border bg-muted/30 ps-8 pe-3 text-xs outline-none transition-colors focus:border-primary focus:bg-background"
          />
        </div>
      </header>

      {dragOver && (
        <div className="mx-5 mt-3 flex items-center justify-center gap-2 rounded-lg border-2 border-dashed border-primary bg-primary/5 py-4 text-xs font-medium text-primary">
          <Upload className="h-4 w-4" />
          <span>Drop EPUB or PDF files to import into this room</span>
        </div>
      )}

      {importError && (
        <div
          role="alert"
          className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span>{importError}</span>
          <button
            type="button"
            onClick={() => setImportError(null)}
            className="rounded px-1.5 py-0.5 hover:bg-destructive/15"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Scrollable Surface */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 [overscroll-behavior:contain] [scrollbar-gutter:stable]">
        {/* ── LIBRARY GRID VIEW ─────────────────────────────────────────── */}
        {subView === "library" && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">
                  {activeShelf ? activeShelf.name : "Library"}
                </h1>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {filteredItems.length} {filteredItems.length === 1 ? "book" : "books"}
                  {activeShelf && (
                    <button
                      type="button"
                      onClick={() => setActiveShelfId(null)}
                      className="ms-2 underline hover:text-foreground"
                    >
                      Show all books
                    </button>
                  )}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground shadow-xs transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{importing ? "Importing..." : "Add Books"}</span>
                </button>
                <button
                  type="button"
                  title={viewMode === "grid" ? "Switch to list view" : "Switch to grid view"}
                  onClick={() => setViewMode((m) => (m === "grid" ? "list" : "grid"))}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {viewMode === "grid" ? (
                    <LayoutGrid className="h-3.5 w-3.5" />
                  ) : (
                    <ListIcon className="h-3.5 w-3.5" />
                  )}
                </button>
                <button
                  type="button"
                  title="Filter & sort"
                  onClick={() => setFilterOpen((v) => !v)}
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-md border transition-colors ${
                    filterOpen || kindFilter !== "all" || statusFilter !== "all" || favoritesOnly
                      ? "border-primary bg-primary/10 text-foreground"
                      : "bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Filter className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {filterOpen && (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/30 p-3 text-xs">
                <label className="flex items-center gap-1.5">
                  <span className="text-muted-foreground">Format</span>
                  <select
                    value={kindFilter}
                    onChange={(e) =>
                      setKindFilter(e.target.value as "all" | "epub" | "pdf" | "rss_article")
                    }
                    className="rounded border bg-background px-2 py-1 text-xs"
                  >
                    <option value="all">All</option>
                    <option value="epub">EPUB</option>
                    <option value="pdf">PDF</option>
                    <option value="rss_article">Saved Articles</option>
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  <span className="text-muted-foreground">Status</span>
                  <select
                    value={statusFilter}
                    onChange={(e) =>
                      setStatusFilter(e.target.value as "all" | "unread" | "reading" | "finished")
                    }
                    className="rounded border bg-background px-2 py-1 text-xs"
                  >
                    <option value="all">All</option>
                    <option value="unread">Unread</option>
                    <option value="reading">Reading</option>
                    <option value="finished">Finished</option>
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  <span className="text-muted-foreground">Sort</span>
                  <select
                    value={sortMode}
                    onChange={(e) => setSortMode(e.target.value as SortMode)}
                    className="rounded border bg-background px-2 py-1 text-xs"
                  >
                    <option value="recent">Last Read</option>
                    <option value="added">Recently Added</option>
                    <option value="title">Title</option>
                    <option value="author">Author</option>
                  </select>
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={favoritesOnly}
                    onChange={(e) => setFavoritesOnly(e.target.checked)}
                  />
                  <span>Favorites only</span>
                </label>
              </div>
            )}

            {syncIssue && (
              <div role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                {syncLabels[syncIssue]}
                <button type="button" className="ms-3 underline focus-visible:outline" disabled={loading} onClick={() => void loadAll(true)}>{syncLabels.retry}</button>
              </div>
            )}
            {loading ? (
              <div className="py-16 text-center text-xs text-muted-foreground">
                Scanning room library…
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed py-16 text-center">
                <BookOpen className="mb-3 h-8 w-8 text-muted-foreground/60" />
                <p className="text-sm font-medium">No books in this view yet</p>
                <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                  Drop an <code>.epub</code> or <code>.pdf</code> anywhere in your room or click{" "}
                  <strong>Add Books</strong> to start reading.
                </p>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Books</span>
                </button>
              </div>
            ) : viewMode === "grid" ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-5">
                {filteredItems.map((item) => {
                  const pct = Math.round((item.progress?.fraction ?? 0) * 100);
                  return (
                    <article
                      key={item.id}
                      className="group relative flex flex-col"
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => adapter.openItem(item)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            adapter.openItem(item);
                          }
                        }}
                        className="relative aspect-[2/3] w-full cursor-pointer overflow-hidden rounded-md border bg-muted shadow-xs transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:shadow-md"
                      >
                        {item.coverUrl ? (
                          <img
                            src={item.coverUrl}
                            alt={item.title}
                            loading="lazy"
                            className="block h-full w-full object-cover"
                          />
                        ) : (
                          <ClothboundCover
                            title={item.title}
                            author={item.author}
                            kind={item.kind}
                          />
                        )}

                        {/* Top-right hover actions (delete + favorite) */}
                        <div className="absolute end-2 top-2 z-10 flex items-center gap-1">
                          {adapter.deleteItem && (
                            <button
                              type="button"
                              title="Delete book"
                              aria-label={`Delete ${item.title}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setDeleteError(null);
                                setDeleteTarget(item);
                              }}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-xs bg-background/90 text-foreground opacity-0 shadow-xs transition-opacity hover:bg-destructive hover:text-destructive-foreground focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={item.favorite ? "Remove from favorites" : "Add to favorites"}
                            onClick={(e) => void handleToggleFavorite(item, e)}
                            className={`inline-flex h-6 w-6 items-center justify-center rounded-xs shadow-xs transition-opacity focus-visible:opacity-100 ${
                              item.favorite
                                ? "bg-primary text-primary-foreground opacity-100"
                                : "bg-background/90 text-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                            }`}
                          >
                            <Heart
                              className="h-3.5 w-3.5"
                              fill={item.favorite ? "currentColor" : "none"}
                            />
                          </button>
                        </div>

                        {/* Subtle cover-fetching indicator while default AI agent resolves cover */}
                        {!item.coverUrl && resolvingCoverIds[item.id] && (
                          <span
                            role="status"
                            className="absolute bottom-2 end-2 z-10 inline-flex items-center gap-1 rounded-xs bg-zinc-900/80 px-1.5 py-0.5 text-[10px] font-medium text-stone-100 shadow-xs backdrop-blur-xs"
                          >
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            <span>Finding cover…</span>
                          </span>
                        )}

                        {/* Bottom-left quick resume badge */}
                        {pct > 0 && pct < 98 && (
                          <span
                            title={`Resume (${pct}%)`}
                            className="absolute bottom-2.5 start-2 inline-flex h-6 w-6 items-center justify-center rounded-xs bg-zinc-900/90 text-primary shadow-xs"
                          >
                            <Play className="h-3 w-3" fill="currentColor" />
                          </span>
                        )}

                        {/* Flush bottom progress bar */}
                        {pct > 0 && (
                          <div className="absolute inset-x-0 bottom-0 h-1 bg-black/35">
                            <div
                              className="h-full bg-primary transition-[width]"
                              style={{ width: `${Math.max(3, pct)}%` }}
                            />
                          </div>
                        )}
                      </div>

                      <div className="mt-2 flex items-start justify-between gap-1">
                        <button
                          type="button"
                          onClick={() => adapter.openItem(item)}
                          className="min-w-0 flex-1 text-start"
                        >
                          <h2 className="line-clamp-2 text-xs font-medium leading-snug text-foreground">
                            {item.title}
                          </h2>
                          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                            {item.author || (item.kind === "pdf" ? "PDF Document" : "Unknown Author")}
                          </p>
                        </button>

                        {shelves.length > 0 && (
                          <div className="relative">
                            <button
                              type="button"
                              title="Assign to shelf"
                              onClick={(e) => {
                                e.stopPropagation();
                                setShelfMenuBookId((cur) => (cur === item.id ? null : item.id));
                              }}
                              className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover:opacity-100"
                            >
                              <MoreVertical className="h-3.5 w-3.5" />
                            </button>
                            {shelfMenuBookId === item.id && (
                              <div className="absolute end-0 top-7 z-30 w-44 rounded-lg border bg-popover p-1.5 text-xs shadow-lg">
                                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                                  Shelves
                                </div>
                                {shelves.map((sh) => {
                                  const member = item.shelfIds.includes(sh.id);
                                  return (
                                    <button
                                      key={sh.id}
                                      type="button"
                                      onClick={() => void handleToggleShelfMembership(sh.id, item)}
                                      className="flex w-full items-center justify-between rounded px-2 py-1.5 text-start hover:bg-accent"
                                    >
                                      <span className="truncate">{sh.name}</span>
                                      {member && <span className="text-primary font-bold">✓</span>}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div className="divide-y rounded-lg border">
                {filteredItems.map((item) => {
                  const pct = Math.round((item.progress?.fraction ?? 0) * 100);
                  return (
                    <article
                      key={item.id}
                      onClick={() => adapter.openItem(item)}
                      className="group flex cursor-pointer items-center gap-3 p-3 transition-colors hover:bg-accent/50"
                    >
                      <div className="relative h-12 w-8 shrink-0 overflow-hidden rounded border bg-muted">
                        {item.coverUrl ? (
                          <img src={item.coverUrl} alt="" className="h-full w-full object-cover" />
                        ) : resolvingCoverIds[item.id] ? (
                          <div className="flex h-full w-full items-center justify-center text-muted-foreground">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          </div>
                        ) : (
                          <div className="flex h-full w-full items-center justify-center text-[9px] font-semibold uppercase text-muted-foreground">
                            {item.kind}
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{item.title}</div>
                        <div className="truncate text-xs text-muted-foreground">
                          {item.author || "Unknown Author"}
                          {item.virtualPath ? ` · ${item.virtualPath}` : ""}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
                        {pct > 0 && <span className="tabular-nums">{pct}%</span>}
                        {item.annotationCount > 0 && (
                          <span>{item.annotationCount} highlights</span>
                        )}
                        {adapter.deleteItem && (
                          <button
                            type="button"
                            title="Delete book"
                            aria-label={`Delete ${item.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteError(null);
                              setDeleteTarget(item);
                            }}
                            className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={item.favorite ? "Remove from favorites" : "Add to favorites"}
                          onClick={(e) => void handleToggleFavorite(item, e)}
                          className={item.favorite ? "text-primary" : "hover:text-foreground"}
                        >
                          <Heart className="h-3.5 w-3.5" fill={item.favorite ? "currentColor" : "none"} />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ── SHELVES VIEW ──────────────────────────────────────────────── */}
        {subView === "shelves" && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">Shelves</h1>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Organize books into virtual collections without moving files out of your rooms.
                </p>
              </div>
              <form onSubmit={(e) => void handleCreateShelf(e)} className="flex items-center gap-2">
                <input
                  type="text"
                  value={newShelfName}
                  onChange={(e) => setNewShelfName(e.target.value)}
                  placeholder="New shelf name..."
                  className="h-8 rounded-md border bg-background px-2.5 text-xs outline-none focus:border-primary"
                />
                <button
                  type="submit"
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  <span>Create Shelf</span>
                </button>
              </form>
            </div>

            {shelves.length === 0 ? (
              <div className="rounded-xl border border-dashed py-14 text-center text-xs text-muted-foreground">
                No shelves yet. Create a shelf above, then assign books from the Library grid.
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
                {shelves.map((shelf) => (
                  <article
                    key={shelf.id}
                    className="group overflow-hidden rounded-lg border bg-card transition-shadow hover:shadow-md"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setActiveShelfId(shelf.id);
                        setSubView("library");
                      }}
                      className="block w-full text-start"
                    >
                      <div className="grid h-36 grid-cols-2 grid-rows-2 gap-0.5 bg-muted/60">
                        {[0, 1, 2, 3].map((slot) => (
                          <div key={slot} className="overflow-hidden bg-muted">
                            {shelf.coverUrls[slot] ? (
                              <img
                                src={shelf.coverUrls[slot]}
                                alt=""
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="h-full w-full bg-muted/50" />
                            )}
                          </div>
                        ))}
                      </div>
                    </button>
                    <div className="flex items-center justify-between gap-2 p-3">
                      <button
                        type="button"
                        onClick={() => {
                          setActiveShelfId(shelf.id);
                          setSubView("library");
                        }}
                        className="min-w-0 flex-1 text-start"
                      >
                        <h2 className="truncate text-sm font-semibold">{shelf.name}</h2>
                        <p className="text-xs text-muted-foreground">
                          {shelf.itemIds.length} {shelf.itemIds.length === 1 ? "book" : "books"}
                        </p>
                      </button>
                      <button
                        type="button"
                        title="Delete shelf"
                        onClick={async () => {
                          await adapter.deleteShelf(shelf.id);
                          setShelves((prev) => prev.filter((s) => s.id !== shelf.id));
                        }}
                        className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ── WORKBENCH VIEW (Theorem-inspired Highlights / Notes / Words / Bookmarks) ── */}
        {subView === "workbench" && (
          <div className="mx-auto max-w-4xl space-y-5">
            <div>
              <h1 className="text-2xl font-semibold tracking-tight">Workbench</h1>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {workbenchTab === "vocabulary"
                  ? `${filteredWords.length} saved ${filteredWords.length === 1 ? "word" : "words"}`
                  : `${filteredWorkbenchAnnotations.length} ${workbenchTab} from ${uniqueAnnotatedBooksCount} ${
                      uniqueAnnotatedBooksCount === 1 ? "book" : "books"
                    }`}
              </p>
            </div>

            {/* Workbench 4-tab bar + Group by Book + Sort */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div role="tablist" className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ["highlights", "Highlights", Highlighter],
                    ["notes", "Notes", StickyNote],
                    ["vocabulary", "Words", BookOpen],
                    ["bookmarks", "Bookmarks", Bookmark],
                  ] as const
                ).map(([tabId, label, Icon]) => {
                  const active = workbenchTab === tabId;
                  return (
                    <button
                      key={tabId}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setWorkbenchTab(tabId)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? "border-b-2 border-b-primary bg-accent/70 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              {workbenchTab !== "vocabulary" && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    title="Group by book"
                    onClick={() => setGroupByBook((v) => !v)}
                    className={`inline-flex h-8 w-8 items-center justify-center rounded-md border transition-colors ${
                      groupByBook
                        ? "border-primary bg-primary/10 text-foreground"
                        : "bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Layers className="h-3.5 w-3.5" />
                  </button>
                  <select
                    value={workbenchSort}
                    onChange={(e) => setWorkbenchSort(e.target.value as WorkbenchSort)}
                    className="h-8 rounded-md border bg-background px-2.5 text-xs outline-none"
                  >
                    <option value="newest">Newest First</option>
                    <option value="oldest">Oldest First</option>
                    <option value="book">By Book</option>
                  </select>
                </div>
              )}
            </div>

            {/* Words Tab */}
            {workbenchTab === "vocabulary" ? (
              <div className="space-y-4">
                <form
                  onSubmit={(e) => void handleSaveWordForm(e)}
                  className="flex flex-wrap gap-2 rounded-lg border bg-muted/20 p-3"
                >
                  <input
                    type="text"
                    value={newWord}
                    onChange={(e) => setNewWord(e.target.value)}
                    placeholder="Add a word..."
                    className="h-8 w-44 rounded-md border bg-background px-2.5 text-xs outline-none focus:border-primary"
                  />
                  <input
                    type="text"
                    value={newWordDef}
                    onChange={(e) => setNewWordDef(e.target.value)}
                    placeholder="Definition or note (optional)"
                    className="h-8 min-w-52 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none focus:border-primary"
                  />
                  {adapter.lookupWord && (
                    <button
                      type="button"
                      disabled={!newWord.trim() || lookingUpWord}
                      onClick={async () => {
                        if (!adapter.lookupWord || !newWord.trim()) return;
                        setLookingUpWord(true);
                        try {
                          const entry = await adapter.lookupWord(newWord.trim());
                          const def = entry?.meanings?.[0]?.definitions?.[0]?.definition;
                          if (def) setNewWordDef(def);
                        } finally {
                          setLookingUpWord(false);
                        }
                      }}
                      className="inline-flex h-8 items-center gap-1 rounded-md border bg-background px-2.5 text-xs font-medium hover:bg-accent disabled:opacity-50"
                    >
                      <BookA className="h-3.5 w-3.5" />
                      <span>{lookingUpWord ? "Looking up..." : "Define"}</span>
                    </button>
                  )}
                  <button
                    type="submit"
                    className="h-8 rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground"
                  >
                    Save Word
                  </button>
                </form>

                {filteredWords.length === 0 ? (
                  <p className="py-10 text-center text-xs text-muted-foreground">
                    No saved words yet. Select a word while reading an EPUB and click <strong>+Word</strong>, or add one above.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {filteredWords.map((w) => (
                      <article
                        key={w.id}
                        className="flex items-start justify-between gap-3 rounded-lg border bg-card p-4"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-2">
                            <span className="font-serif text-base font-semibold">{w.word}</span>
                            {w.phonetic && (
                              <span className="text-xs text-muted-foreground">{w.phonetic}</span>
                            )}
                            <span className="ms-auto font-mono text-[11px] text-muted-foreground">
                              {formatDateStamp(w.createdAt)}
                            </span>
                          </div>
                          {w.definition && (
                            <p className="mt-1 text-xs text-foreground/90">{w.definition}</p>
                          )}
                          {w.contextQuote && (
                            <p className="mt-1.5 font-serif text-xs italic text-muted-foreground">
                              “{w.contextQuote}”
                            </p>
                          )}
                          {w.itemTitle && (
                            <p className="mt-1 text-[11px] text-muted-foreground">{w.itemTitle}</p>
                          )}
                        </div>
                        <button
                          type="button"
                          title="Delete word"
                          onClick={async () => {
                            await adapter.deleteVocabulary(w.id);
                            setWords((prev) => prev.filter((x) => x.id !== w.id));
                          }}
                          className="rounded p-1 text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </article>
                    ))}
                  </div>
                )}
              </div>
            ) : filteredWorkbenchAnnotations.length === 0 ? (
              <div className="rounded-xl border border-dashed py-14 text-center text-xs text-muted-foreground">
                No {workbenchTab} match your filter yet. Open a book and highlight passages to populate your Workbench.
              </div>
            ) : (
              (() => {
                const renderCard = (ann: ReadingAnnotation) => {
                  const book = itemById.get(ann.itemId);
                  const accent =
                    ann.kind === "bookmark" ? "#f59e0b" : resolveHighlightAccent(ann.color);
                  const isEditing = editingNoteId === ann.id;
                  return (
                    <article
                      key={ann.id}
                      className="relative rounded-lg border bg-card p-4 ps-5 text-card-foreground shadow-2xs"
                    >
                      {/* Left color accent bar (Theorem Workbench signature) */}
                      <span
                        aria-hidden
                        className="absolute inset-y-0 start-0 w-1 rounded-s-lg"
                        style={{ backgroundColor: accent }}
                      />

                      <div className="mb-2.5 flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => book && adapter.openItem(book, ann.cfi)}
                            className="block truncate text-start text-xs font-medium text-foreground hover:underline"
                          >
                            {ann.itemTitle || "Untitled Book"}
                            {ann.itemAuthor && (
                              <span className="font-normal text-muted-foreground">
                                {" "}
                                · {ann.itemAuthor}
                              </span>
                            )}
                          </button>
                          <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                            {formatDateStamp(ann.updatedAt || ann.createdAt)}
                            {ann.chapterTitle ? ` · ${ann.chapterTitle}` : ""}
                          </div>
                        </div>

                        <div className="relative shrink-0">
                          <button
                            type="button"
                            aria-label="Annotation actions"
                            onClick={() =>
                              setOpenMenuId((cur) => (cur === ann.id ? null : ann.id))
                            }
                            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <MoreVertical className="h-4 w-4" />
                          </button>
                          {openMenuId === ann.id && (
                            <div className="absolute end-0 top-8 z-30 w-44 rounded-lg border bg-popover p-1 text-xs shadow-lg">
                              {book && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuId(null);
                                    adapter.openItem(book, ann.cfi);
                                  }}
                                  className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-start hover:bg-accent"
                                >
                                  <BookOpen className="h-3.5 w-3.5" />
                                  <span>Open in book</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setEditingNoteId(ann.id);
                                  setEditingNoteText(ann.note ?? "");
                                }}
                                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-start hover:bg-accent"
                              >
                                <StickyNote className="h-3.5 w-3.5" />
                                <span>{ann.note ? "Edit note" : "Add note"}</span>
                              </button>
                              {book?.notesMdPath && adapter.openNotesFile && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuId(null);
                                    adapter.openNotesFile?.(book.notesMdPath!);
                                  }}
                                  className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-start hover:bg-accent"
                                >
                                  <FileText className="h-3.5 w-3.5" />
                                  <span>Open Markdown notes</span>
                                </button>
                              )}
                              {adapter.askAgentAboutAnnotation && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenuId(null);
                                    adapter.askAgentAboutAnnotation?.(ann);
                                  }}
                                  className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-start hover:bg-accent"
                                >
                                  <Sparkles className="h-3.5 w-3.5" />
                                  <span>Ask Agent</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={async () => {
                                  setOpenMenuId(null);
                                  await adapter.deleteAnnotation(ann.itemId, ann.id);
                                  setAnnotations((prev) => prev.filter((x) => x.id !== ann.id));
                                }}
                                className="flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-start text-destructive hover:bg-destructive/10"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>Delete</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      {ann.quote && (
                        <blockquote
                          onClick={() => book && adapter.openItem(book, ann.cfi)}
                          className="cursor-pointer ps-3 font-serif text-sm leading-relaxed text-foreground/95"
                        >
                          {ann.quote}
                        </blockquote>
                      )}

                      {isEditing ? (
                        <div className="mt-3 space-y-2">
                          <textarea
                            rows={3}
                            value={editingNoteText}
                            onChange={(e) => setEditingNoteText(e.target.value)}
                            className="w-full rounded-md border bg-background p-2 text-xs outline-none focus:ring-1 focus:ring-primary"
                          />
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditingNoteId(null)}
                              className="rounded px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                const updated = await adapter.updateAnnotationNote(
                                  ann,
                                  editingNoteText
                                );
                                setAnnotations((prev) =>
                                  prev.map((x) => (x.id === updated.id ? updated : x))
                                );
                                setEditingNoteId(null);
                              }}
                              className="rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : (
                        ann.note && (
                          <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">
                            {ann.note}
                          </p>
                        )
                      )}
                    </article>
                  );
                };

                if (groupedAnnotations) {
                  return (
                    <div className="space-y-6">
                      {groupedAnnotations.map(([bookId, group]) => (
                        <section key={bookId} className="space-y-2.5">
                          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                            {group.title}
                            {group.author ? ` · ${group.author}` : ""} ({group.list.length})
                          </h2>
                          {group.list.map(renderCard)}
                        </section>
                      ))}
                    </div>
                  );
                }

                return (
                  <div className="space-y-3">
                    {filteredWorkbenchAnnotations.map(renderCard)}
                  </div>
                );
              })()
            )}
          </div>
        )}

        {/* ── DISCOVER (OPDS 1.x / 2.0 CATALOGS) VIEW ─────────────────── */}
        {subView === "discover" && opdsEnabled && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">Discover</h1>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Browse public-domain or self-hosted OPDS catalogs and add EPUBs in one click.
                </p>
              </div>
              {adapter.addOpdsCatalog && (
                <button
                  type="button"
                  onClick={() => setAddCatalogOpen((v) => !v)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium hover:bg-accent"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add OPDS Catalog</span>
                </button>
              )}
            </div>

            {addCatalogOpen && (
              <form
                onSubmit={(e) => void handleAddOpdsCatalog(e)}
                className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/25 p-3"
              >
                <input
                  type="text"
                  required
                  value={newCatalogName}
                  onChange={(e) => setNewCatalogName(e.target.value)}
                  placeholder="Catalog name (e.g. Standard Ebooks, Calibre)"
                  className="h-8 w-56 rounded-md border bg-background px-2.5 text-xs outline-none focus:border-primary"
                />
                <input
                  type="url"
                  required
                  value={newCatalogUrl}
                  onChange={(e) => setNewCatalogUrl(e.target.value)}
                  placeholder="https://example.org/feeds/opds"
                  className="h-8 min-w-64 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none focus:border-primary"
                />
                <button
                  type="submit"
                  className="h-8 rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground"
                >
                  Save Catalog
                </button>
              </form>
            )}

            {/* Catalog Selector Pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              {opdsCatalogs.map((cat) => {
                const active = activeCatalogId === cat.id;
                return (
                  <div
                    key={cat.id}
                    className={`inline-flex items-center rounded-full border text-xs transition-colors ${
                      active
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setActiveCatalogId(cat.id);
                        setOpdsHistory([]);
                        setOpdsQuery("");
                        void browseOpdsUrl(cat.url, false);
                      }}
                      className="px-3 py-1"
                    >
                      {cat.name}
                    </button>
                    {cat.kind !== "builtin" && adapter.deleteOpdsCatalog && (
                      <button
                        type="button"
                        title="Remove catalog"
                        onClick={async () => {
                          await adapter.deleteOpdsCatalog?.(cat.id);
                          setOpdsCatalogs((prev) => prev.filter((x) => x.id !== cat.id));
                        }}
                        className="pe-2 text-muted-foreground hover:text-destructive"
                      >
                        ×
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {opdsError && (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {opdsError}
              </div>
            )}

            {/* Feed Breadcrumb Bar */}
            {opdsFeed && (
              <div className="flex items-center justify-between gap-2 border-b pb-2">
                <div className="flex items-center gap-2">
                  {opdsHistory.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const prevUrl = opdsHistory[opdsHistory.length - 1];
                        setOpdsHistory((h) => h.slice(0, -1));
                        if (prevUrl) void browseOpdsUrl(prevUrl, false);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-accent"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      <span>Back</span>
                    </button>
                  )}
                  <h2 className="text-sm font-semibold">{opdsFeed.title}</h2>
                </div>
                <span className="text-xs text-muted-foreground">
                  {filteredOpdsEntries.length}{" "}
                  {filteredOpdsEntries.length === 1 ? "entry" : "entries"}
                </span>
              </div>
            )}

            {opdsLoading ? (
              <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Loading OPDS catalog…</span>
              </div>
            ) : (
              <>
                {/* Navigation / Subsection Entries */}
                {filteredOpdsEntries.some((e) => !e.epubUrl && e.navigationUrl) && (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2.5">
                    {filteredOpdsEntries
                      .filter((e) => !e.epubUrl && e.navigationUrl)
                      .map((nav) => (
                        <button
                          key={nav.id}
                          type="button"
                          onClick={() => nav.navigationUrl && void browseOpdsUrl(nav.navigationUrl, true)}
                          className="flex items-center justify-between gap-2 rounded-lg border bg-card px-3.5 py-3 text-start transition-colors hover:border-primary/50 hover:bg-accent/40"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-foreground">
                              {nav.title}
                            </div>
                            {nav.summary && (
                              <div className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">
                                {nav.summary}
                              </div>
                            )}
                          </div>
                          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                        </button>
                      ))}
                  </div>
                )}

                {/* Downloadable EPUB Entries */}
                {filteredOpdsEntries.some((e) => Boolean(e.epubUrl)) && (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4">
                    {filteredOpdsEntries
                      .filter((e) => Boolean(e.epubUrl))
                      .map((entry) => {
                        const url = entry.epubUrl!;
                        const busy = Boolean(downloadingUrls[url]);
                        const imported = downloadedItems[url];
                        return (
                          <article
                            key={entry.id}
                            className="flex gap-3 rounded-lg border bg-card p-3 transition-shadow hover:shadow-sm"
                          >
                            <div className="h-28 w-20 shrink-0 overflow-hidden rounded border bg-muted">
                              {entry.coverUrl ? (
                                <img
                                  src={entry.coverUrl}
                                  alt={entry.title}
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <ClothboundCover
                                  title={entry.title}
                                  author={entry.author}
                                  kind="epub"
                                />
                              )}
                            </div>
                            <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
                              <div className="min-w-0">
                                <h3 className="line-clamp-2 text-xs font-semibold text-foreground">
                                  {entry.title}
                                </h3>
                                {entry.author && (
                                  <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                                    {entry.author}
                                  </p>
                                )}
                                {entry.summary && (
                                  <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground/90">
                                    {entry.summary}
                                  </p>
                                )}
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                {imported ? (
                                  <button
                                    type="button"
                                    onClick={() => adapter.openItem(imported)}
                                    className="inline-flex h-7 items-center gap-1 rounded-md bg-emerald-600 px-2.5 text-[11px] font-medium text-white hover:bg-emerald-700"
                                  >
                                    <Check className="h-3 w-3" />
                                    <span>Open Book</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleDownloadOpdsEntry(entry)}
                                    className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                                  >
                                    {busy ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      <Download className="h-3 w-3" />
                                    )}
                                    <span>{busy ? "Downloading…" : "Add to Library"}</span>
                                  </button>
                                )}
                                {entry.language && (
                                  <span className="text-[10px] uppercase text-muted-foreground">
                                    {entry.language}
                                  </span>
                                )}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                  </div>
                )}

                {filteredOpdsEntries.length === 0 && !opdsError && (
                  <div className="rounded-xl border border-dashed py-14 text-center text-xs text-muted-foreground">
                    No entries matched this feed view.
                  </div>
                )}

                {opdsFeed?.nextUrl && (
                  <div className="flex justify-center pt-2">
                    <button
                      type="button"
                      onClick={() => opdsFeed.nextUrl && void browseOpdsUrl(opdsFeed.nextUrl, true)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-4 text-xs font-medium hover:bg-accent"
                    >
                      <span>Next Page</span>
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Permanent deletion confirmation dialog */}
      <dialog
        ref={deleteDialogRef}
        aria-labelledby="library-delete-dialog-title"
        aria-describedby="library-delete-dialog-desc"
        onCancel={(e) => {
          if (deletingBook) {
            e.preventDefault();
            return;
          }
          setDeleteTarget(null);
        }}
        onClick={(e) => {
          if (e.target === deleteDialogRef.current && !deletingBook) {
            setDeleteTarget(null);
          }
        }}
        className="m-auto w-full max-w-sm rounded-xl border bg-background p-5 text-foreground shadow-xl backdrop:bg-black/45 backdrop:backdrop-blur-xs"
      >
        {deleteTarget && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <h2 id="library-delete-dialog-title" className="text-sm font-semibold">
                Delete from Library?
              </h2>
              <p id="library-delete-dialog-desc" className="text-xs leading-relaxed text-muted-foreground">
                {deleteTarget.virtualPath
                  ? "This permanently deletes the file from your room and removes its reading progress and highlights from the Library."
                  : "This permanently removes this item and its reading progress and highlights from the Library."}
              </p>
            </div>
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs">
              <div className="font-medium text-foreground break-words">{deleteTarget.title}</div>
              {deleteTarget.virtualPath && (
                <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {deleteTarget.virtualPath}
                </div>
              )}
            </div>
            {deleteError && (
              <p role="alert" className="text-xs text-destructive">
                {deleteError}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deletingBook}
                onClick={() => setDeleteTarget(null)}
                className="inline-flex h-8 items-center rounded-md border bg-background px-3 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingBook}
                onClick={() => void handleConfirmDeleteBook()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-destructive px-3 text-xs font-semibold text-destructive-foreground hover:opacity-90 disabled:opacity-50"
              >
                {deletingBook ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                <span>{deletingBook ? "Deleting…" : "Delete Permanently"}</span>
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}
