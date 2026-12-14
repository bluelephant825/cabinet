"use client";

import { useLocale } from "@/i18n/use-locale";
import { useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { useTheme } from "next-themes";
import { ContentSheet } from "@/components/layout/content-sheet";
import {
  EbookReaderView,
  LibraryWorkspace,
  type LibraryItemRecord,
} from "@/vendor/ebook-reader";
import {
  createCabinetAnnotationStore,
  createCabinetLibraryAdapter,
  createCabinetProgressStore,
  createCabinetRssDocumentSource,
  createCabinetSettingsStore,
  lookupDictionaryWordInCabinet,
  openMarkdownNotesInCabinet,
  speakNativeTtsInCabinet,
  stopNativeTtsInCabinet,
} from "@/lib/library/cabinet-reader-adapters";
import { useAppStore } from "@/stores/app-store";
import { ROOT_CABINET_PATH } from "@/lib/cabinets/paths";

export function LibraryView() {
  const { t } = useLocale();
  const { resolvedTheme } = useTheme();
  const section = useAppStore((s) => s.section);
  const setSection = useAppStore((s) => s.setSection);

  const [openArticle, setOpenArticle] = useState<{
    item: LibraryItemRecord;
    cfi?: string;
  } | null>(null);

  const roomPath = useMemo(() => {
    const raw = section.cabinetPath?.trim();
    if (!raw || raw === ROOT_CABINET_PATH || raw === "__root__" || raw === "/") {
      return "";
    }
    return raw.split("/")[0];
  }, [section.cabinetPath]);

  const adapter = useMemo(
    () =>
      createCabinetLibraryAdapter(roomPath, {
        onOpenRssArticle: (item, cfi) => setOpenArticle({ item, cfi }),
      }),
    [roomPath]
  );

  const articleDocSource = useMemo(
    () =>
      openArticle
        ? createCabinetRssDocumentSource(openArticle.item.title)
        : null,
    [openArticle]
  );
  const progressStore = useMemo(() => createCabinetProgressStore(), []);
  const annotationStore = useMemo(() => createCabinetAnnotationStore(), []);
  const settingsStore = useMemo(
    () => createCabinetSettingsStore(resolvedTheme === "dark" ? "dark" : "light"),
    [resolvedTheme]
  );

  if (openArticle && articleDocSource) {
    return (
      <ContentSheet className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b bg-muted/30 px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={() => setOpenArticle(null)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to Library</span>
          </button>
          <span className="truncate font-medium text-foreground">
            {openArticle.item.title}
          </span>
        </div>
        <EbookReaderView
          documentId={openArticle.item.id}
          initialCfi={openArticle.cfi ?? null}
          documentSource={articleDocSource}
          progressStore={progressStore}
          annotationStore={annotationStore}
          settingsStore={settingsStore}
          hostActions={{
            onExportNotes: async (docId) => {
              const res = await fetch(
                `/api/library/items/${encodeURIComponent(docId)}/export-notes`,
                { method: "POST" }
              );
              if (!res.ok) return null;
              const data = (await res.json()) as { notesPath?: string | null };
              return data.notesPath ?? null;
            },
            onOpenNotesFile: (notesPath) => {
              void openMarkdownNotesInCabinet(notesPath);
            },
            onSaveWord: async (ctx) => {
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
            onAskAgent: (ctx) => {
              window.dispatchEvent(
                new CustomEvent("cabinet:open-editor-chat", {
                  detail: {
                    pagePath: openArticle.item.notesMdPath || "",
                    initialPrompt: ctx.selection
                      ? `Explain and connect this passage from "${openArticle.item.title}":\n\n> ${ctx.selection}`
                      : `Let's discuss the saved article "${openArticle.item.title}".`,
                  },
                })
              );
            },
          }}
          className="flex-1"
        />
      </ContentSheet>
    );
  }

  return (
    <ContentSheet className="flex min-h-0 flex-1 overflow-hidden">
      <LibraryWorkspace
        key={roomPath}
        syncLabels={{ incomplete: t("librarySync:incomplete"), failed: t("librarySync:failed"), retry: t("librarySync:retry") }}
        roomPath={roomPath}
        adapter={adapter}
        initialSubView={section.libraryTab ?? "library"}
        onSubViewChange={(next) => {
          setSection({
            type: "library",
            cabinetPath: section.cabinetPath,
            libraryTab: next,
          });
        }}
        className="flex-1"
      />
    </ContentSheet>
  );
}
