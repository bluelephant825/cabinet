"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookA,
  Bookmark,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  Headphones,
  Highlighter,
  List,
  MessageSquarePlus,
  Pause,
  Play,
  Search,
  SkipBack,
  SkipForward,
  Sparkles,
  Square,
  Trash2,
  Type,
  Volume2,
  X,
} from "lucide-react";
import type {
  BookSearchMatch,
  DictionaryLookupResult,
  FontFamilyOption,
  FootnotePeekData,
  HighlightColor,
  ReaderAppearanceSettings,
  ReaderHostActions,
  ReaderSettingsStore,
  ReaderTheme,
  ReadingAnnotation,
  ReadingAnnotationStore,
  ReadingDocument,
  ReadingDocumentSource,
  ReadingProgress,
  ReadingProgressStore,
  TocItem,
} from "../types";
import { DEFAULT_READER_APPEARANCE } from "../types";
import {
  FoliateReaderController,
  type SelectionEventPayload,
} from "../foliate/controller";
import {
  ReaderTtsEngine,
  splitIntoSpeechSentences,
  type TtsStatusSnapshot,
  type TtsVoiceOption,
} from "../foliate/tts";
import {
  HIGHLIGHT_COLOR_LIST,
  HIGHLIGHT_COLORS,
  READER_THEME_PALETTES,
  resolveHighlightAccent,
} from "../foliate/styles";

export interface EbookReaderViewProps {
  documentId: string;
  initialCfi?: string | null;
  documentSource: ReadingDocumentSource;
  progressStore: ReadingProgressStore;
  annotationStore: ReadingAnnotationStore;
  settingsStore: ReaderSettingsStore;
  hostActions?: ReaderHostActions;
  className?: string;
}

type SidePanelTab = "toc" | "search" | "annotations" | null;

