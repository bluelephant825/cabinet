import type {
  LibraryDataAdapter,
  LibraryItemRecord,
  LibraryShelfRecord,
  ReadingAnnotation,
  VocabularyRecord,
} from "./types";

export type LibrarySyncIssue = "incomplete" | "failed" | null;

export interface LibraryLoadCallbacks {
  onItems: (items: LibraryItemRecord[], shelves: LibraryShelfRecord[]) => void;
  onSyncIssue: (issue: LibrarySyncIssue) => void;
  onLoadingChange: (loading: boolean) => void;
  onSyncingChange?: (syncing: boolean) => void;
  onWorkbenchData?: (annotations: ReadingAnnotation[], words: VocabularyRecord[]) => void;
}

/**
 * Coordinates cached-first Library loading with a single background disk sync
 * per room. Guarantees:
 * - Cached items (`sync=0`) render immediately before slow disk scans complete.
 * - Switching rooms invalidates all in-flight cached, synced, and workbench
 *   responses so stale room data can never paint.
 * - Background sync failures retain the last known cached items and surface a
 *   retryable issue instead of wiping the shelf.
 */
export function createLibraryLoadCoordinator(
  adapter: Pick<LibraryDataAdapter, "listLibrary" | "listAnnotations" | "listVocabulary">,
  callbacks: LibraryLoadCallbacks
) {
  let generation = 0;
  let workbenchLoadedRoom: string | null = null;
  let workbenchGeneration = 0;

  const invalidate = () => {
    generation++;
    workbenchGeneration++;
  };

  const loadLibrary = async (roomPath: string, opts: { forceSyncOnly?: boolean } = {}) => {
    const gen = ++generation;
    const isCurrent = () => generation === gen;

    if (!opts.forceSyncOnly) {
      callbacks.onLoadingChange(true);
      let cachedSucceeded = false;
      try {
        const cached = await adapter.listLibrary({ room: roomPath, sync: false });
        if (!isCurrent()) return;
        callbacks.onItems(cached.items, cached.shelves);
        callbacks.onSyncIssue(null);
        cachedSucceeded = true;
      } catch {
        // Cached read failed; fall through to sync attempt so error/retry is surfaced cleanly.
      } finally {
        if (isCurrent()) callbacks.onLoadingChange(false);
      }

      if (!isCurrent()) return;
      callbacks.onSyncingChange?.(true);
      try {
        const synced = await adapter.listLibrary({ room: roomPath, sync: true });
        if (!isCurrent()) return;
        callbacks.onItems(synced.items, synced.shelves);
        callbacks.onSyncIssue(synced.sync?.complete === false ? "incomplete" : null);
      } catch {
        if (!isCurrent()) return;
        // Keep last known cached items visible if we already rendered them.
        callbacks.onSyncIssue("failed");
        if (!cachedSucceeded) callbacks.onLoadingChange(false);
      } finally {
        if (isCurrent()) callbacks.onSyncingChange?.(false);
      }
      return;
    }

    // Explicit refresh / post-import sync: keep existing items visible while refreshing.
    callbacks.onSyncingChange?.(true);
    try {
      const synced = await adapter.listLibrary({ room: roomPath, sync: true });
      if (!isCurrent()) return;
      callbacks.onItems(synced.items, synced.shelves);
      callbacks.onSyncIssue(synced.sync?.complete === false ? "incomplete" : null);
    } catch {
      if (!isCurrent()) return;
      callbacks.onSyncIssue("failed");
    } finally {
      if (isCurrent()) {
        callbacks.onLoadingChange(false);
        callbacks.onSyncingChange?.(false);
      }
    }
  };

  const loadWorkbench = async (roomPath: string, force = false) => {
    if (!force && workbenchLoadedRoom === roomPath) return;
    const wGen = ++workbenchGeneration;
    try {
      const [nextAnns, nextWords] = await Promise.all([
        adapter.listAnnotations({ room: roomPath }),
        adapter.listVocabulary(roomPath),
      ]);
      if (workbenchGeneration !== wGen) return;
      workbenchLoadedRoom = roomPath;
      callbacks.onWorkbenchData?.(nextAnns, nextWords);
    } catch {
      // Retain previous workbench data on transient failure.
    }
  };

  return {
    loadLibrary,
    loadWorkbench,
    invalidate,
  };
}
