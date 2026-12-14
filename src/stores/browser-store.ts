"use client";

import { create } from "zustand";
import {
  activateTab as activateSidecarTabApi,
  closeTab as closeSidecarTabApi,
  faviconUrlFor,
  fetchBrowserWorkspace,
  getStatus as getSidecarStatusApi,
  getTabHistory as getTabHistoryApi,
  listTabs as listSidecarTabsApi,
  openTab as openSidecarTabApi,
  recordBrowserHistory,
  saveBrowserWorkspace,
  type BrowserFavoriteItem,
  type BrowserFolderTabItem,
  type BrowserRoomOpenTab,
  type BrowserTabFolder,
  type BrowserWorkspace,
  type SidecarStatus,
  type SidecarTab,
  type TabNavigationHistory,
} from "@/lib/browser/sidecar-client";
import type { BookmarkFile, BookmarkNode } from "@/lib/browser/bookmarks-types";
import { ROOT_CABINET_PATH } from "@/lib/cabinets/paths";

export type BookmarkDialogRequest =
  | { kind: "add"; url?: string; title?: string; parentId?: string }
  | { kind: "edit"; node: BookmarkNode; parentId: string }
  | { kind: "manager" };

const EMPTY_WORKSPACE: BrowserWorkspace = {
  version: 1,
  favorites: [],
  folders: [],
  openTabs: [],
  lastActiveUrl: null,
};

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeUrlKey(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    const p = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin.toLowerCase()}${p}${u.search}`;
  } catch {
    return raw.trim();
  }
}

export function normalizeRoomKey(room: string | null | undefined): string {
  const trimmed = room?.trim();
  if (!trimmed || trimmed === ROOT_CABINET_PATH) return ROOT_CABINET_PATH;
  return trimmed.split("/")[0] || ROOT_CABINET_PATH;
}

function isPersistableTabUrl(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  return /^https?:\/\//i.test(trimmed);
}

/**
 * Merge live Chromium tabs for a room into that room's persisted `openTabs`
 * list without wiping saved tabs from a prior session (e.g. when Chromium
 * cold-starts with only `about:blank`). Tabs already represented in favorites
 * or folders are excluded so they never duplicate.
 */
export function mergeLiveTabsIntoOpenTabs(
  existing: BrowserRoomOpenTab[],
  liveRoomTabs: SidecarTab[],
  workspace: Pick<BrowserWorkspace, "favorites" | "folders">,
): BrowserRoomOpenTab[] {
  const pinnedUrls = new Set(workspace.favorites.map((f) => normalizeUrlKey(f.url)));
  const folderTabIds = new Set<string>();
  const folderUrls = new Set<string>();
  for (const folder of workspace.folders) {
    for (const item of folder.items) {
      if (item.tabId) folderTabIds.add(item.tabId);
      folderUrls.add(normalizeUrlKey(item.url));
    }
  }

  const next: BrowserRoomOpenTab[] = [];
  const seenUrlKeys = new Set<string>();

  for (const saved of existing) {
    if (!isPersistableTabUrl(saved.url)) continue;
    const urlKey = normalizeUrlKey(saved.url);
    if (pinnedUrls.has(urlKey) || folderUrls.has(urlKey)) continue;
    if (seenUrlKeys.has(urlKey)) continue;
    seenUrlKeys.add(urlKey);
    next.push({ ...saved });
  }

  for (const live of liveRoomTabs) {
    if (!isPersistableTabUrl(live.url)) continue;
    const urlKey = normalizeUrlKey(live.url);
    if (pinnedUrls.has(urlKey) || folderTabIds.has(live.id) || folderUrls.has(urlKey)) {
      continue;
    }
    // Prefer matching by live tabId so in-tab navigations update the existing
    // vertical slot in place instead of spawning duplicate saved entries.
    const idxById = next.findIndex((entry) => entry.tabId === live.id);
    const idxByUrl = idxById >= 0 ? idxById : next.findIndex((entry) => normalizeUrlKey(entry.url) === urlKey);
    const updated: BrowserRoomOpenTab = {
      tabId: live.id,
      url: live.url,
      title: live.title?.trim() || (idxByUrl >= 0 ? next[idxByUrl].title : "") || live.url,
      faviconUrl: faviconUrlFor(live.url) ?? (idxByUrl >= 0 ? next[idxByUrl].faviconUrl : undefined),
    };
    if (idxByUrl >= 0) {
      next[idxByUrl] = updated;
    } else {
      next.push(updated);
    }
  }

  // Deduplicate if an in-tab navigation landed on a URL already saved in another slot.
  const deduped: BrowserRoomOpenTab[] = [];
  const finalSeen = new Set<string>();
  for (const entry of next) {
    const key = normalizeUrlKey(entry.url);
    if (finalSeen.has(key)) continue;
    finalSeen.add(key);
    deduped.push(entry);
  }
  return deduped;
}

function openTabsEqual(a: BrowserRoomOpenTab[], b: BrowserRoomOpenTab[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].tabId !== b[i].tabId ||
      a[i].url !== b[i].url ||
      a[i].title !== b[i].title ||
      a[i].faviconUrl !== b[i].faviconUrl
    ) {
      return false;
    }
  }
  return true;
}

const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingWorkspaces = new Map<string, BrowserWorkspace>();

function flushPendingWorkspaceSaves() {
  for (const [roomKey, timer] of persistTimers.entries()) {
    clearTimeout(timer);
    persistTimers.delete(roomKey);
  }
  for (const [roomKey, workspace] of pendingWorkspaces.entries()) {
    pendingWorkspaces.delete(roomKey);
    void saveBrowserWorkspace(workspace, roomKey, { keepalive: true }).catch(() => {});
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPendingWorkspaceSaves);
  window.addEventListener("beforeunload", flushPendingWorkspaceSaves);
}

function scheduleWorkspaceSave(roomKey: string, workspace: BrowserWorkspace) {
  pendingWorkspaces.set(roomKey, workspace);
  const existing = persistTimers.get(roomKey);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    persistTimers.delete(roomKey);
    const latest = pendingWorkspaces.get(roomKey) ?? workspace;
    pendingWorkspaces.delete(roomKey);
    void saveBrowserWorkspace(latest, roomKey).catch(() => {});
  }, 200);
  persistTimers.set(roomKey, timer);
}

interface BrowserStoreState {
  activeRoom: string;
  sidecarStatus: SidecarStatus | null;
  sidecarStatusLoaded: boolean;
  tabs: SidecarTab[];
  tabsLoaded: boolean;
  /** Maps live Chromium targetId -> owning Room key. */
  tabRoomMap: Record<string, string>;
  /** Per-tab Chromium navigation history for the active tab. */
  activeTabHistory: TabNavigationHistory | null;
  activeTabHistoryTabId: string | null;
  /** Per-room vertical tab workspaces (favorites, folders, openTabs). */
  workspaceByRoom: Record<string, BrowserWorkspace>;
  workspaceLoadedRooms: Record<string, boolean>;
  /** Per-room bookmarks (synced with /api/browser/bookmarks?room=...). */
  bookmarksByRoom: Record<string, BookmarkFile>;
  bookmarksLoadingRoom: string | null;
  /** Shared dialog request so sidebar and toolbar share the same bookmark modals. */
  bookmarkDialogRequest: BookmarkDialogRequest | null;

  setActiveRoom: (room: string) => void;
  setSidecarStatus: (status: SidecarStatus | null, loaded?: boolean) => void;
  setTabs: (tabs: SidecarTab[]) => void;
  setActiveTabHistory: (tabId: string | null, history: TabNavigationHistory | null) => void;
  setBookmarkDialogRequest: (req: BookmarkDialogRequest | null) => void;

  refreshStatus: () => Promise<SidecarStatus | null>;
  refreshTabs: () => Promise<SidecarTab[]>;
  refreshActiveTabHistory: (tabId?: string) => Promise<TabNavigationHistory | null>;

  loadWorkspace: (room?: string, force?: boolean) => Promise<BrowserWorkspace>;
  loadBookmarks: (room?: string) => Promise<BookmarkFile | null>;
  setRoomBookmarks: (room: string, bookmarks: BookmarkFile) => void;

  openTabInRoom: (url: string, room?: string) => Promise<SidecarTab | null>;
  activateTabInRoom: (tabId: string, room?: string) => Promise<SidecarTab | null>;
  closeBrowserTab: (tabId: string) => Promise<void>;
  removeSavedOpenTab: (url: string, room?: string) => void;
  assignTabToRoom: (tabId: string, room: string) => void;
  moveTabToRoom: (tabId: string, targetRoom: string) => Promise<void>;
  moveSavedTabToRoom: (entry: BrowserRoomOpenTab, targetRoom: string, fromRoom?: string) => Promise<void>;

  // Favorites tiles (per room)
  pinFavorite: (item: { url: string; title: string; tabId?: string; faviconUrl?: string }, room?: string) => void;
  updateFavoriteTabId: (favoriteId: string, tabId: string, room?: string) => void;
  unpinFavorite: (favoriteId: string, room?: string) => void;
  reorderFavorites: (orderedIds: string[], room?: string) => void;

  // Tab folders (per room)
  createTabFolder: (name: string, room?: string) => BrowserTabFolder;
  renameTabFolder: (folderId: string, name: string, room?: string) => void;
  toggleTabFolderCollapsed: (folderId: string, room?: string) => void;
  deleteTabFolder: (folderId: string, room?: string) => void;
  addTabToFolder: (
    folderId: string,
    tab: { url: string; title: string; tabId?: string; faviconUrl?: string },
    room?: string,
  ) => void;
  removeItemFromFolder: (folderId: string, itemId: string, room?: string) => void;
  reorderRoomTabs: (orderedEntries: BrowserRoomOpenTab[], room?: string) => void;

  // Bookmarks CRUD (per room, synced with toolbar)
  addBookmark: (
    payload: { name: string; url: string; tags?: string[]; parentId?: string },
    room?: string,
  ) => Promise<BookmarkFile | null>;
  createBookmarkFolder: (
    name: string,
    parentId?: string,
    room?: string,
  ) => Promise<BookmarkFile | null>;
  updateBookmark: (
    payload: { id: string; name?: string; url?: string; tags?: string[]; parentId?: string },
    room?: string,
  ) => Promise<BookmarkFile | null>;
  deleteBookmark: (id: string, room?: string) => Promise<BookmarkFile | null>;
  markBookmarkUsed: (id: string, room?: string) => Promise<void>;
}

export const useBrowserStore = create<BrowserStoreState>((set, get) => {
  const updateRoomWorkspace = (
    roomKey: string,
    updater: (ws: BrowserWorkspace) => BrowserWorkspace,
  ) => {
    const key = normalizeRoomKey(roomKey);
    const current = get().workspaceByRoom[key] ?? { ...EMPTY_WORKSPACE };
    const next = updater(current);
    set((state) => ({
      workspaceByRoom: { ...state.workspaceByRoom, [key]: next },
    }));
    scheduleWorkspaceSave(key, next);
    return next;
  };

  return {
    activeRoom: ROOT_CABINET_PATH,
    sidecarStatus: null,
    sidecarStatusLoaded: false,
    tabs: [],
    tabsLoaded: false,
    tabRoomMap: {},
    activeTabHistory: null,
    activeTabHistoryTabId: null,
    workspaceByRoom: {},
    workspaceLoadedRooms: {},
    bookmarksByRoom: {},
    bookmarksLoadingRoom: null,
    bookmarkDialogRequest: null,

    setActiveRoom: (room) => {
      const nextRoom = normalizeRoomKey(room);
      const prevRoom = get().activeRoom;
      if (nextRoom !== prevRoom) {
        set({ activeRoom: nextRoom });
      }
      if (!get().workspaceLoadedRooms[nextRoom]) {
        void get().loadWorkspace(nextRoom);
      }
      if (!get().bookmarksByRoom[nextRoom]) {
        void get().loadBookmarks(nextRoom);
      }
    },

    setSidecarStatus: (status, loaded = true) => {
      set({ sidecarStatus: status, sidecarStatusLoaded: loaded });
    },

    setTabs: (tabs) => {
      const state = get();
      const activeRoom = state.activeRoom;
      const nextRoomMap: Record<string, string> = {};
      const liveIds = new Set(tabs.map((t) => t.id));

      // Keep existing room assignments for still-live tabs
      for (const [tid, r] of Object.entries(state.tabRoomMap)) {
        if (liveIds.has(tid)) nextRoomMap[tid] = r;
      }

      // Reconcile unassigned tabs against loaded workspaces by tabId or normalized URL
      for (const tab of tabs) {
        if (nextRoomMap[tab.id]) continue;
        const urlKey = normalizeUrlKey(tab.url);
        let matchedRoom: string | null = null;
        for (const [rKey, ws] of Object.entries(state.workspaceByRoom)) {
          const hit =
            ws.favorites.some((f) => f.tabId === tab.id || normalizeUrlKey(f.url) === urlKey) ||
            ws.folders.some((folder) =>
              folder.items.some((i) => i.tabId === tab.id || normalizeUrlKey(i.url) === urlKey),
            ) ||
            ws.openTabs.some((o) => o.tabId === tab.id || normalizeUrlKey(o.url) === urlKey);
          if (hit) {
            matchedRoom = rKey;
            break;
          }
        }
        nextRoomMap[tab.id] = matchedRoom ?? activeRoom;
      }

      // Persist live open tabs and active URL into each loaded room's workspace
      // so vertical tabs survive closing and reopening Cabinet.
      const nextWorkspaces = { ...state.workspaceByRoom };
      let workspaceChanged = false;
      const roomsWithLiveTabs = new Map<string, SidecarTab[]>();
      for (const tab of tabs) {
        const owner = nextRoomMap[tab.id] ?? activeRoom;
        const list = roomsWithLiveTabs.get(owner);
        if (list) list.push(tab);
        else roomsWithLiveTabs.set(owner, [tab]);
      }

      const active = tabs.find((t) => t.active);
      const activeOwner = active ? nextRoomMap[active.id] ?? activeRoom : null;

      for (const [rKey, liveRoomTabs] of roomsWithLiveTabs.entries()) {
        if (!state.workspaceLoadedRooms[rKey]) continue;
        const ws = nextWorkspaces[rKey] ?? { ...EMPTY_WORKSPACE };
        const mergedOpenTabs = mergeLiveTabsIntoOpenTabs(ws.openTabs, liveRoomTabs, ws);
        const nextLastActive =
          active && activeOwner === rKey && isPersistableTabUrl(active.url)
            ? active.url
            : ws.lastActiveUrl;
        if (
          nextLastActive !== ws.lastActiveUrl ||
          !openTabsEqual(ws.openTabs, mergedOpenTabs)
        ) {
          const updatedWs: BrowserWorkspace = {
            ...ws,
            openTabs: mergedOpenTabs,
            lastActiveUrl: nextLastActive,
          };
          nextWorkspaces[rKey] = updatedWs;
          workspaceChanged = true;
          scheduleWorkspaceSave(rKey, updatedWs);
        }
      }

      set({
        tabs,
        tabsLoaded: true,
        tabRoomMap: nextRoomMap,
        ...(workspaceChanged ? { workspaceByRoom: nextWorkspaces } : {}),
      });
    },

    setActiveTabHistory: (tabId, history) => {
      set({ activeTabHistoryTabId: tabId, activeTabHistory: history });
    },

    setBookmarkDialogRequest: (req) => set({ bookmarkDialogRequest: req }),

    refreshStatus: async () => {
      try {
        const status = await getSidecarStatusApi();
        set({ sidecarStatus: status, sidecarStatusLoaded: true });
        return status;
      } catch {
        set({ sidecarStatusLoaded: true });
        return null;
      }
    },

    refreshTabs: async () => {
      try {
        const tabs = await listSidecarTabsApi();
        get().setTabs(tabs);
        return tabs;
      } catch {
        return get().tabs;
      }
    },

    refreshActiveTabHistory: async (tabId) => {
      const targetId = tabId ?? get().tabs.find((t) => t.active)?.id;
      if (!targetId) {
        set({ activeTabHistoryTabId: null, activeTabHistory: null });
        return null;
      }
      try {
        const history = await getTabHistoryApi(targetId);
        set({ activeTabHistoryTabId: targetId, activeTabHistory: history });
        return history;
      } catch {
        return null;
      }
    },

    loadWorkspace: async (room, force = false) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      if (!force && get().workspaceLoadedRooms[key]) {
        return get().workspaceByRoom[key] ?? { ...EMPTY_WORKSPACE };
      }
      const fetched = await fetchBrowserWorkspace(key);
      const state = get();
      const liveForRoom = state.tabs.filter(
        (t) => (state.tabRoomMap[t.id] ?? state.activeRoom) === key,
      );
      const mergedOpenTabs = mergeLiveTabsIntoOpenTabs(fetched.openTabs, liveForRoom, fetched);
      const ws: BrowserWorkspace = {
        ...fetched,
        openTabs: mergedOpenTabs,
      };
      set((s) => ({
        workspaceByRoom: { ...s.workspaceByRoom, [key]: ws },
        workspaceLoadedRooms: { ...s.workspaceLoadedRooms, [key]: true },
      }));
      if (!openTabsEqual(fetched.openTabs, mergedOpenTabs)) {
        scheduleWorkspaceSave(key, ws);
      }
      return ws;
    },

    loadBookmarks: async (room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      set({ bookmarksLoadingRoom: key });
      try {
        const res = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(key)}`, {
          method: "GET",
          cache: "no-store",
        });
        if (!res.ok) return null;
        const data = (await res.json()) as BookmarkFile;
        set((state) => ({
          bookmarksByRoom: { ...state.bookmarksByRoom, [key]: data },
        }));
        return data;
      } catch {
        return null;
      } finally {
        if (get().bookmarksLoadingRoom === key) {
          set({ bookmarksLoadingRoom: null });
        }
      }
    },

    setRoomBookmarks: (room, bookmarks) => {
      const key = normalizeRoomKey(room);
      set((state) => ({
        bookmarksByRoom: { ...state.bookmarksByRoom, [key]: bookmarks },
      }));
    },

    openTabInRoom: async (url, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const tab = await openSidecarTabApi(url, key);
        const effectiveTab: SidecarTab = {
          ...tab,
          url: tab.url && tab.url !== "about:blank" ? tab.url : url,
          active: true,
        };
        set((state) => {
          const nextTabs = state.tabs
            .map((t) => ({ ...t, active: t.id === effectiveTab.id }))
            .filter((t) => t.id !== effectiveTab.id);
          nextTabs.push(effectiveTab);
          return {
            tabs: nextTabs,
            tabsLoaded: true,
            tabRoomMap: { ...state.tabRoomMap, [effectiveTab.id]: key },
          };
        });
        if (isPersistableTabUrl(effectiveTab.url) && get().workspaceLoadedRooms[key]) {
          const stateAfter = get();
          const liveForRoom = stateAfter.tabs.filter(
            (t) => (stateAfter.tabRoomMap[t.id] ?? stateAfter.activeRoom) === key,
          );
          updateRoomWorkspace(key, (ws) => ({
            ...ws,
            openTabs: mergeLiveTabsIntoOpenTabs(ws.openTabs, liveForRoom, ws),
            lastActiveUrl: effectiveTab.url,
          }));
        }
        void recordBrowserHistory({ url: effectiveTab.url, title: effectiveTab.title, room: key });
        void get().refreshActiveTabHistory(effectiveTab.id);
        return effectiveTab;
      } catch {
        return null;
      }
    },

    activateTabInRoom: async (tabId, room) => {
      const key = normalizeRoomKey(room ?? get().tabRoomMap[tabId] ?? get().activeRoom);
      try {
        const res = await activateSidecarTabApi(tabId);
        const tab = res.tab;
        set((state) => ({
          tabs: state.tabs.map((t) =>
            t.id === tabId ? { ...t, ...tab, active: true } : { ...t, active: false },
          ),
          tabRoomMap: { ...state.tabRoomMap, [tabId]: key },
        }));
        void get().refreshActiveTabHistory(tabId);
        return tab;
      } catch {
        return null;
      }
    },

    closeBrowserTab: async (tabId) => {
      const before = get();
      const closing = before.tabs.find((t) => t.id === tabId);
      const ownerRoom = normalizeRoomKey(before.tabRoomMap[tabId] ?? before.activeRoom);
      try {
        await closeSidecarTabApi(tabId);
      } catch {
        // ignore if already closed
      }
      set((state) => {
        const nextMap = { ...state.tabRoomMap };
        delete nextMap[tabId];
        return {
          tabs: state.tabs.filter((t) => t.id !== tabId),
          tabRoomMap: nextMap,
          ...(state.activeTabHistoryTabId === tabId
            ? { activeTabHistoryTabId: null, activeTabHistory: null }
            : {}),
        };
      });
      if (get().workspaceLoadedRooms[ownerRoom]) {
        const closingUrlKey = closing ? normalizeUrlKey(closing.url) : null;
        updateRoomWorkspace(ownerRoom, (ws) => ({
          ...ws,
          openTabs: ws.openTabs.filter(
            (o) =>
              o.tabId !== tabId &&
              (!closingUrlKey || normalizeUrlKey(o.url) !== closingUrlKey),
          ),
        }));
      }
      void get().refreshTabs();
    },

    removeSavedOpenTab: (url, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const urlKey = normalizeUrlKey(url);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        openTabs: ws.openTabs.filter((o) => normalizeUrlKey(o.url) !== urlKey),
      }));
    },

    assignTabToRoom: (tabId, room) => {
      const key = normalizeRoomKey(room);
      set((state) => ({
        tabRoomMap: { ...state.tabRoomMap, [tabId]: key },
      }));
    },

    moveTabToRoom: async (tabId, targetRoom) => {
      const destKey = normalizeRoomKey(targetRoom);
      const srcKey = normalizeRoomKey(get().tabRoomMap[tabId] ?? get().activeRoom);
      const tab = get().tabs.find((t) => t.id === tabId);
      if (!tab || srcKey === destKey) return;

      // Remove from source room's folders/openTabs
      updateRoomWorkspace(srcKey, (ws) => ({
        ...ws,
        folders: ws.folders.map((f) => ({
          ...f,
          items: f.items.filter((i) => i.tabId !== tabId),
        })),
        openTabs: ws.openTabs.filter((o) => o.tabId !== tabId),
      }));

      set((state) => ({
        tabRoomMap: { ...state.tabRoomMap, [tabId]: destKey },
      }));

      await get().loadWorkspace(destKey);
      updateRoomWorkspace(destKey, (ws) => ({
        ...ws,
        openTabs: [
          ...ws.openTabs.filter(
            (o) => o.tabId !== tabId && normalizeUrlKey(o.url) !== normalizeUrlKey(tab.url),
          ),
          {
            tabId: tab.id,
            url: tab.url,
            title: tab.title,
            faviconUrl: faviconUrlFor(tab.url) ?? undefined,
          },
        ],
      }));
    },

    moveSavedTabToRoom: async (entry, targetRoom, fromRoom) => {
      const destKey = normalizeRoomKey(targetRoom);
      const srcKey = normalizeRoomKey(fromRoom ?? get().activeRoom);
      if (srcKey === destKey) return;
      const urlKey = normalizeUrlKey(entry.url);
      updateRoomWorkspace(srcKey, (ws) => ({
        ...ws,
        openTabs: ws.openTabs.filter((o) => normalizeUrlKey(o.url) !== urlKey),
      }));
      await get().loadWorkspace(destKey);
      updateRoomWorkspace(destKey, (ws) => ({
        ...ws,
        openTabs: [
          ...ws.openTabs.filter((o) => normalizeUrlKey(o.url) !== urlKey),
          {
            url: entry.url,
            title: entry.title,
            faviconUrl: entry.faviconUrl ?? faviconUrlFor(entry.url) ?? undefined,
          },
        ],
      }));
    },

    pinFavorite: (item, room) => {
      if (!item.url || item.url === "about:blank") return;
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const urlKey = normalizeUrlKey(item.url);
      updateRoomWorkspace(key, (ws) => {
        const remainingOpenTabs = ws.openTabs.filter(
          (o) =>
            normalizeUrlKey(o.url) !== urlKey &&
            (!item.tabId || o.tabId !== item.tabId),
        );
        const existingIdx = ws.favorites.findIndex((f) => normalizeUrlKey(f.url) === urlKey);
        if (existingIdx >= 0) {
          const updated = [...ws.favorites];
          updated[existingIdx] = {
            ...updated[existingIdx],
            tabId: item.tabId ?? updated[existingIdx].tabId,
            title: item.title || updated[existingIdx].title,
          };
          return { ...ws, favorites: updated, openTabs: remainingOpenTabs };
        }
        const nextFav: BrowserFavoriteItem = {
          id: makeId("fav"),
          url: item.url,
          title: item.title || item.url,
          faviconUrl: item.faviconUrl ?? faviconUrlFor(item.url) ?? undefined,
          tabId: item.tabId,
        };
        return {
          ...ws,
          favorites: [...ws.favorites, nextFav],
          openTabs: remainingOpenTabs,
        };
      });
    },

    updateFavoriteTabId: (favoriteId, tabId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        favorites: ws.favorites.map((f) => (f.id === favoriteId ? { ...f, tabId } : f)),
      }));
    },

    unpinFavorite: (favoriteId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        favorites: ws.favorites.filter((f) => f.id !== favoriteId),
      }));
    },

    reorderFavorites: (orderedIds, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      updateRoomWorkspace(key, (ws) => {
        const byId = new Map(ws.favorites.map((f) => [f.id, f]));
        const next: BrowserFavoriteItem[] = [];
        for (const id of orderedIds) {
          const found = byId.get(id);
          if (found) {
            next.push(found);
            byId.delete(id);
          }
        }
        for (const leftover of byId.values()) next.push(leftover);
        return { ...ws, favorites: next };
      });
    },

    createTabFolder: (name, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const folder: BrowserTabFolder = {
        id: makeId("fld"),
        name: name.trim() || "New Folder",
        collapsed: false,
        items: [],
      };
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        folders: [...ws.folders, folder],
      }));
      return folder;
    },

    renameTabFolder: (folderId, name, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const trimmed = name.trim();
      if (!trimmed) return;
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        folders: ws.folders.map((f) => (f.id === folderId ? { ...f, name: trimmed } : f)),
      }));
    },

    toggleTabFolderCollapsed: (folderId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        folders: ws.folders.map((f) =>
          f.id === folderId ? { ...f, collapsed: !f.collapsed } : f,
        ),
      }));
    },

    deleteTabFolder: (folderId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        folders: ws.folders.filter((f) => f.id !== folderId),
      }));
    },

    addTabToFolder: (folderId, tab, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const urlKey = normalizeUrlKey(tab.url);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        openTabs: ws.openTabs.filter(
          (o) =>
            normalizeUrlKey(o.url) !== urlKey &&
            (!tab.tabId || o.tabId !== tab.tabId),
        ),
        folders: ws.folders.map((f) => {
          // Remove from any other folder first if moving by tabId
          const filtered = tab.tabId
            ? f.items.filter((i) => i.tabId !== tab.tabId)
            : f.items;
          if (f.id !== folderId) {
            return { ...f, items: filtered };
          }
          if (filtered.some((i) => (tab.tabId && i.tabId === tab.tabId) || normalizeUrlKey(i.url) === urlKey)) {
            return { ...f, collapsed: false, items: filtered };
          }
          const nextItem: BrowserFolderTabItem = {
            id: makeId("ftab"),
            url: tab.url,
            title: tab.title || tab.url,
            faviconUrl: tab.faviconUrl ?? faviconUrlFor(tab.url) ?? undefined,
            tabId: tab.tabId,
          };
          return {
            ...f,
            collapsed: false,
            items: [...filtered, nextItem],
          };
        }),
      }));
    },

    removeItemFromFolder: (folderId, itemId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        folders: ws.folders.map((f) =>
          f.id === folderId ? { ...f, items: f.items.filter((i) => i.id !== itemId) } : f,
        ),
      }));
    },

    reorderRoomTabs: (orderedEntries, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        openTabs: orderedEntries
          .filter((entry) => isPersistableTabUrl(entry.url))
          .map((entry) => ({
            tabId: entry.tabId,
            url: entry.url,
            title: entry.title,
            faviconUrl: entry.faviconUrl ?? faviconUrlFor(entry.url) ?? undefined,
          })),
      }));
    },

    addBookmark: async (payload, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const res = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(key)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "addBookmark", ...payload, room: key }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { bookmarks?: BookmarkFile };
        if (data.bookmarks) {
          get().setRoomBookmarks(key, data.bookmarks);
          return data.bookmarks;
        }
        return null;
      } catch {
        return null;
      }
    },

    createBookmarkFolder: async (name, parentId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const res = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(key)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "createFolder", name, parentId, room: key }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { bookmarks?: BookmarkFile };
        if (data.bookmarks) {
          get().setRoomBookmarks(key, data.bookmarks);
          return data.bookmarks;
        }
        return null;
      } catch {
        return null;
      }
    },

    updateBookmark: async (payload, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const res = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(key)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...payload, room: key }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { bookmarks?: BookmarkFile };
        if (data.bookmarks) {
          get().setRoomBookmarks(key, data.bookmarks);
          return data.bookmarks;
        }
        return null;
      } catch {
        return null;
      }
    },

    deleteBookmark: async (id, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const res = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(key)}`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, room: key }),
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { bookmarks?: BookmarkFile };
        if (data.bookmarks) {
          get().setRoomBookmarks(key, data.bookmarks);
          return data.bookmarks;
        }
        return null;
      } catch {
        return null;
      }
    },

    markBookmarkUsed: async (id, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const res = await fetch(`/api/browser/bookmarks?room=${encodeURIComponent(key)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "markUsed", id, room: key }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as { bookmarks?: BookmarkFile };
        if (data.bookmarks) get().setRoomBookmarks(key, data.bookmarks);
      } catch {
        // non-fatal
      }
    },
  };
});