function TocList({
  items,
  activeHref,
  depth = 0,
  onSelect,
}: {
  items: TocItem[];
  activeHref: string;
  depth?: number;
  onSelect: (href: string) => void;
}) {
  return (
    <ul className="space-y-0.5">
      {items.map((item, idx) => {
        const isActive = Boolean(activeHref && item.href && activeHref === item.href);
        return (
          <li key={`${item.href}-${idx}`}>
            <button
              type="button"
              onClick={() => item.href && onSelect(item.href)}
              style={{ paddingInlineStart: `${12 + depth * 14}px` }}
              className={`w-full rounded-md py-1.5 pe-2 text-start text-xs transition-colors ${
                isActive
                  ? "bg-primary/15 font-semibold text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              <span className="line-clamp-2">{item.label}</span>
            </button>
            {item.subitems && item.subitems.length > 0 && (
              <TocList
                items={item.subitems}
                activeHref={activeHref}
                depth={depth + 1}
                onSelect={onSelect}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function EbookReaderView({
  documentId,
  initialCfi,
  documentSource,
  progressStore,
  annotationStore,
  settingsStore,
  hostActions,
  className = "",
}: EbookReaderViewProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<FoliateReaderController | null>(null);
  const saveProgressTimerRef = useRef<number | null>(null);

  const [docMeta, setDocMeta] = useState<{ title: string; author: string; virtualPath?: string }>({
    title: "Loading book...",
    author: "",
  });
  const [toc, setToc] = useState<TocItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<ReadingProgress>({
    cfi: null,
    fraction: 0,
  });
  const [annotations, setAnnotations] = useState<ReadingAnnotation[]>([]);
  const [settings, setSettings] = useState<ReaderAppearanceSettings>(() => {
    try {
      return { ...DEFAULT_READER_APPEARANCE, ...settingsStore.load() };
    } catch {
      return DEFAULT_READER_APPEARANCE;
    }
  });

  const [sidePanel, setSidePanel] = useState<SidePanelTab>(null);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [selection, setSelection] = useState<SelectionEventPayload | null>(null);
  const [noteDraftOpen, setNoteDraftOpen] = useState(false);
  const [noteDraftText, setNoteDraftText] = useState("");
  const [editingAnnotation, setEditingAnnotation] = useState<ReadingAnnotation | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  // Phase 7: Footnote Lens, Dictionary Lookup, and Platform-Native TTS
  const [footnotePeek, setFootnotePeek] = useState<FootnotePeekData | null>(null);
  const [dictState, setDictState] = useState<{
    word: string;
    loading: boolean;
    result: DictionaryLookupResult | null;
    error?: string;
    contextQuote?: string;
    cfi?: string;
    saved?: boolean;
  } | null>(null);
  const ttsRef = useRef<ReaderTtsEngine | null>(null);
  const [ttsOpen, setTtsOpen] = useState(false);
  const [ttsVoices, setTtsVoices] = useState<TtsVoiceOption[]>([]);
  const [ttsStatus, setTtsStatus] = useState<TtsStatusSnapshot>({
    state: "idle",
    index: 0,
    total: 0,
    currentText: "",
    rate: 1.0,
    voiceId: "",
    usingNativeFallback: false,
  });

  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatchCase, setSearchMatchCase] = useState(false);
  const [searchWholeWord, setSearchWholeWord] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchResults, setSearchResults] = useState<BookSearchMatch[]>([]);

  const palette = READER_THEME_PALETTES[settings.theme];

  const currentBookmark = useMemo(
    () =>
      annotations.find(
        (a) =>
          a.kind === "bookmark" &&
          progress.cfi &&
          a.cfi === progress.cfi
      ) ?? null,
    [annotations, progress.cfi]
  );

  const updateSettings = useCallback(
    (patch: Partial<ReaderAppearanceSettings>) => {
      const next = settingsStore.save(patch);
      setSettings(next);
      controllerRef.current?.applyAppearance(next);
    },
    [settingsStore]
  );

  // Open document & load saved progress/annotations.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSelection(null);
    setNoteDraftOpen(false);
    setEditingAnnotation(null);
    setFootnotePeek(null);
    setDictState(null);
    ttsRef.current?.stop();
    setTtsOpen(false);

    const boot = async () => {
      try {
        const [doc, savedProgress, savedAnnotations] = await Promise.all([
          documentSource.open(documentId),
          progressStore.load(documentId).catch(() => null),
          annotationStore.list(documentId).catch(() => [] as ReadingAnnotation[]),
        ]);
        if (cancelled) return;
        setDocMeta({ title: doc.title, author: doc.author || "", virtualPath: doc.virtualPath });
        setAnnotations(savedAnnotations);
        if (savedProgress) setProgress(savedProgress);

        const hostEl = viewportRef.current;
        if (!hostEl) return;

        const ctrl = new FoliateReaderController(settings, {
          onReady: ({ title, author, toc: loadedToc }) => {
            if (cancelled) return;
            setDocMeta((prev) => ({
              ...prev,
              title: title || prev.title,
              author: author || prev.author,
            }));
            setToc(loadedToc);
            setLoading(false);
          },
          onRelocate: (nextProg) => {
            if (cancelled) return;
            setFootnotePeek(null);
            setProgress(nextProg);
            if (saveProgressTimerRef.current) {
              window.clearTimeout(saveProgressTimerRef.current);
            }
            saveProgressTimerRef.current = window.setTimeout(() => {
              void progressStore.save(documentId, nextProg).catch(() => {});
            }, 600);
          },
          onFootnote: (fn) => {
            if (cancelled) return;
            setSelection(null);
            setDictState(null);
            setFootnotePeek(fn);
          },
          onSelection: (sel) => {
            if (cancelled) return;
            setSelection(sel);
            setEditingAnnotation(null);
            setFootnotePeek(null);
            setDictState(null);
            if (!sel) {
              setNoteDraftOpen(false);
              setNoteDraftText("");
            } else if (sel.existingAnnotation) {
              setNoteDraftText(sel.existingAnnotation.note ?? "");
            }
          },
          onAnnotationClick: (ann, rect) => {
            if (cancelled) return;
            setEditingAnnotation(ann);
            setNoteDraftText(ann.note ?? "");
            setNoteDraftOpen(true);
            setSelection({
              cfi: ann.cfi,
              text: ann.quote,
              chapterTitle: ann.chapterTitle ?? undefined,
              chapterHref: ann.chapterHref ?? undefined,
              anchorRect: rect,
              existingAnnotation: ann,
              mergeTargets: [],
            });
          },
          onError: (err) => {
            if (!cancelled) {
              setError(err.message);
              setLoading(false);
            }
          },
        });
        controllerRef.current = ctrl;
        const startCfi = initialCfi || savedProgress?.cfi || null;
        await ctrl.open(hostEl, doc as ReadingDocument, startCfi, savedAnnotations);
        if (!cancelled) setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to open EPUB");
          setLoading(false);
        }
      }
    };

    void boot();

    return () => {
      cancelled = true;
      if (saveProgressTimerRef.current) {
        window.clearTimeout(saveProgressTimerRef.current);
      }
      ttsRef.current?.stop();
      controllerRef.current?.destroy();
      controllerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentId]);

  // Initialize TTS engine & subscribe to browser speech voices.
  useEffect(() => {
    const engine = new ReaderTtsEngine({
      onStatus: (snap) => setTtsStatus(snap),
      onNativeSpeak: hostActions?.onNativeTtsSpeak,
      onNativeStop: hostActions?.onNativeTtsStop,
    });
    ttsRef.current = engine;
    const refreshVoices = () => setTtsVoices(engine.getVoices());
    refreshVoices();
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.addEventListener?.("voiceschanged", refreshVoices);
    }
    return () => {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.removeEventListener?.("voiceschanged", refreshVoices);
      }
      engine.stop();
      if (ttsRef.current === engine) ttsRef.current = null;
    };
  }, [hostActions?.onNativeTtsSpeak, hostActions?.onNativeTtsStop]);

  // React to deep-link CFI updates while the same book is already open.
  useEffect(() => {
    if (initialCfi && controllerRef.current && !loading) {
      void controllerRef.current.goTo(initialCfi).catch(() => {});
    }
  }, [initialCfi, loading]);

  // Global keyboard shortcuts while reader is focused.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        void controllerRef.current?.next();
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        void controllerRef.current?.prev();
      } else if (e.key === "Escape") {
        setSelection(null);
        setNoteDraftOpen(false);
        setAppearanceOpen(false);
        setFootnotePeek(null);
        setDictState(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const refreshAndSyncAnnotations = useCallback(
    async (next: ReadingAnnotation[]) => {
      setAnnotations(next);
      await controllerRef.current?.syncAnnotations(next);
    },
    []
  );

  const handleHighlight = useCallback(
    async (color: HighlightColor, customNote?: string) => {
      if (!selection) return;
      const existing = editingAnnotation ?? selection.existingAnnotation;
      const mergeTargets = selection.mergeTargets ?? [];
      const targetCfi = existing
        ? existing.cfi
        : selection.mergedCfi || selection.cfi;

      // Merge notes from overlapping highlights when extending across a page break.
      const mergedNoteParts = [
        existing?.note,
        ...mergeTargets.map((m) => m.note),
        customNote,
      ]
        .map((s) => (s || "").trim())
        .filter(Boolean);
      const finalNote =
        customNote !== undefined
          ? customNote.trim() || null
          : mergedNoteParts.length > 0
            ? [...new Set(mergedNoteParts)].join("\n\n")
            : null;

      const keepId = existing?.id ?? mergeTargets[0]?.id;
      const saved = await annotationStore.save(documentId, {
        id: keepId,
        kind: "highlight",
        cfi: targetCfi,
        chapterHref: selection.chapterHref ?? progress.chapterHref ?? null,
        chapterTitle: selection.chapterTitle ?? progress.chapterTitle ?? null,
        quote: existing?.quote && existing.quote.length > selection.text.length ? existing.quote : selection.text,
        note: finalNote,
        color,
      });

      // Remove absorbed duplicate highlights after merge.
      const toDelete = mergeTargets.filter((m) => m.id !== saved.id);
      for (const dup of toDelete) {
        await annotationStore.delete(documentId, dup.id).catch(() => {});
      }

      const deletedIds = new Set(toDelete.map((d) => d.id));
      const next = [
        saved,
        ...annotations.filter((a) => a.id !== saved.id && !deletedIds.has(a.id)),
      ];
      await refreshAndSyncAnnotations(next);
      controllerRef.current?.clearSelection();
      setSelection(null);
      setNoteDraftOpen(false);
      setEditingAnnotation(null);
    },
    [
      annotationStore,
      annotations,
      documentId,
      editingAnnotation,
      progress.chapterHref,
      progress.chapterTitle,
      refreshAndSyncAnnotations,
      selection,
    ]
  );

  const handleDeleteAnnotation = useCallback(
    async (ann: ReadingAnnotation) => {
      await annotationStore.delete(documentId, ann.id);
      const next = annotations.filter((a) => a.id !== ann.id);
      await refreshAndSyncAnnotations(next);
      if (editingAnnotation?.id === ann.id) {
        setEditingAnnotation(null);
        setSelection(null);
        setNoteDraftOpen(false);
      }
    },
    [annotationStore, annotations, documentId, editingAnnotation, refreshAndSyncAnnotations]
  );

  const handleToggleBookmark = useCallback(async () => {
    if (!progress.cfi) return;
    if (currentBookmark) {
      await handleDeleteAnnotation(currentBookmark);
      return;
    }
    const saved = await annotationStore.save(documentId, {
      kind: "bookmark",
      cfi: progress.cfi,
      chapterHref: progress.chapterHref ?? null,
      chapterTitle: progress.chapterTitle ?? null,
      quote: progress.chapterTitle || `Location ${Math.round(progress.fraction * 100)}%`,
      note: null,
      color: null,
    });
    await refreshAndSyncAnnotations([saved, ...annotations]);
  }, [
    annotationStore,
    annotations,
    currentBookmark,
    documentId,
    handleDeleteAnnotation,
    progress,
    refreshAndSyncAnnotations,
  ]);

  const handleRunSearch = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!searchQuery.trim() || !controllerRef.current) {
        setSearchResults([]);
        controllerRef.current?.clearSearch();
        return;
      }
      setSearchBusy(true);
      try {
        if (documentSource.search) {
          const nativeHits = await documentSource.search(documentId, searchQuery, {
            matchCase: searchMatchCase,
            wholeWord: searchWholeWord,
            limit: 100,
          });
          setSearchResults(nativeHits);
          return;
        }
        const matches = await controllerRef.current.search(searchQuery, 100);
        setSearchResults(matches);
      } finally {
        setSearchBusy(false);
      }
    },
    [documentId, documentSource, searchMatchCase, searchQuery, searchWholeWord]
  );

  const handleExportNotes = useCallback(async () => {
    if (!hostActions?.onExportNotes) return;
    setExportStatus("Syncing...");
    try {
      const notesPath = await hostActions.onExportNotes(documentId);
      if (notesPath) {
        setExportStatus("Notes synced");
        hostActions.onOpenNotesFile?.(notesPath);
      } else {
        setExportStatus("Add a highlight first");
      }
      window.setTimeout(() => setExportStatus(null), 2200);
    } catch {
      setExportStatus("Export failed");
      window.setTimeout(() => setExportStatus(null), 2200);
    }
  }, [documentId, hostActions]);

  const handleLookupSelection = useCallback(async () => {
    if (!selection || !hostActions?.onLookupWord) return;
    const rawWord = selection.text.trim();
    if (!rawWord) return;
    setNoteDraftOpen(false);
    setDictState({
      word: rawWord,
      loading: true,
      result: null,
      contextQuote: rawWord,
      cfi: selection.cfi,
    });
    try {
      const entry = await hostActions.onLookupWord(rawWord);
      setDictState({
        word: entry?.word || rawWord,
        loading: false,
        result: entry,
        error: entry ? undefined : "No dictionary entry found.",
        contextQuote: rawWord,
        cfi: selection.cfi,
      });
    } catch (err) {
      setDictState({
        word: rawWord,
        loading: false,
        result: null,
        error: err instanceof Error ? err.message : "Lookup failed",
        contextQuote: rawWord,
        cfi: selection.cfi,
      });
    }
  }, [hostActions, selection]);

  const handleToggleTts = useCallback(() => {
    const engine = ttsRef.current;
    if (!engine) return;
    if (ttsOpen && ttsStatus.state === "playing") {
      engine.pause();
      return;
    }
    if (ttsOpen && ttsStatus.state === "paused") {
      engine.resume();
      return;
    }
    const rawText = controllerRef.current?.getCurrentSectionText() ?? "";
    const sentences = splitIntoSpeechSentences(rawText);
    setTtsOpen(true);
    if (sentences.length > 0) {
      engine.loadAndPlay(sentences, 0);
    }
  }, [ttsOpen, ttsStatus.state]);

  const pct = Math.round((progress.fraction || 0) * 100);

  return (
    <div
      className={`flex h-full min-h-0 flex-col overflow-hidden ${className}`}
      style={{ backgroundColor: palette.bg, color: palette.fg }}
    >
      {/* Reader Header Bar */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2 text-xs"
        style={{ borderColor: palette.border }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            title="Table of Contents"
            onClick={() => setSidePanel((p) => (p === "toc" ? null : "toc"))}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors ${
              sidePanel === "toc" ? "bg-primary/15 font-medium" : "hover:bg-black/5 dark:hover:bg-white/10"
            }`}
          >
            <List className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Contents</span>
          </button>
          <button
            type="button"
            title="Search in Book"
            onClick={() => setSidePanel((p) => (p === "search" ? null : "search"))}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors ${
              sidePanel === "search" ? "bg-primary/15 font-medium" : "hover:bg-black/5 dark:hover:bg-white/10"
            }`}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Highlights & Bookmarks"
            onClick={() => setSidePanel((p) => (p === "annotations" ? null : "annotations"))}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors ${
              sidePanel === "annotations" ? "bg-primary/15 font-medium" : "hover:bg-black/5 dark:hover:bg-white/10"
            }`}
          >
            <Highlighter className="h-3.5 w-3.5" />
            {annotations.length > 0 && (
              <span className="rounded-full bg-current/10 px-1.5 text-[10px]">
                {annotations.length}
              </span>
            )}
          </button>
        </div>

        <div className="min-w-0 flex-1 truncate text-center">
          <span className="font-medium">{docMeta.title}</span>
          {docMeta.author && (
            <span className="ms-1.5 hidden md:inline" style={{ color: palette.muted }}>
              · {docMeta.author}
            </span>
          )}
        </div>

        <div className="relative flex shrink-0 items-center gap-1">
          <button
            type="button"
            title={ttsStatus.state === "playing" ? "Pause Read Aloud" : "Read Aloud (TTS)"}
            onClick={handleToggleTts}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors ${
              ttsOpen ? "bg-primary/15 font-medium" : "hover:bg-black/5 dark:hover:bg-white/10"
            }`}
          >
            <Headphones className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">
              {ttsStatus.state === "playing" ? "Listening" : "Listen"}
            </span>
          </button>

          <button
            type="button"
            title={currentBookmark ? "Remove bookmark" : "Bookmark this location"}
            onClick={() => void handleToggleBookmark()}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
              currentBookmark ? "text-amber-500" : "hover:bg-black/5 dark:hover:bg-white/10"
            }`}
          >
            <Bookmark className="h-3.5 w-3.5" fill={currentBookmark ? "currentColor" : "none"} />
          </button>

          <button
            type="button"
            title="Reading Appearance"
            onClick={() => setAppearanceOpen((v) => !v)}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors ${
              appearanceOpen ? "bg-primary/15 font-medium" : "hover:bg-black/5 dark:hover:bg-white/10"
            }`}
          >
            <Type className="h-3.5 w-3.5" />
          </button>

          {hostActions?.onExportNotes && (
            <button
              type="button"
              title="Open synced sibling Markdown notes"
              onClick={() => void handleExportNotes()}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            >
              <FileText className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">{exportStatus || "Notes"}</span>
            </button>
          )}

          {hostActions?.onAskAgent && (
            <button
              type="button"
              title="Ask Cabinet Agent about this book"
              onClick={() =>
                hostActions.onAskAgent?.({
                  documentId,
                  virtualPath: docMeta.virtualPath,
                  cfi: progress.cfi ?? undefined,
                  chapterTitle: progress.chapterTitle ?? undefined,
                })
              }
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">Ask Agent</span>
            </button>
          )}

          {/* Appearance Popover */}
          {appearanceOpen && (
            <div
              className="absolute end-0 top-9 z-40 w-72 rounded-xl border bg-popover p-3.5 text-popover-foreground shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-semibold">Reading Appearance</span>
                <button
                  type="button"
                  onClick={() => setAppearanceOpen(false)}
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Theme */}
              <div className="mb-3">
                <div className="mb-1 text-[11px] text-muted-foreground">Theme</div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(["light", "sepia", "dark"] as ReaderTheme[]).map((th) => (
                    <button
                      key={th}
                      type="button"
                      onClick={() => updateSettings({ theme: th })}
                      style={{
                        backgroundColor: READER_THEME_PALETTES[th].bg,
                        color: READER_THEME_PALETTES[th].fg,
                      }}
                      className={`rounded-md border px-2 py-1.5 text-xs font-medium capitalize ${
                        settings.theme === th ? "ring-2 ring-primary" : "border-border"
                      }`}
                    >
                      {th}
                    </button>
                  ))}
                </div>
              </div>

              {/* Font Family */}
              <div className="mb-3">
                <div className="mb-1 text-[11px] text-muted-foreground">Font</div>
                <div className="grid grid-cols-4 gap-1">
                  {(
                    [
                      ["original", "Orig"],
                      ["serif", "Serif"],
                      ["sans", "Sans"],
                      ["mono", "Mono"],
                    ] as [FontFamilyOption, string][]
                  ).map(([ff, label]) => (
                    <button
                      key={ff}
                      type="button"
                      onClick={() => updateSettings({ fontFamily: ff })}
                      className={`rounded-md border px-1.5 py-1 text-[11px] ${
                        settings.fontFamily === ff
                          ? "border-primary bg-primary/10 font-semibold"
                          : "border-border hover:bg-accent"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Font Size & Line Height */}
              <div className="mb-3 grid grid-cols-2 gap-3">
                <div>
                  <div className="mb-1 flex justify-between text-[11px] text-muted-foreground">
                    <span>Size</span>
                    <span>{settings.fontSize}px</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        updateSettings({ fontSize: Math.max(12, settings.fontSize - 1) })
                      }
                      className="flex-1 rounded border py-1 text-xs hover:bg-accent"
                    >
                      A-
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateSettings({ fontSize: Math.min(32, settings.fontSize + 1) })
                      }
                      className="flex-1 rounded border py-1 text-xs hover:bg-accent"
                    >
                      A+
                    </button>
                  </div>
                </div>
                <div>
                  <div className="mb-1 flex justify-between text-[11px] text-muted-foreground">
                    <span>Spacing</span>
                    <span>{settings.lineHeight.toFixed(2)}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        updateSettings({
                          lineHeight: Math.max(1.1, Number((settings.lineHeight - 0.1).toFixed(2))),
                        })
                      }
                      className="flex-1 rounded border py-1 text-xs hover:bg-accent"
                    >
                      -
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateSettings({
                          lineHeight: Math.min(2.2, Number((settings.lineHeight + 0.1).toFixed(2))),
                        })
                      }
                      className="flex-1 rounded border py-1 text-xs hover:bg-accent"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>

              {/* Flow & Spread */}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="mb-1 text-[11px] text-muted-foreground">Flow</div>
                  <div className="grid grid-cols-2 gap-1">
                    {(["paged", "scroll"] as const).map((fl) => (
                      <button
                        key={fl}
                        type="button"
                        onClick={() => updateSettings({ flow: fl })}
                        className={`rounded border px-1.5 py-1 text-[11px] capitalize ${
                          settings.flow === fl
                            ? "border-primary bg-primary/10 font-semibold"
                            : "border-border hover:bg-accent"
                        }`}
                      >
                        {fl}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="mb-1 text-[11px] text-muted-foreground">Columns</div>
                  <div className="grid grid-cols-2 gap-1">
                    {(["single", "double"] as const).map((ly) => (
                      <button
                        key={ly}
                        type="button"
                        disabled={settings.flow === "scroll"}
                        onClick={() => updateSettings({ layout: ly })}
                        className={`rounded border px-1.5 py-1 text-[11px] capitalize disabled:opacity-40 ${
                          settings.layout === ly
                            ? "border-primary bg-primary/10 font-semibold"
                            : "border-border hover:bg-accent"
                        }`}
                      >
                        {ly}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Main Reader Body */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Collapsible Side Panel (TOC / Search / Annotations) */}
        {sidePanel && (
          <aside className="flex w-72 shrink-0 flex-col border-e bg-background text-foreground">
            <div className="flex items-center justify-between border-b px-3 py-2">
              <span className="text-xs font-semibold">
                {sidePanel === "toc"
                  ? "Table of Contents"
                  : sidePanel === "search"
                    ? "Search in Book"
                    : `Highlights & Bookmarks (${annotations.length})`}
              </span>
              <button
                type="button"
                onClick={() => setSidePanel(null)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2 [overscroll-behavior:contain] [scrollbar-gutter:stable]">
              {sidePanel === "toc" &&
                (toc.length === 0 ? (
                  <p className="p-3 text-xs text-muted-foreground">
                    No table of contents entries found.
                  </p>
                ) : (
                  <TocList
                    items={toc}
                    activeHref={progress.chapterHref ?? ""}
                    onSelect={(href) => void controllerRef.current?.goTo(href)}
                  />
                ))}

              {sidePanel === "search" && (
                <div className="space-y-2">
                  <form onSubmit={(e) => void handleRunSearch(e)} className="space-y-1.5">
                    <div className="flex gap-1.5">
                      <input
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Find in book..."
                        className="h-8 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none focus:ring-1 focus:ring-primary"
                      />
                      <button
                        type="submit"
                        disabled={searchBusy}
                        className="rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                      >
                        {searchBusy ? "..." : "Go"}
                      </button>
                    </div>
                    <div className="flex items-center gap-3 px-0.5 text-[11px] text-muted-foreground">
                      <label className="flex cursor-pointer items-center gap-1">
                        <input
                          type="checkbox"
                          checked={searchMatchCase}
                          onChange={(e) => setSearchMatchCase(e.target.checked)}
                        />
                        <span>Case</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-1">
                        <input
                          type="checkbox"
                          checked={searchWholeWord}
                          onChange={(e) => setSearchWholeWord(e.target.checked)}
                        />
                        <span>Whole word</span>
                      </label>
                    </div>
                  </form>
                  <div className="space-y-1">
                    {searchResults.map((hit, idx) => (
                      <button
                        key={`${hit.cfi || hit.href || idx}-${idx}`}
                        type="button"
                        onClick={() => {
                          const target =
                            hit.cfi ||
                            hit.href ||
                            (typeof hit.spineIndex === "number" ? hit.spineIndex : null);
                          if (target !== null) {
                            void controllerRef.current?.goTo(target);
                          }
                        }}
                        className="block w-full rounded-md border border-transparent p-2 text-start text-xs hover:border-border hover:bg-accent"
                      >
                        {hit.chapterTitle && (
                          <div className="mb-0.5 text-[10px] font-medium text-muted-foreground">
                            {hit.chapterTitle}
                          </div>
                        )}
                        <div className="line-clamp-3 leading-relaxed">
                          <span className="text-muted-foreground">{hit.excerpt.pre}</span>
                          <mark className="rounded bg-amber-300/60 px-0.5 text-foreground">
                            {hit.excerpt.match}
                          </mark>
                          <span className="text-muted-foreground">{hit.excerpt.post}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {sidePanel === "annotations" &&
                (annotations.length === 0 ? (
                  <p className="p-3 text-xs text-muted-foreground">
                    Select any text in the book to highlight, attach a note, or save a word.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {annotations.map((ann) => (
                      <article
                        key={ann.id}
                        className="group relative rounded-lg border bg-card p-2.5 ps-3 text-card-foreground"
                      >
                        <span
                          aria-hidden
                          className="absolute inset-y-1.5 start-1 w-1 rounded-full"
                          style={{
                            backgroundColor:
                              ann.kind === "bookmark"
                                ? "#f59e0b"
                                : resolveHighlightAccent(ann.color),
                          }}
                        />
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => void controllerRef.current?.goTo(ann.cfi)}
                            className="truncate text-[11px] font-medium text-muted-foreground hover:text-foreground"
                          >
                            {ann.kind === "bookmark" ? "Bookmark · " : ""}
                            {ann.chapterTitle || "Jump to passage"}
                          </button>
                          <button
                            type="button"
                            title="Delete"
                            onClick={() => void handleDeleteAnnotation(ann)}
                            className="rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                        {ann.quote && (
                          <button
                            type="button"
                            onClick={() => void controllerRef.current?.goTo(ann.cfi)}
                            className="block w-full text-start font-serif text-xs leading-relaxed text-foreground/90"
                          >
                            “{ann.quote}”
                          </button>
                        )}
                        {ann.note && (
                          <p className="mt-1.5 border-t pt-1.5 text-xs text-muted-foreground">
                            {ann.note}
                          </p>
                        )}
                      </article>
                    ))}
                  </div>
                ))}
            </div>
          </aside>
        )}

        {/* Foliate Viewport */}
        <div className="relative min-w-0 flex-1">
          <div ref={viewportRef} className="h-full w-full" />

          {loading && (
            <div
              className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 text-sm"
              style={{ backgroundColor: palette.bg, color: palette.muted }}
            >
              <BookOpen className="h-6 w-6 animate-pulse" />
              <span>Opening EPUB…</span>
            </div>
          )}

          {error && (
            <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 p-6 text-center">
              <p className="text-sm font-medium text-destructive">{error}</p>
            </div>
          )}

          {/* Paged Edge Click Zones */}
          {settings.flow === "paged" && !loading && !error && (
            <>
              <button
                type="button"
                aria-label="Previous page"
                onClick={() => void controllerRef.current?.prev()}
                className="group absolute inset-y-0 start-0 z-10 flex w-10 items-center justify-center opacity-0 transition-opacity hover:opacity-100"
              >
                <span className="rounded-full bg-black/10 p-1.5 backdrop-blur-xs dark:bg-white/15">
                  <ChevronLeft className="h-4 w-4" />
                </span>
              </button>
              <button
                type="button"
                aria-label="Next page"
                onClick={() => void controllerRef.current?.next()}
                className="group absolute inset-y-0 end-0 z-10 flex w-10 items-center justify-center opacity-0 transition-opacity hover:opacity-100"
              >
                <span className="rounded-full bg-black/10 p-1.5 backdrop-blur-xs dark:bg-white/15">
                  <ChevronRight className="h-4 w-4" />
                </span>
              </button>
            </>
          )}

          {/* Floating Selection / Highlight Toolbar */}
          {selection && (
            <div
              className="absolute z-30 w-max max-w-xs rounded-xl border bg-popover p-2 text-popover-foreground shadow-xl"
              style={{
                left: `${Math.max(12, Math.min(selection.anchorRect.left, (viewportRef.current?.clientWidth ?? 600) - 280))}px`,
                top: `${Math.max(12, selection.anchorRect.top > 110 ? selection.anchorRect.top - 52 : selection.anchorRect.top + selection.anchorRect.height + 10)}px`,
              }}
            >
              <div className="flex items-center gap-1">
                {HIGHLIGHT_COLOR_LIST.map((color) => (
                  <button
                    key={color}
                    type="button"
                    title={`Highlight ${HIGHLIGHT_COLORS[color].label}`}
                    onClick={() => void handleHighlight(color)}
                    className="h-5 w-5 rounded-full border border-black/15 transition-transform hover:scale-110"
                    style={{ backgroundColor: HIGHLIGHT_COLORS[color].swatch }}
                  />
                ))}
                <span className="mx-1 h-4 w-px bg-border" />
                <button
                  type="button"
                  title="Add Note"
                  onClick={() => {
                    setDictState(null);
                    setNoteDraftOpen((v) => !v);
                  }}
                  className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-accent"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                </button>
                {hostActions?.onLookupWord && selection.text.split(/\s+/).length <= 3 && (
                  <button
                    type="button"
                    title="Define word"
                    onClick={() => void handleLookupSelection()}
                    className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium hover:bg-accent ${
                      dictState ? "bg-accent" : ""
                    }`}
                  >
                    <BookA className="h-3 w-3" />
                    <span>Define</span>
                  </button>
                )}
                {hostActions?.onSaveWord && !dictState && selection.text.split(/\s+/).length <= 3 && (
                  <button
                    type="button"
                    title="Save to Words (Workbench)"
                    onClick={async () => {
                      await hostActions.onSaveWord?.({
                        documentId,
                        word: selection.text.trim(),
                        contextQuote: selection.text.trim(),
                        cfi: selection.cfi,
                      });
                      controllerRef.current?.clearSelection();
                      setSelection(null);
                    }}
                    className="inline-flex h-6 items-center rounded px-1.5 text-[11px] font-medium hover:bg-accent"
                  >
                    +Word
                  </button>
                )}
                <button
                  type="button"
                  title="Copy text"
                  onClick={() => {
                    void navigator.clipboard?.writeText(selection.text);
                    controllerRef.current?.clearSelection();
                    setSelection(null);
                  }}
                  className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-accent"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                {hostActions?.onAskAgent && (
                  <button
                    type="button"
                    title="Ask Agent about passage"
                    onClick={() => {
                      hostActions.onAskAgent?.({
                        documentId,
                        virtualPath: docMeta.virtualPath,
                        cfi: selection.cfi,
                        chapterTitle: selection.chapterTitle,
                        selection: selection.text,
                      });
                      setSelection(null);
                    }}
                    className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-accent"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                  </button>
                )}
                {(editingAnnotation || selection.existingAnnotation) && (
                  <button
                    type="button"
                    title="Remove highlight"
                    onClick={() =>
                      void handleDeleteAnnotation(
                        (editingAnnotation ?? selection.existingAnnotation)!
                      )
                    }
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {dictState && (
                <div className="mt-2 w-72 space-y-2 border-t pt-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-semibold text-foreground">{dictState.word}</span>
                      {dictState.result?.phonetic && (
                        <span className="ms-1.5 text-[11px] text-muted-foreground">
                          {dictState.result.phonetic}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {dictState.result?.audioUrl && (
                        <button
                          type="button"
                          title="Play pronunciation"
                          onClick={() => {
                            try {
                              const audio = new Audio(dictState.result?.audioUrl);
                              void audio.play();
                            } catch {}
                          }}
                          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <Volume2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {dictState.result && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {dictState.result.source === "cache" ? "Cached" : "Online"}
                        </span>
                      )}
                    </div>
                  </div>

                  {dictState.loading && (
                    <p className="py-1 text-[11px] text-muted-foreground">Looking up definition…</p>
                  )}

                  {!dictState.loading && dictState.error && (
                    <p className="py-1 text-[11px] text-muted-foreground">{dictState.error}</p>
                  )}

                  {!dictState.loading && dictState.result && (
                    <div className="max-h-44 space-y-2 overflow-y-auto pe-1">
                      {dictState.result.meanings.slice(0, 2).map((m, idx) => (
                        <div key={`${m.partOfSpeech}-${idx}`}>
                          {m.partOfSpeech && (
                            <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                              {m.partOfSpeech}
                            </div>
                          )}
                          <ul className="mt-0.5 space-y-1">
                            {m.definitions.slice(0, 2).map((d, dIdx) => (
                              <li key={dIdx} className="leading-snug text-foreground/90">
                                {d.definition}
                                {d.example && (
                                  <span className="mt-0.5 block italic text-muted-foreground">
                                    “{d.example}”
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  )}

                  {hostActions?.onSaveWord && !dictState.loading && (
                    <div className="flex items-center justify-end gap-1.5 border-t pt-1.5">
                      <button
                        type="button"
                        onClick={() => setDictState(null)}
                        className="rounded px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent"
                      >
                        Close
                      </button>
                      <button
                        type="button"
                        disabled={dictState.saved}
                        onClick={async () => {
                          const firstDef = dictState.result?.meanings?.[0]?.definitions?.[0]?.definition;
                          await hostActions.onSaveWord?.({
                            documentId,
                            word: dictState.word,
                            phonetic: dictState.result?.phonetic,
                            definition: firstDef,
                            contextQuote: dictState.contextQuote,
                            cfi: dictState.cfi,
                          });
                          setDictState((prev) => (prev ? { ...prev, saved: true } : prev));
                        }}
                        className="rounded bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground disabled:opacity-60"
                      >
                        {dictState.saved ? "Saved to Words ✓" : "Save to Words"}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {noteDraftOpen && (
                <div className="mt-2 space-y-1.5 border-t pt-2">
                  <textarea
                    rows={3}
                    value={noteDraftText}
                    onChange={(e) => setNoteDraftText(e.target.value)}
                    placeholder="Write a note (supports [[wiki-links]])…"
                    className="w-64 resize-none rounded-md border bg-background p-2 text-xs outline-none focus:ring-1 focus:ring-primary"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setNoteDraftOpen(false);
                        setNoteDraftText("");
                      }}
                      className="rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleHighlight(
                          ((editingAnnotation ?? selection.existingAnnotation)
                            ?.color as HighlightColor) || "yellow",
                          noteDraftText
                        )
                      }
                      className="rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground"
                    >
                      Save Note
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Footnote / Citation Lens Popover */}
          {footnotePeek && (
            <div
              role="dialog"
              aria-label={`Footnote ${footnotePeek.label}`}
              className="absolute z-30 w-80 max-w-[90%] rounded-xl border bg-popover p-3 text-xs text-popover-foreground shadow-xl"
              style={{
                left: `${Math.max(12, Math.min(footnotePeek.anchorRect.left, (viewportRef.current?.clientWidth ?? 600) - 332))}px`,
                top: `${Math.max(12, footnotePeek.anchorRect.top > 180 ? footnotePeek.anchorRect.top - 150 : footnotePeek.anchorRect.top + footnotePeek.anchorRect.height + 10)}px`,
              }}
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  Footnote {footnotePeek.label}
                </span>
                <button
                  type="button"
                  aria-label="Close footnote"
                  onClick={() => setFootnotePeek(null)}
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <p className="max-h-44 overflow-y-auto font-serif text-xs leading-relaxed text-foreground/90">
                {footnotePeek.text}
              </p>
              <div className="mt-2 flex items-center justify-end gap-2 border-t pt-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const href = footnotePeek.href;
                    setFootnotePeek(null);
                    void controllerRef.current?.goTo(href).catch(() => {});
                  }}
                  className="rounded px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-accent"
                >
                  Jump to note
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Platform-Native Read Aloud (TTS) Bar */}
      {ttsOpen && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-xs"
          style={{ borderColor: palette.border, backgroundColor: palette.bg }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              title="Previous sentence"
              onClick={() => ttsRef.current?.prev()}
              className="rounded p-1 hover:bg-black/5 dark:hover:bg-white/10"
            >
              <SkipBack className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={ttsStatus.state === "playing" ? "Pause" : "Play"}
              onClick={() => {
                const engine = ttsRef.current;
                if (!engine) return;
                if (ttsStatus.state === "playing") engine.pause();
                else if (ttsStatus.state === "paused") engine.resume();
                else {
                  const s = splitIntoSpeechSentences(
                    controllerRef.current?.getCurrentSectionText() ?? ""
                  );
                  engine.loadAndPlay(s, 0);
                }
              }}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-primary text-primary-foreground"
            >
              {ttsStatus.state === "playing" ? (
                <Pause className="h-3.5 w-3.5" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
            </button>
            <button
              type="button"
              title="Next sentence"
              onClick={() => ttsRef.current?.next()}
              className="rounded p-1 hover:bg-black/5 dark:hover:bg-white/10"
            >
              <SkipForward className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Stop Read Aloud"
              onClick={() => {
                ttsRef.current?.stop();
                setTtsOpen(false);
              }}
              className="rounded p-1 text-muted-foreground hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
            >
              <Square className="h-3 w-3" />
            </button>
            <span className="ms-1 min-w-0 max-w-md truncate text-[11px]" style={{ color: palette.muted }}>
              {ttsStatus.total > 0
                ? `[${ttsStatus.index + 1}/${ttsStatus.total}] ${ttsStatus.currentText}`
                : "No readable text found in current section."}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <select
              aria-label="Speech speed"
              value={ttsStatus.rate}
              onChange={(e) => ttsRef.current?.setRate(Number(e.target.value))}
              className="h-7 rounded border bg-background px-1.5 text-[11px] text-foreground"
            >
              {[0.75, 0.9, 1.0, 1.15, 1.3, 1.5, 1.75, 2.0].map((r) => (
                <option key={r} value={r}>
                  {r.toFixed(2).replace(/\.00$/, "")}×
                </option>
              ))}
            </select>

            {ttsVoices.length > 0 && !ttsStatus.usingNativeFallback ? (
              <select
                aria-label="Speech voice"
                value={ttsStatus.voiceId}
                onChange={(e) => ttsRef.current?.setVoice(e.target.value)}
                className="h-7 max-w-44 rounded border bg-background px-1.5 text-[11px] text-foreground"
              >
                <option value="">System Default Voice</option>
                {ttsVoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} ({v.lang})
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[10px]" style={{ color: palette.muted }}>
                Native OS Voice
              </span>
            )}
          </div>
        </div>
      )}

      {/* Bottom Progress Footer */}
      <div
        className="flex shrink-0 items-center gap-3 border-t px-4 py-2 text-[11px]"
        style={{ borderColor: palette.border, color: palette.muted }}
      >
        <button
          type="button"
          onClick={() => void controllerRef.current?.prev()}
          className="rounded p-1 hover:bg-black/5 dark:hover:bg-white/10"
          aria-label="Previous"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>

        <span className="max-w-48 truncate">{progress.chapterTitle || docMeta.title}</span>

        <input
          type="range"
          min={0}
          max={1000}
          value={Math.round((progress.fraction || 0) * 1000)}
          onChange={(e) => {
            const frac = Number(e.target.value) / 1000;
            void controllerRef.current?.goToFraction(frac);
          }}
          aria-label="Reading progress"
          className="h-1 flex-1 cursor-pointer accent-primary"
        />

        <span className="shrink-0 tabular-nums">
          {progress.currentPage && progress.totalPages
            ? `${progress.currentPage} / ${progress.totalPages} · `
            : ""}
          {pct}%
        </span>

        <button
          type="button"
          onClick={() => void controllerRef.current?.next()}
          className="rounded p-1 hover:bg-black/5 dark:hover:bg-white/10"
          aria-label="Next"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
