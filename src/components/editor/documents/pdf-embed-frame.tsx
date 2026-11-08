"use client";

/**
 * The EmbedPDF frame — the default PDF surface inside
 * `/document-editor#format=pdf`. Viewing, annotations, comments, forms,
 * signatures, redaction and page edits run in the EmbedPDF viewer (PDFium
 * wasm, served from this origin). Saves go out as whole-document bytes
 * through the revision-checked PUT /api/documents/save, and the GenOffice
 * editor stays alongside as the "Edit content" mode (see pdf-frame.tsx).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PDFViewer, type Layout, type Viewer } from "@embedpdf/viewer-react";

import { createFrameBridge, type BridgeMessage } from "@/lib/documents/frame-bridge";
import { putPdfBytes } from "@/lib/documents/pdf-bytes-save";
import { useLocale } from "@/i18n/use-locale";
import {
  cabinetPdfCommands,
  cabinetPdfLayout,
  embedpdfLocale,
  embedpdfTheme,
  type CabinetPdfAppState,
} from "./embedpdf-config";
import "../../../app/document-editor/document-editor.css";

interface InitMsg {
  virtualPath: string;
  sessionId: string;
  revision: string;
  readOnlyReason?: string;
  theme: "light" | "dark";
  locale: string;
}

interface Props {
  /** Switch to the GenOffice content editor. Runs after a clean flush. */
  onEditContent?: () => void;
}

async function fetchBytes(virtualPath: string): Promise<{
  bytes: ArrayBuffer;
  revision: string;
}> {
  const qs = new URLSearchParams({ path: virtualPath });
  const res = await fetch(`/api/documents/asset?${qs}`);
  if (res.status === 409) {
    const json = await res.json().catch(() => ({}));
    const err = new Error("Document changed on disk") as Error & {
      code?: string;
      currentRevision?: string;
    };
    err.code = "conflict";
    err.currentRevision = json.currentRevision;
    throw err;
  }
  if (!res.ok) throw new Error(`Could not load document (${res.status})`);
  return { bytes: await res.arrayBuffer(), revision: res.headers.get("etag")?.replaceAll('"', "") ?? "" };
}

