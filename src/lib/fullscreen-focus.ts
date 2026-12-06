import { useAppStore } from "@/stores/app-store";

interface WebkitFullscreenDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface WebkitFullscreenElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

export interface FullscreenPanelSnapshot {
  sidebarCollapsed: boolean;
  aiPanelCollapsed: boolean;
  taskPanelOpen: boolean;
}

const BLOCKING_OVERLAY_SELECTOR =
  '[role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"]), dialog[open]';

let savedPanels: FullscreenPanelSnapshot | null = null;

export function getFullscreenElement(
  doc: Document | null = typeof document !== "undefined" ? document : null
): Element | null {
  if (!doc) return null;
  const webkitDoc = doc as WebkitFullscreenDocument;
  return doc.fullscreenElement ?? webkitDoc.webkitFullscreenElement ?? null;
}

export function hasOpenBlockingOverlay(
  doc: Document | null = typeof document !== "undefined" ? document : null
): boolean {
  if (!doc || typeof doc.querySelector !== "function") return false;
  return Boolean(doc.querySelector(BLOCKING_OVERLAY_SELECTOR));
}

export function getSavedFullscreenPanels(): FullscreenPanelSnapshot | null {
  return savedPanels;
}

export function clearSavedFullscreenPanels(): void {
  savedPanels = null;
}

/**
 * Restore sidebar, AI panel, and task panel state captured before entering
 * fullscreen focus mode. Safe to call multiple times (idempotent).
 */
export function restoreSavedFullscreenPanels(): void {
  const snapshot = savedPanels;
  if (!snapshot) return;
  savedPanels = null;
  const store = useAppStore.getState();
  store.setSidebarCollapsed(snapshot.sidebarCollapsed);
  store.setAiPanelCollapsed(snapshot.aiPanelCollapsed);
  if (snapshot.taskPanelOpen) {
    store.reopenTaskPanel();
  }
}

async function requestDocumentFullscreen(doc: Document): Promise<void> {
  const root = doc.documentElement as WebkitFullscreenElement | null;
  if (!root) return;
  if (typeof root.requestFullscreen === "function") {
    await root.requestFullscreen();
  } else if (typeof root.webkitRequestFullscreen === "function") {
    await root.webkitRequestFullscreen();
  }
}

async function exitDocumentFullscreen(doc: Document): Promise<void> {
  const webkitDoc = doc as WebkitFullscreenDocument;
  if (!getFullscreenElement(doc)) return;
  if (typeof doc.exitFullscreen === "function") {
    await doc.exitFullscreen();
  } else if (typeof webkitDoc.webkitExitFullscreen === "function") {
    await webkitDoc.webkitExitFullscreen();
  }
}

export async function enterFullscreenFocus(
  doc: Document = document
): Promise<void> {
  const store = useAppStore.getState();
  if (!savedPanels) {
    savedPanels = {
      sidebarCollapsed: store.sidebarCollapsed,
      aiPanelCollapsed: store.aiPanelCollapsed,
      taskPanelOpen: store.taskPanelOpen,
    };
  }
  try {
    await requestDocumentFullscreen(doc);
    store.setSidebarCollapsed(true);
    store.setAiPanelCollapsed(true);
    if (store.taskPanelOpen) {
      store.closeTaskPanel();
    }
  } catch (error) {
    savedPanels = null;
    throw error;
  }
}

export async function exitFullscreenFocus(
  doc: Document = document
): Promise<void> {
  try {
    await exitDocumentFullscreen(doc);
  } finally {
    restoreSavedFullscreenPanels();
  }
}

export async function toggleFullscreenFocus(
  doc: Document = document
): Promise<void> {
  if (getFullscreenElement(doc)) {
    await exitFullscreenFocus(doc);
  } else {
    await enterFullscreenFocus(doc);
  }
}

export function subscribeFullscreenChange(
  listener: (inFullscreen: boolean) => void,
  doc: Document | null = typeof document !== "undefined" ? document : null
): () => void {
  if (!doc) return () => {};
  const update = () => {
    listener(Boolean(getFullscreenElement(doc)));
  };
  update();
  doc.addEventListener("fullscreenchange", update);
  doc.addEventListener("webkitfullscreenchange", update);
  return () => {
    doc.removeEventListener("fullscreenchange", update);
    doc.removeEventListener("webkitfullscreenchange", update);
  };
}

/**
 * Handle an Escape keydown event while document fullscreen is active.
 * Returns true if the event triggered a fullscreen exit.
 */
export function handleFullscreenEscapeKey(
  event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "preventDefault"> & {
    target?: EventTarget | null;
  },
  doc: Document = document
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  if (!getFullscreenElement(doc)) return false;

  const targetNode = event.target as { ownerDocument?: Document | null } | null | undefined;
  const targetDoc = targetNode?.ownerDocument ?? doc;
  if (
    hasOpenBlockingOverlay(doc) ||
    (targetDoc !== doc && hasOpenBlockingOverlay(targetDoc))
  ) {
    return false;
  }

  event.preventDefault();
  void exitFullscreenFocus(doc).catch((error) => {
    console.error(error);
  });
  return true;
}
