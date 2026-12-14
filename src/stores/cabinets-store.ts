import { create } from "zustand";
import { getHost } from "@/lib/host";
import { beginStaleRecovery } from "@/lib/api/stale-process-client";
import { flushCsvDocuments } from "@/stores/csv-documents";
import { useEditorStore } from "@/stores/editor-store";
import { useTreeStore } from "@/stores/tree-store";

export interface CabinetMetaClient {
  /** Folder name = display name (Obsidian-style: the cabinet IS its folder). */
  name: string;
  /** Whether this cabinet is the one the server is currently bound to. */
  active: boolean;
}

interface CabinetsState {
  cabinets: CabinetMetaClient[];
  /** Name of the active cabinet (the server's current content root). */
  activeCabinet: string | null;
  loaded: boolean;
  loading: boolean;
  /** Fetch the cabinet list. No-op if already loaded unless `force`. */
  load: (force?: boolean) => Promise<void>;
  /** Create a new cabinet folder. Returns its name on success, null on failure. */
  create: (name: string) => Promise<string | null>;
  /**
   * Switch the active cabinet. Persists the choice server-side then restarts the
   * app — DATA_DIR is resolved once at boot, so rebinding the content root to a
   * different cabinet requires a fresh process (Obsidian-style reload-on-switch).
   */
  switchTo: (name: string) => Promise<void>;
}

let loadRequest: Promise<void> | null = null;

/**
 * Client cache + mutations for the cabinet list. A root cabinet is a folder that is
 * a direct child of the data folder; each maps to an isolated Obsidian-style
 * workspace (its own rooms, agents, chats). `bookmarks.json` and other global
 * state live one level up in the parent data folder and are shared across
 * cabinets — so switching cabinets never loses your bookmarks.
 */
export const useCabinetsStore = create<CabinetsState>((set, get) => ({
  cabinets: [],
  activeCabinet: null,
  loaded: false,
  loading: false,
  load: (force = false) => {
    if (loadRequest) return loadRequest;
    if (get().loaded && !force) return Promise.resolve();
    set({ loading: true });
    loadRequest = (async () => {
      try {
        const res = await fetch("/api/cabinets", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as {
          cabinets?: CabinetMetaClient[];
          activeCabinet?: string | null;
        };
        set({
          cabinets: data.cabinets ?? [],
          activeCabinet: data.activeCabinet ?? null,
          loaded: true,
        });
      } catch {
        // ignore — a later interaction retries
      } finally {
        set({ loading: false });
        loadRequest = null;
      }
    })();
    return loadRequest;
  },
  create: async (name) => {
    try {
      const res = await fetch("/api/cabinets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { name?: string };
      await get().load(true);
      return data.name ?? null;
    } catch {
      return null;
    }
  },
  switchTo: async (name) => {
    if (!(await useEditorStore.getState().flushAll()) || !(await flushCsvDocuments())) {
      throw new Error("Save failed. Retry saving before switching cabinets.");
    }
    const res = await fetch("/api/cabinets", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) return;
    // The `kb-tree-cache` is shared by the stable shell origin. Drop it before the
    // restart so the new cabinet cannot briefly repaint the previous tree.
    useTreeStore.getState().resetForCabinetSwitch();
    // Server has persisted the new active cabinet. Rebind the content root by
    // restarting: relaunch the desktop shell when running in one, else
    // fall back to a full page reload (dev still needs a manual server restart
    // for the new DATA_DIR to take effect).
    if (typeof window !== "undefined") {
      const host = getHost();
      if (host.kind === "chromium") {
        // The app may exit before the restart response reaches this document.
        // Start recovery first so either an OK response or a dropped request
        // leads to the same reload once the new cabinet's server is healthy.
        beginStaleRecovery();
        try {
          const restart = await fetch("/api/system/restart", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ target: "all" }),
          });
          if (restart.ok) return;
        } catch {}
        await useTreeStore.getState().loadTree({ fresh: true }).catch(() => {});
        alert(`Cabinet switched to "${name}". Please quit and reopen Cabinet to apply the change.`);
        return;
      }
      if (host.capabilities.windows) {
        await host.windows.relaunch();
        return;
      }
      // If we are not running in Electron (e.g. standard web browser in dev),
      // we must let the user know they need to manually restart their server
      // process for the new cabinet root path (DATA_DIR) to take effect.
      alert(
        `Cabinet switched to "${name}".\n\nPlease restart your Cabinet dev server/daemon process to apply the change.`
      );
      window.location.reload();
    }
  },
}));
