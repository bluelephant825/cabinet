import { create } from "zustand";
import type { FrontMatter, SaveStatus } from "@/types";
import { fetchPage, savePage, FetchPageError, createPageApi } from "@/lib/api/client";
import { useCabinetsStore } from "@/stores/cabinets-store";

export type LoadStatus = "idle" | "loading" | "ok" | "missing" | "error";

interface EditorState {
  currentPath: string | null;
  cabinetId: string | null;
  assetBase: string | null;
  content: string;
  frontmatter: FrontMatter | null;
  revision: number;
  saveStatus: SaveStatus;
  loadStatus: LoadStatus;
  isDirty: boolean;
  isLoading: boolean;
  lastSavedAt: number | null;
  loadPage: (path: string) => Promise<void>;
  createMissingPage: (title: string) => Promise<void>;
  updateContent: (content: string) => void;
  /** Marks the active document dirty immediately while coalescing Markdown serialization. */
  markPendingEdit: () => void;
  /** Commits a coalesced/flushed Markdown conversion for the active document. */
  commitSerializedContent: (content: string) => void;
  /** Registers a synchronous flush callback for the mounted editor instance. */
  registerEditorFlush: (path: string, flush: () => void) => () => void;
  updateFrontmatter: (updates: Partial<FrontMatter>) => void;
  setFrontmatter: (frontmatter: FrontMatter) => void;
  save: () => Promise<void>;
  flushAll: () => Promise<boolean>;
  hasUnsavedChanges: () => boolean;
  /** Drain old-path writes, hold edits during the operation, then remap them. */
  mutatePath: (path: string, operation: () => Promise<string | null>) => Promise<string | null>;
  clear: () => void;
}

interface Draft {
  cabinetId: string | null;
  path: string;
  assetBase: string;
  content: string;
  frontmatter: FrontMatter;
  revision: number;
  savedRevision: number;
  pendingSerialization: boolean;
  status: SaveStatus;
  lastSavedAt: number | null;
  timer?: ReturnType<typeof setTimeout>;
  writing?: Promise<boolean>;
}

interface EditorDependencies {
  read: typeof fetchPage;
  write: (path: string, content: string, frontmatter: Partial<FrontMatter>, cabinetId: string | null) => Promise<void>;
  create: typeof createPageApi;
  cabinet: () => string | null | Promise<string | null>;
}

const empty = {
  currentPath: null, cabinetId: null, assetBase: null, content: "", frontmatter: null,
  revision: 0, saveStatus: "idle", loadStatus: "idle", isDirty: false,
  isLoading: false, lastSavedAt: null,
} as const;
const contains = (parent: string, path: string) => path === parent || path.startsWith(`${parent}/`);
const keyOf = (cabinet: string | null, path: string) => JSON.stringify([cabinet, path]);

