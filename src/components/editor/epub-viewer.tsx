"use client";

import { useEffect, useMemo, useState } from "react";
import { FileOutput, Library } from "lucide-react";
import { useTheme } from "next-themes";
import { OfficeChrome } from "./office/office-chrome";
import { ViewerLayout } from "@/components/layout/viewer-layout";
import { ToolbarButton } from "@/components/layout/toolbar-button";
import { EbookReaderView, type LibraryItemRecord } from "@/vendor/ebook-reader";
import {
  createCabinetAnnotationStore,
  createCabinetDocumentSource,
  createCabinetProgressStore,
  createCabinetSettingsStore,
  lookupDictionaryWordInCabinet,
  openMarkdownNotesInCabinet,
  speakNativeTtsInCabinet,
  stopNativeTtsInCabinet,
} from "@/lib/library/cabinet-reader-adapters";
import { useAppStore } from "@/stores/app-store";
import { ROOT_CABINET_PATH } from "@/lib/cabinets/paths";

interface EpubViewerProps {
  path: string;
  title: string;
}

export function EpubViewer({ path, title }: EpubViewerProps) {
  const { resolvedTheme } = useTheme();
  const pendingEpubCfi = useAppStore((s) => s.pendingEpubCfi);
  const setPendingEpubCfi = useAppStore((s) => s.setPendingEpubCfi);
  const setSection = useAppStore((s) => s.setSection);

  const [item, setItem] = useState<LibraryItemRecord | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [convertingMd, setConvertingMd] = useState(false);

  const epubSrc = useMemo(
    () =>
      `/api/assets/${path
        .split("/")
        .filter(Boolean)
        .map(encodeURIComponent)
        .join("/")}`,
    [path]
  );

  // Ensure the EPUB is registered in `.cabinet.db` (`library_items`) so progress,
  // highlights, and sibling `<book>.notes.md` sync persist seamlessly.
  useEffect(() => {
    let cancelled = false;
    setItem(null);
    setResolveError(null);
    void fetch(`/api/library/items/by-path?path=${encodeURIComponent(path)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to index EPUB (${res.status})`);
        return (await res.json()) as { item?: LibraryItemRecord };
      })
      .then((data) => {
        if (!cancelled && data.item) setItem(data.item);
      })
      .catch((err) => {
        if (!cancelled) {
          setResolveError(err instanceof Error ? err.message : "Failed to load EPUB metadata");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  // Consume deep-link CFI once we have passed it down.
  const [activeCfi, setActiveCfi] = useState<string | null>(null);
  useEffect(() => {
    if (pendingEpubCfi) {
      setActiveCfi(pendingEpubCfi);
      setPendingEpubCfi(null);
    }
  }, [pendingEpubCfi, setPendingEpubCfi]);

  const documentSource = useMemo(
    () => createCabinetDocumentSource(path, item?.title || title),
    [path, item?.title, title]
  );
  const progressStore = useMemo(() => createCabinetProgressStore(), []);
  const annotationStore = useMemo(() => createCabinetAnnotationStore(), []);
  const settingsStore = useMemo(
    () => createCabinetSettingsStore(resolvedTheme === "dark" ? "dark" : "light"),
    [resolvedTheme]
  );

  const roomPath = useMemo(() => path.split("/")[0] || ROOT_CABINET_PATH, [path]);

  const hostActions = useMemo(
    () => ({
      onExportNotes: async (docId: string) => {
        const res = await fetch(
          `/api/library/items/${encodeURIComponent(docId)}/export-notes`,
          { method: "POST" }
        );
        if (!res.ok) return null;
        const data = (await res.json()) as { notesPath?: string | null };
        return data.notesPath ?? null;
      },
      onOpenNotesFile: (notesPath: string) => {
        void openMarkdownNotesInCabinet(notesPath);
      },
      onSaveWord: async (ctx: {
        documentId: string;
        word: string;
        phonetic?: string;
        definition?: string;
        contextQuote?: string;
        cfi?: string;
      }) => {
        await fetch("/api/library/vocabulary", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            itemId: ctx.documentId,
            roomPath,
            word: ctx.word,
            phonetic: ctx.phonetic ?? null,
            definition: ctx.definition ?? null,
            contextQuote: ctx.contextQuote ?? null,
            cfi: ctx.cfi ?? null,
          }),
        });
      },
      onLookupWord: lookupDictionaryWordInCabinet,
      onNativeTtsSpeak: speakNativeTtsInCabinet,
      onNativeTtsStop: stopNativeTtsInCabinet,
      onAskAgent: (ctx: {
        documentId: string;
        virtualPath?: string;
        cfi?: string;
        chapterTitle?: string;
        selection?: string;
      }) => {
        window.dispatchEvent(
          new CustomEvent("cabinet:open-editor-chat", {
            detail: {
              pagePath: ctx.virtualPath || path,
              initialPrompt: ctx.selection
                ? `Explain and connect this passage from "${item?.title || title}"${ctx.chapterTitle ? ` (${ctx.chapterTitle})` : ""}:\n\n> ${ctx.selection}`
                : `Let's discuss "${item?.title || title}"${ctx.chapterTitle ? ` — currently at ${ctx.chapterTitle}` : ""}.`,
            },
          })
        );
      },
    }),
    [item?.title, path, roomPath, title]
  );

  return (
    <ViewerLayout
      toolbar={
        <OfficeChrome
          path={path}
          title={item?.title || title}
          extLabel="EPUB"
          actions={
            <>
              <ToolbarButton
                icon={Library}
                label="Library"
                title="Open Room Library"
                onClick={() => setSection({ type: "library", cabinetPath: roomPath })}
              />
              <ToolbarButton
                icon={FileOutput}
                label={convertingMd ? "Converting…" : "To Markdown"}
                title="Convert EPUB into a searchable Markdown document in this room"
                disabled={convertingMd}
                onClick={async () => {
                  setConvertingMd(true);
                  try {
                    const res = await fetch("/api/ebooks/convert-markdown", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ path }),
                    });
                    if (res.ok) {
                      const data = (await res.json()) as { markdownPath?: string };
                      if (data.markdownPath) {
                        await openMarkdownNotesInCabinet(data.markdownPath);
                      }
                    }
                  } finally {
                    setConvertingMd(false);
                  }
                }}
              />
            </>
          }
          external={{ label: "Download EPUB", href: epubSrc }}
        />
      }
    >
      <div className="relative flex min-h-0 flex-1 flex-col">
        {resolveError ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-destructive">
            {resolveError}
          </div>
        ) : !item ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            Preparing book…
          </div>
        ) : (
          <EbookReaderView
            documentId={item.id}
            initialCfi={activeCfi}
            documentSource={documentSource}
            progressStore={progressStore}
            annotationStore={annotationStore}
            settingsStore={settingsStore}
            hostActions={hostActions}
            className="flex-1"
          />
        )}
      </div>
    </ViewerLayout>
  );
}