export default function PdfEmbedFrame({ onEditContent }: Props) {
  const { t } = useLocale();
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ currentRevision?: string } | null>(null);
  const [fetched, setFetched] = useState<ArrayBuffer | null>(null);
  const [viewerReady, setViewerReady] = useState(false);
  const [themeMode, setThemeMode] = useState<"light" | "dark">("light");
  const [localeTag, setLocaleTag] = useState("en");
  const [readOnly, setReadOnly] = useState(false);

  const st = useRef({
    bridge: null as ReturnType<typeof createFrameBridge> | null,
    init: null as InitMsg | null,
    revision: "",
    dirty: false,
    saving: false,
    readOnly: false,
    disposed: false,
    autosaveTimer: null as ReturnType<typeof setTimeout> | null,
    /** A revision-changed notice received while a save was in flight. */
    deferredRevision: null as string | null,
    /** Settles when the in-flight save finishes, so a flush can wait on it. */
    savePromise: null as Promise<void> | null,
    viewer: null as Viewer | null,
    documentId: null as string | null,
    readySent: false,
    offViewerEvents: [] as (() => void)[],
  });
  const onEditContentRef = useRef(onEditContent);
  onEditContentRef.current = onEditContent;

  const sendState = useCallback((extra?: Record<string, unknown>) => {
    const s = st.current;
    s.bridge?.send("state", { dirty: s.dirty, saving: s.saving, ...extra });
  }, []);

  const markDirty = useCallback(
    (dirty: boolean) => {
      const s = st.current;
      s.dirty = dirty;
      sendState();
      if (s.autosaveTimer) clearTimeout(s.autosaveTimer);
      if (dirty) {
        s.autosaveTimer = setTimeout(() => void doSaveRef.current("autosave"), 2000);
      }
    },
    [sendState],
  );

  const loadBytes = useCallback(async () => {
    const s = st.current;
    const init = s.init;
    if (!init) return;
    const { bytes, revision } = await fetchBytes(init.virtualPath);
    if (revision) s.revision = revision;
    setFetched(bytes);
  }, []);

  /**
   * Apply a revision-changed notice: reload a clean document, flag a
   * conflict when local changes would be overwritten. Callers must defer
   * while a save is in flight — the daemon echoes our own commits and the
   * comparison is only meaningful against the post-save revision.
   */
  const handleIncomingRevision = useCallback(
    (incoming: string) => {
      const s = st.current;
      if (!incoming) return;
      if (!s.dirty && incoming !== s.revision) {
        void loadBytes()
          .then(() => setConflict(null))
          .catch(() => {});
      } else if (incoming !== s.revision) {
        setConflict({ currentRevision: incoming });
        s.bridge?.send("conflict", { currentRevision: incoming });
      }
    },
    [loadBytes],
  );

  const doSave = useCallback(
    async (reason: "manual" | "autosave" | "flush"): Promise<void> => {
      const s = st.current;
      if (s.saving && reason === "flush" && s.savePromise) {
        await s.savePromise;
        return doSaveRef.current("flush");
      }
      if (s.saving || s.disposed || s.readOnly) return;
      const viewer = s.viewer;
      const documentId = s.documentId;
      const unsaved =
        s.dirty ||
        (viewer != null && documentId != null
          ? (viewer.documents.get(documentId)?.hasUnsavedChanges ?? false)
          : false);
      if (!viewer || !documentId || !unsaved) {
        s.dirty = false;
        sendState();
        // A host flush still needs a `saved` reply when there is nothing
        // to write, or the 30s timeout in document-editor-host fires.
        if (reason === "flush") s.bridge?.send("saved", { revision: s.revision });
        return;
      }
      s.saving = true;
      let settle!: () => void;
      s.savePromise = new Promise<void>((resolve) => (settle = resolve));
      sendState();
      try {
        // download() returns the document with every change and resets the
        // viewer's unsaved flag; changes made during the PUT re-flag it.
        const bytes = await viewer.documents.download(documentId);
        const res = await putPdfBytes({
          virtualPath: s.init!.virtualPath,
          baseRevision: s.revision,
          bytes,
        });
        s.revision = res.revision;
        s.dirty = viewer.documents.get(documentId)?.hasUnsavedChanges ?? false;
        if (!s.dirty) setConflict(null);
        s.bridge?.send("saved", { revision: res.revision });
        // Changes landed while the save was in flight — save again.
        if (s.dirty) void doSaveRef.current("autosave");
      } catch (err) {
        const e = err as { code?: string; currentRevision?: string; message?: string };
        if (e.code === "conflict") {
          setConflict({ currentRevision: e.currentRevision });
          s.bridge?.send("conflict", { currentRevision: e.currentRevision ?? "" });
        } else {
          sendState({ error: e.message ?? "Save failed" });
        }
        if (reason === "flush") throw err;
      } finally {
        s.saving = false;
        s.savePromise = null;
        settle();
        sendState();
        // A revision-changed notice that arrived mid-save: re-evaluate now
        // that s.revision reflects whatever this save committed.
        if (s.deferredRevision != null) {
          const rev = s.deferredRevision;
          s.deferredRevision = null;
          handleIncomingRevision(rev);
        }
      }
    },
    [handleIncomingRevision, sendState],
  );

  const doSaveRef = useRef(doSave);
  doSaveRef.current = doSave;

  // ── bridge ──────────────────────────────────────────────────────────────

  const onBridgeMessage = useCallback(
    (msg: BridgeMessage) => {
      const s = st.current;
      switch (msg.type) {
        case "init": {
          if (s.init) break;
          s.init = msg as unknown as InitMsg;
          s.revision = s.init.revision;
          s.readOnly = Boolean(s.init.readOnlyReason);
          document.documentElement.dataset.theme = s.init.theme;
          setThemeMode(s.init.theme === "dark" ? "dark" : "light");
          setLocaleTag(embedpdfLocale(s.init.locale));
          setReadOnly(s.readOnly);
          void loadBytes().catch((e: Error) => {
            setStatus("error");
            setErrorText(e.message);
          });
          break;
        }
        case "save-request":
          void doSaveRef.current("flush").catch((e: Error) => sendState({ error: e.message }));
          break;
        case "revision-changed": {
          const incoming = String(msg.revision ?? "");
          if (s.saving) {
            // Defer until the save settles — the daemon echoes our own
            // commits and the comparison needs the post-save revision.
            s.deferredRevision = incoming;
            break;
          }
          handleIncomingRevision(incoming);
          break;
        }
        case "theme": {
          const mode = String(msg.theme ?? "light") === "dark" ? "dark" : "light";
          document.documentElement.dataset.theme = mode;
          setThemeMode(mode);
          break;
        }
        case "dispose":
          s.disposed = true;
          break;
      }
    },
    [handleIncomingRevision, loadBytes, sendState],
  );

  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const channel = hash.get("channel") ?? "";
    if (!channel) {
      setStatus("error");
      setErrorText("Missing bridge channel");
      return;
    }
    const bridge = createFrameBridge(channel, onBridgeMessage);
    const s = st.current;
    s.bridge = bridge;
    bridge.send("request", { action: "init" });

    const unloadHandler = (e: BeforeUnloadEvent) => {
      if (s.dirty || s.saving) e.preventDefault();
    };
    window.addEventListener("beforeunload", unloadHandler);
    return () => {
      bridge.dispose();
      for (const off of s.offViewerEvents) off();
      if (s.autosaveTimer) clearTimeout(s.autosaveTimer);
      window.removeEventListener("beforeunload", unloadHandler);
    };
  }, [onBridgeMessage]);

  // ── viewer wiring ───────────────────────────────────────────────────────

  const handleViewerReady = useCallback(
    (viewer: Viewer) => {
      const s = st.current;
      for (const off of s.offViewerEvents) off();
      s.offViewerEvents = [];
      s.viewer = viewer;
      setViewerReady(true);
      s.offViewerEvents.push(
        viewer.documents.onUnsavedChangesChanged(({ documentId, hasUnsavedChanges }) => {
          if (documentId !== s.documentId) return;
          markDirty(hasUnsavedChanges);
        }),
        viewer.documents.onOpenFailed(({ error }) => {
          setStatus("error");
          setErrorText(error.message);
        }),
      );
    },
    [markDirty],
  );

  const handleDocumentChange = useCallback(
    (documentId: string | null) => {
      const s = st.current;
      s.documentId = documentId;
      if (documentId && !s.readySent && s.init) {
        s.readySent = true;
        setStatus("ready");
        s.bridge?.send("ready", { virtualPath: s.init.virtualPath });
        sendState();
      }
    },
    [sendState],
  );

  // The commands, layout and appState identities feed the viewer's live
  // config diff — keep them referentially stable or every render mounts a
  // new viewer.
  const saveLabel = t("pdfEditor:save");
  const editContentLabel = t("pdfEditor:editContent");
  const commands = useMemo(
    () => cabinetPdfCommands({ save: saveLabel, editContent: editContentLabel }),
    [saveLabel, editContentLabel],
  );
  const hasEditContent = onEditContent != null;
  const layout = useCallback(
    (l: Layout) => cabinetPdfLayout(l, { editContent: hasEditContent }),
    [hasEditContent],
  );
  const appState = useMemo<CabinetPdfAppState>(
    () => ({
      readOnly,
      save: () => doSaveRef.current("manual"),
      editContent: hasEditContent
        ? async () => {
            // The mode switch flushes first; a failed save keeps this mode.
            await doSaveRef.current("flush");
            onEditContentRef.current?.();
          }
        : undefined,
    }),
    [readOnly, hasEditContent],
  );
  const theme = useMemo(() => embedpdfTheme(themeMode), [themeMode]);

  return (
    <div className="doc-editor-frame pdf-app" data-testid="pdf-embed-frame">
      {conflict && (
        <div className="doc-conflict-banner" role="alert">
          <span>{t("docxEditor:conflictBanner")}</span>
          <span className="doc-conflict-actions">
            <button
              type="button"
              onClick={() => {
                if (window.confirm(t("docxEditor:confirmReload"))) {
                  const s = st.current;
                  s.dirty = false;
                  setConflict(null);
                  void loadBytes().then(() => sendState());
                }
              }}
            >
              {t("docxEditor:reloadLatest")}
            </button>
            <button type="button" onClick={() => st.current.bridge?.send("request", { action: "save-copy" })}>
              {t("docxEditor:saveACopy")}
            </button>
          </span>
        </div>
      )}
      {status === "loading" && <div className="doc-editor-frame-status">{t("docxEditor:loading")}</div>}
      {status === "error" && (
        <div className="doc-editor-frame-status">{errorText ?? t("docxEditor:loadFailed")}</div>
      )}
      {fetched && (
        <PDFViewer
          // Bytes go in only once the viewer is live — a document opened
          // during mount (byte sources resolve near-synchronously) races the
          // stage's subscription and the stage stays empty.
          src={viewerReady ? fetched : null}
          className="pdf-embed-viewer"
          style={{ flex: 1, minHeight: 0 }}
          theme={theme}
          locale={localeTag}
          warnBeforeLeaving={false}
          readOnly={readOnly}
          disable={["documents.open"]}
          commands={commands}
          layout={layout}
          appState={appState}
          onReady={handleViewerReady}
          onDocumentChange={handleDocumentChange}
        />
      )}
    </div>
  );
}