// A factory makes lifecycle tests use exactly the production store with isolated
// requests and timers. Pending drafts belong to documents, never to a component.
export function createEditorStore(deps: EditorDependencies) {
  return create<EditorState>((set, get) => {
    const drafts = new Map<string, Draft>();
    const mutations = new Set<string>();
    let active: Draft | undefined;
    let activeSerializer: { path: string; flush: () => void } | null = null;
    let generation = 0;
    let statusTimer: ReturnType<typeof setTimeout> | undefined;

    const dirty = (draft: Draft) =>
      draft.revision !== draft.savedRevision || draft.pendingSerialization;
    const syncActiveSerializer = (draft: Draft | undefined) => {
      if (!draft || active !== draft) return;
      if (activeSerializer && activeSerializer.path === draft.path) {
        activeSerializer.flush();
      }
    };
    const held = (draft: Draft) => [...mutations].some((path) => contains(path, draft.path));
    const publish = (draft: Draft) => {
      if (active !== draft) return;
      set({
        currentPath: draft.path, cabinetId: draft.cabinetId, assetBase: draft.assetBase,
        content: draft.content, frontmatter: draft.frontmatter, revision: draft.revision,
        isDirty: dirty(draft), saveStatus: draft.status, lastSavedAt: draft.lastSavedAt,
        loadStatus: "ok", isLoading: false,
      });
    };
    const forgetClean = (draft: Draft) => {
      if (draft !== active && !dirty(draft) && !draft.writing) {
        drafts.delete(keyOf(draft.cabinetId, draft.path));
      }
    };
    const cache = (draft: Draft) => {
      // Never reuse the old, unscoped cache across cabinet restarts. Unknown
      // cabinet identities are intentionally memory-only.
      if (!draft.cabinetId || typeof window === "undefined") return;
      try {
        localStorage.setItem("kb-page-cache-v2", JSON.stringify({
          cabinetId: draft.cabinetId, path: draft.path, content: draft.content,
          frontmatter: draft.frontmatter, assetBase: draft.assetBase,
        }));
      } catch { /* Storage is optional. */ }
    };
    const flush = (draft: Draft): Promise<boolean> => {
      syncActiveSerializer(draft);
      clearTimeout(draft.timer);
      if (draft.writing) return draft.writing;
      if (held(draft)) return Promise.resolve(!dirty(draft));
      if (!dirty(draft)) return Promise.resolve(true);
      clearTimeout(statusTimer);
      draft.status = "saving";
      publish(draft);
      draft.writing = (async () => {
        while (dirty(draft)) {
          const snapshot = { ...draft, frontmatter: structuredClone(draft.frontmatter) };
          try {
            await deps.write(snapshot.path, snapshot.content, snapshot.frontmatter, snapshot.cabinetId);
          } catch {
            clearTimeout(draft.timer);
            draft.status = "error";
            publish(draft);
            return false;
          }
          draft.savedRevision = snapshot.revision;
          // A newer draft is still unsaved, even if this write succeeded.
          if (!dirty(draft)) {
            draft.lastSavedAt = Date.now();
            draft.status = "saved";
            if (active === draft) cache(draft);
          }
          publish(draft);
        }
        if (active === draft) {
          const revision = draft.revision;
          const loadGeneration = generation;
          statusTimer = setTimeout(() => {
            if (active !== draft || generation !== loadGeneration || draft.revision !== revision) return;
            draft.status = "idle";
            publish(draft);
          }, 2000);
        }
        return true;
      })().finally(() => {
        draft.writing = undefined;
        forgetClean(draft);
      });
      return draft.writing;
    };
    const update = (patch: Partial<Pick<Draft, "content" | "frontmatter">>) => {
      // Loading/error/initial-empty transactions cannot create a writable draft.
      if (!active || get().loadStatus !== "ok") return;
      Object.assign(active, patch);
      active.revision++;
      if (active.status !== "saving") active.status = "idle";
      clearTimeout(statusTimer);
      clearTimeout(active.timer);
      const draft = active;
      draft.timer = setTimeout(() => { void flush(draft); }, 500);
      publish(draft);
    };

    return {
      ...empty,
      loadPage: async (path) => {
        const loadGeneration = ++generation;
        clearTimeout(statusTimer);
        const previous = active;
        if (previous && previous.path !== path) {
          syncActiveSerializer(previous);
        }
        const revision = previous?.revision;
        if (previous?.path !== path) {
          if (previous) void flush(previous);
          active = undefined;
          if (previous) forgetClean(previous);
          set({ ...empty, currentPath: path, loadStatus: "loading", isLoading: true });
        }
        const cabinetId = await deps.cabinet();
        if (generation !== loadGeneration) return;
        if (previous?.path === path && previous.cabinetId === cabinetId && dirty(previous)) return;
        if (active && active.cabinetId !== cabinetId) {
          active = undefined;
          set({ ...empty, currentPath: path, loadStatus: "loading", isLoading: true });
        }
        const retained = drafts.get(keyOf(cabinetId, path));
        if (retained && dirty(retained)) {
          active = retained;
          publish(retained);
          return;
        }
        let cached = false;
        if (!active && cabinetId && typeof window !== "undefined") {
          try {
            const value = JSON.parse(localStorage.getItem("kb-page-cache-v2") || "null");
            if (value?.cabinetId === cabinetId && value.path === path && typeof value.content === "string") {
              set({ content: value.content, frontmatter: value.frontmatter, assetBase: value.assetBase, isLoading: false });
              cached = true;
            }
          } catch { /* A damaged cache is disposable. */ }
        }
        try {
          const page = await deps.read(path);
          if (generation !== loadGeneration || (active === previous && active && active.revision !== revision)) return;
          const draft: Draft = {
            cabinetId, path, assetBase: page.assetBase ?? path, content: page.content,
            frontmatter: page.frontmatter, revision: 0, savedRevision: 0,
            pendingSerialization: false,
            status: "idle", lastSavedAt: null,
          };
          active = draft;
          drafts.set(keyOf(cabinetId, path), draft);
          publish(draft);
          cache(draft);
        } catch (error) {
          if (generation !== loadGeneration || (active === previous && active && active.revision !== revision)) return;
          // A failed refresh leaves an already loaded page editable.
          if (active) return;
          set({
            ...(cached ? {} : { content: "", frontmatter: null }), isLoading: false,
            loadStatus: error instanceof FetchPageError && error.status === 404 ? "missing" : "error",
          });
        }
      },
      createMissingPage: async (title) => {
        const { currentPath } = get();
        if (!currentPath || get().loadStatus !== "missing") return;
        const loadGeneration = generation;
        set({ loadStatus: "loading" });
        try {
          await deps.create(currentPath, title);
          if (generation === loadGeneration) await get().loadPage(currentPath);
        } catch {
          if (generation === loadGeneration) set({ loadStatus: "error" });
        }
      },
      updateContent: (content) => {
        if (!active) return;
        active.pendingSerialization = false;
        if (active.content !== content) update({ content });
        else publish(active);
      },
      markPendingEdit: () => {
        if (!active || get().loadStatus !== "ok") return;
        if (active.pendingSerialization) return;
        active.pendingSerialization = true;
        if (active.status !== "saving") active.status = "idle";
        clearTimeout(statusTimer);
        publish(active);
      },
      commitSerializedContent: (content) => {
        if (!active || get().loadStatus !== "ok") return;
        active.pendingSerialization = false;
        if (active.content !== content) update({ content });
        else publish(active);
      },
      registerEditorFlush: (path, flushFn) => {
        const entry = { path, flush: flushFn };
        activeSerializer = entry;
        return () => {
          if (activeSerializer === entry) activeSerializer = null;
        };
      },
      updateFrontmatter: (updates) => {
        if (!active) return;
        const frontmatter = { ...active.frontmatter, ...updates };
        for (const key of Object.keys(updates)) if (updates[key] === undefined) delete frontmatter[key];
        update({ frontmatter });
      },
      setFrontmatter: (frontmatter) => update({ frontmatter: structuredClone(frontmatter) }),
      save: async () => { if (active) await flush(active); },
      flushAll: async () => (await Promise.all([...drafts.values()].map(flush))).every(Boolean),
      hasUnsavedChanges: () => [...drafts.values()].some(dirty),
      mutatePath: async (path, operation) => {
        if ([...mutations].some((other) => contains(other, path) || contains(path, other))) {
          throw new Error("A file operation is already in progress");
        }
        const affected = [...drafts.values()].filter((draft) => contains(path, draft.path));
        if (!(await Promise.all(affected.map(flush))).every(Boolean)) {
          throw new Error("Save failed. Retry saving before moving or deleting this page.");
        }
        mutations.add(path);
        try {
          const destination = await operation();
          if (get().currentPath && contains(path, get().currentPath!)) generation++;
          for (const draft of affected) {
            clearTimeout(draft.timer);
            drafts.delete(keyOf(draft.cabinetId, draft.path));
            if (destination === null) {
              if (active === draft) { active = undefined; set({ ...empty }); }
            } else {
              draft.path = destination + draft.path.slice(path.length);
              if (contains(path, draft.assetBase)) draft.assetBase = destination + draft.assetBase.slice(path.length);
              drafts.set(keyOf(draft.cabinetId, draft.path), draft);
              publish(draft);
            }
          }
          return destination;
        } finally {
          mutations.delete(path);
          for (const draft of affected) if (drafts.get(keyOf(draft.cabinetId, draft.path)) === draft && dirty(draft)) void flush(draft);
        }
      },
      clear: () => {
        generation++;
        clearTimeout(statusTimer);
        const previous = active;
        if (previous) syncActiveSerializer(previous);
        active = undefined;
        set({ ...empty });
        if (previous) { void flush(previous); forgetClean(previous); }
      },
    };
  });
}

export const useEditorStore = createEditorStore({
  read: fetchPage, create: createPageApi,
  write: (path, content, frontmatter, cabinetId) => {
    if (useCabinetsStore.getState().activeCabinet !== cabinetId) {
      return Promise.reject(new Error("The active cabinet changed; the draft remains in its original cabinet."));
    }
    return savePage(path, content, frontmatter);
  },
  cabinet: async () => {
    await useCabinetsStore.getState().load();
    return useCabinetsStore.getState().activeCabinet;
  },
});
