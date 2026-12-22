"use client";

import { create } from "zustand";
import {
  activateTab as activateSidecarTabApi,
  clearResearchSessionSnapshots as clearResearchSessionSnapshotsApi,
  closeTab as closeSidecarTabApi,
  decideAutomationApproval as decideAutomationApprovalApi,
  deleteResearchSessionSnapshot as deleteResearchSessionSnapshotApi,
  faviconUrlFor,
  fetchAutomationRuns as fetchAutomationRunsApi,
  fetchBrowserWorkspace,
  getResearchSessionSettings as getResearchSessionSettingsApi,
  getStatus as getSidecarStatusApi,
  getTabHistory as getTabHistoryApi,
  listResearchSessionSnapshots as listResearchSessionSnapshotsApi,
  listTabs as listSidecarTabsApi,
  notifyHumanInputOnTarget as notifyHumanInputOnTargetApi,
  openTab as openSidecarTabApi,
  previewResearchSessionSnapshot as previewResearchSessionSnapshotApi,
  recordBrowserHistory,
  resumeAutomationRun as resumeAutomationRunApi,
  saveBrowserWorkspaceWithResult,
  saveResearchSessionSnapshot as saveResearchSessionSnapshotApi,
  stopAutomationRun as stopAutomationRunApi,
  takeoverAutomationRun as takeoverAutomationRunApi,
  updateResearchSessionSettings as updateResearchSessionSettingsApi,
  type BrowserFavoriteItem,
  type BrowserFolderTabItem,
  type BrowserRoomOpenTab,
  type BrowserTabFolder,
  type BrowserWorkspace,
  type SidecarStatus,
  type SidecarTab,
  type TabNavigationHistory,
} from "@/lib/browser/sidecar-client";
import type {
  AgentApprovalRequest,
  AgentRunSummary,
  AgentTakeoverResponse,
} from "@/lib/browser/automation-types";
import type {
  CreateSessionSnapshotInput,
  ResearchSessionSettings,
  ResearchSessionSnapshot,
  SessionSnapshotPreview,
} from "@/lib/browser/session-snapshots";
import type { BookmarkFile, BookmarkNode } from "@/lib/browser/bookmarks-types";
import { useAppStore } from "@/stores/app-store";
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

export const EMPTY_AGENT_RUNS: AgentRunSummary[] = [];
export const EMPTY_AGENT_APPROVALS: AgentApprovalRequest[] = [];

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

function isNonDurableLiveTab(tab: SidecarTab): boolean {
  return tab.private === true || tab.incognito === true || tab.agentOwned === true;
}

/**
 * Assign deterministic stable item IDs to pre-P1 `openTabs` entries that lack
 * an `id`, preserving all unknown fields, order, and legitimate duplicate URLs.
 */
export function assignStableOpenTabIds(openTabs: BrowserRoomOpenTab[]): BrowserRoomOpenTab[] {
  const usedIds = new Set<string>();
  return openTabs.map((entry, idx) => {
    let id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : "";
    if (!id || usedIds.has(id)) {
      let candidate = `tab-legacy-${idx}`;
      let bump = 0;
      while (usedIds.has(candidate)) {
        bump += 1;
        candidate = `tab-legacy-${idx}-${bump}`;
      }
      id = candidate;
    }
    usedIds.add(id);
    return { ...entry, id };
  });
}

/**
 * Merge live Chromium tabs for a room into that room's persisted `openTabs`
 * list without wiping saved tabs from a prior session (e.g. when Chromium
 * cold-starts with only `about:blank`).
 *
 * Identity & duplicate policy (A2a):
 * - Matches live tabs by in-memory `tabId` first, then binds an unused live tab
 *   to the first unbound saved slot with the same normalized URL.
 * - Preserves legitimate duplicate URLs (never deduplicates distinct items).
 * - Preserves additive unknown fields on saved entries.
 * - Excludes private, incognito, and agent-owned live tabs from durable state.
 */
export function mergeLiveTabsIntoOpenTabs(
  existing: BrowserRoomOpenTab[],
  liveRoomTabs: SidecarTab[],
  workspace: Pick<BrowserWorkspace, "favorites" | "folders">,
): BrowserRoomOpenTab[] {
  const pinnedUrls = new Set(workspace.favorites.map((f) => normalizeUrlKey(f.url)));
  const pinnedTabIds = new Set(
    workspace.favorites.map((f) => f.tabId).filter((id): id is string => Boolean(id)),
  );
  const folderTabIds = new Set<string>();
  const folderUrls = new Set<string>();
  for (const folder of workspace.folders) {
    for (const item of folder.items) {
      if (item.tabId) folderTabIds.add(item.tabId);
      folderUrls.add(normalizeUrlKey(item.url));
    }
  }

  const next: BrowserRoomOpenTab[] = [];
  for (const saved of existing) {
    if (saved.private === true || saved.incognito === true || saved.agentOwned === true) continue;
    if (!isPersistableTabUrl(saved.url)) continue;
    const urlKey = normalizeUrlKey(saved.url);
    if (
      pinnedUrls.has(urlKey) ||
      (saved.tabId && pinnedTabIds.has(saved.tabId)) ||
      (saved.tabId && folderTabIds.has(saved.tabId)) ||
      folderUrls.has(urlKey)
    ) {
      continue;
    }
    next.push({ ...saved });
  }

  const matchedSlots = new Set<number>();
  const liveIds = new Set(liveRoomTabs.map((t) => t.id));

  for (const live of liveRoomTabs) {
    if (isNonDurableLiveTab(live)) continue;
    if (!isPersistableTabUrl(live.url)) continue;
    const urlKey = normalizeUrlKey(live.url);
    if (
      pinnedTabIds.has(live.id) ||
      pinnedUrls.has(urlKey) ||
      folderTabIds.has(live.id) ||
      folderUrls.has(urlKey)
    ) {
      continue;
    }
    // 1. Prefer exact in-memory tabId match so in-tab navigations update that slot in place.
    const idxById = next.findIndex((entry, idx) => !matchedSlots.has(idx) && entry.tabId === live.id);
    // 2. Otherwise bind to the first unmatched saved slot whose tabId is absent or no longer live
    //    (e.g. after a Chromium restart) with the same normalized URL — keeping live duplicates distinct.
    const idxByUrl =
      idxById >= 0
        ? idxById
        : next.findIndex(
            (entry, idx) =>
              !matchedSlots.has(idx) &&
              (!entry.tabId || !liveIds.has(entry.tabId)) &&
              normalizeUrlKey(entry.url) === urlKey,
          );
    const existingEntry = idxByUrl >= 0 ? next[idxByUrl] : undefined;
    const sameExistingUrl = existingEntry ? normalizeUrlKey(existingEntry.url) === urlKey : false;
    const updated: BrowserRoomOpenTab = {
      ...(existingEntry ?? {}),
      id: existingEntry?.id ?? makeId("tab"),
      tabId: live.id,
      url: live.url,
      title: live.title?.trim() || (sameExistingUrl ? existingEntry?.title : "") || live.url,
      faviconUrl: faviconUrlFor(live.url) ?? (sameExistingUrl ? existingEntry?.faviconUrl : undefined),
    };
    if (idxByUrl >= 0) {
      next[idxByUrl] = updated;
      matchedSlots.add(idxByUrl);
    } else {
      matchedSlots.add(next.length);
      next.push(updated);
    }
  }

  return next;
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
const loadSeqByRoom = new Map<string, number>();

async function commitWorkspaceSave(
  roomKey: string,
  workspace: BrowserWorkspace,
  opts?: { keepalive?: boolean; recover?: boolean },
) {
  const state = useBrowserStore.getState();
  if (state.workspaceCorruptedByRoom[roomKey] && !opts?.recover) {
    return;
  }
  const expectedGeneration = opts?.recover
    ? undefined
    : state.workspaceGenerationByRoom[roomKey];
  try {
    const res = await saveBrowserWorkspaceWithResult(workspace, roomKey, {
      keepalive: opts?.keepalive,
      expectedGeneration,
      recover: opts?.recover,
    });
    if (res.corrupted) {
      useBrowserStore.setState((s) => ({
        workspaceCorruptedByRoom: {
          ...s.workspaceCorruptedByRoom,
          [roomKey]:
            res.error ?? "Workspace file is corrupted; explicit recovery required before saving",
        },
      }));
      return;
    }
    if (res.conflict) {
      if (typeof res.currentGeneration === "number") {
        useBrowserStore.setState((s) => ({
          workspaceGenerationByRoom: {
            ...s.workspaceGenerationByRoom,
            [roomKey]: res.currentGeneration!,
          },
        }));
      }
      return;
    }
    if (res.ok) {
      const nextGen =
        typeof res.generation === "number"
          ? res.generation
          : (useBrowserStore.getState().workspaceGenerationByRoom[roomKey] ?? 0) + 1;
      useBrowserStore.setState((s) => ({
        workspaceGenerationByRoom: { ...s.workspaceGenerationByRoom, [roomKey]: nextGen },
        workspaceCorruptedByRoom: opts?.recover
          ? { ...s.workspaceCorruptedByRoom, [roomKey]: null }
          : s.workspaceCorruptedByRoom,
      }));
    }
  } catch {
    // Keep in-memory state intact on transient network failure.
  }
}

function flushPendingWorkspaceSaves() {
  for (const [roomKey, timer] of persistTimers.entries()) {
    clearTimeout(timer);
    persistTimers.delete(roomKey);
  }
  for (const [roomKey, workspace] of pendingWorkspaces.entries()) {
    pendingWorkspaces.delete(roomKey);
    void commitWorkspaceSave(roomKey, workspace, { keepalive: true });
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPendingWorkspaceSaves);
  window.addEventListener("beforeunload", flushPendingWorkspaceSaves);
}

function scheduleWorkspaceSave(roomKey: string, workspace: BrowserWorkspace) {
  if (useBrowserStore.getState().workspaceCorruptedByRoom[roomKey]) {
    return;
  }
  pendingWorkspaces.set(roomKey, workspace);
  const existing = persistTimers.get(roomKey);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    persistTimers.delete(roomKey);
    const latest = pendingWorkspaces.get(roomKey) ?? workspace;
    pendingWorkspaces.delete(roomKey);
    void commitWorkspaceSave(roomKey, latest);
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
  workspaceGenerationByRoom: Record<string, number>;
  workspaceCorruptedByRoom: Record<string, string | null>;
  restoredRooms: Record<string, boolean>;
  windowId: string;
  closedWindowIds: Record<string, boolean>;
  /** Per-room bookmarks (synced with /api/browser/bookmarks?room=...). */
  bookmarksByRoom: Record<string, BookmarkFile>;
  bookmarksLoadingRoom: string | null;
  /** Shared dialog request so sidebar and toolbar share the same bookmark modals. */
  bookmarkDialogRequest: BookmarkDialogRequest | null;
  /** Optional A2b research session snapshots (disabled by default). */
  sessionSettings: ResearchSessionSettings | null;
  sessionSnapshotsByRoom: Record<string, ResearchSessionSnapshot[]>;
  sessionsCorruptedByRoom: Record<string, string | null>;
  /** A1 live agent browser automation visibility & control state. */
  automationRuns: AgentRunSummary[];
  automationApprovals: AgentApprovalRequest[];
  lastControlNotice: string | null;

  setActiveRoom: (room: string) => void;
  setSidecarStatus: (status: SidecarStatus | null, loaded?: boolean) => void;
  setTabs: (tabs: SidecarTab[], sourceWindowId?: string) => void;
  markWindowClosed: (windowId: string) => void;
  isWindowClosed: (windowId: string) => boolean;
  setActiveTabHistory: (tabId: string | null, history: TabNavigationHistory | null) => void;
  setBookmarkDialogRequest: (req: BookmarkDialogRequest | null) => void;

  refreshStatus: () => Promise<SidecarStatus | null>;
  refreshTabs: () => Promise<SidecarTab[]>;
  refreshActiveTabHistory: (tabId?: string) => Promise<TabNavigationHistory | null>;

  loadWorkspace: (room?: string, force?: boolean) => Promise<BrowserWorkspace>;
  recoverRoomWorkspace: (room?: string) => Promise<boolean>;
  restoreRoomWorkspaceOnce: (
    room: string,
    openTabFn: (url: string, room: string) => Promise<SidecarTab | null>,
  ) => Promise<number>;
  loadBookmarks: (room?: string) => Promise<BookmarkFile | null>;
  setRoomBookmarks: (room: string, bookmarks: BookmarkFile) => void;

  openTabInRoom: (url: string, room?: string) => Promise<SidecarTab | null>;
  activateTabInRoom: (tabId: string, room?: string) => Promise<SidecarTab | null>;
  closeBrowserTab: (tabId: string, opts?: { room?: string; url?: string }) => Promise<void>;
  removeSavedOpenTab: (url: string, room?: string) => void;
  assignTabToRoom: (tabId: string, room: string) => void;
  moveTabToRoom: (tabId: string, targetRoom: string) => Promise<void>;
  moveSavedTabToRoom: (entry: BrowserRoomOpenTab, targetRoom: string, fromRoom?: string) => Promise<void>;

  // Favorites tiles (per room)
  pinFavorite: (item: { url: string; title: string; tabId?: string; faviconUrl?: string }, room?: string) => void;
  updateFavoriteTabId: (favoriteId: string, tabId: string, room?: string) => void;
  updateFavoriteUrl: (
    favoriteId: string,
    update: { url: string; title?: string; tabId?: string; faviconUrl?: string },
    room?: string,
  ) => void;
  updateFavoriteForLiveTab: (
    tabId: string,
    currentUrl: string | undefined,
    nextUrl: string,
    room?: string,
  ) => boolean;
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

  // Optional A2b research session snapshots
  loadSessionSettings: () => Promise<ResearchSessionSettings | null>;
  updateSessionSettings: (
    patch: Partial<ResearchSessionSettings>,
  ) => Promise<ResearchSessionSettings | null>;
  loadRoomSessionSnapshots: (room?: string) => Promise<ResearchSessionSnapshot[]>;
  saveRoomSessionSnapshot: (
    input: CreateSessionSnapshotInput,
    room?: string,
    opts?: { recover?: boolean },
  ) => Promise<{
    ok: boolean;
    snapshot?: ResearchSessionSnapshot;
    excludedCount?: number;
    corrupted?: boolean;
    error?: string;
  }>;
  previewRoomSessionSnapshot: (
    snapshotId: string,
    room?: string,
    openUrls?: string[],
  ) => Promise<SessionSnapshotPreview | null>;
  deleteRoomSessionSnapshot: (snapshotId: string, room?: string) => Promise<boolean>;
  recoverRoomSessionSnapshots: (room?: string) => Promise<boolean>;
  restoreResearchSessionSnapshot: (
    room: string,
    snapshotId: string,
    opts?: {
      selectedItemIds?: string[];
      skipAlreadyOpen?: boolean;
      openTabFn?: (url: string, room: string) => Promise<SidecarTab | null>;
      activateTabFn?: (tabId: string, room: string) => Promise<SidecarTab | null>;
    },
  ) => Promise<{ restoredCount: number; skippedUnsafeCount: number }>;

  // A1 agent browser control
  clearControlNotice: () => void;
  refreshAutomationRuns: () => Promise<void>;
  takeoverAutomationRun: (runId: string, reason?: string) => Promise<AgentTakeoverResponse | null>;
  stopAutomationRun: (runId: string, reason?: string) => Promise<AgentTakeoverResponse | null>;
  resumeAutomationRun: (
    runId: string,
    payload?: {
      expectedTargetId?: string;
      expectedOrigin?: string;
      allowedOrigins?: string[];
    },
  ) => Promise<boolean>;
  decideAutomationApproval: (requestId: string, approve: boolean, reason?: string) => Promise<boolean>;
  notifyHumanInput: (targetId: string, kind?: string) => Promise<void>;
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
    workspaceGenerationByRoom: {},
    workspaceCorruptedByRoom: {},
    restoredRooms: {},
    windowId: makeId("win"),
    closedWindowIds: {},
    bookmarksByRoom: {},
    bookmarksLoadingRoom: null,
    bookmarkDialogRequest: null,
    sessionSettings: null,
    sessionSnapshotsByRoom: {},
    sessionsCorruptedByRoom: {},
    automationRuns: EMPTY_AGENT_RUNS,
    automationApprovals: EMPTY_AGENT_APPROVALS,
    lastControlNotice: null,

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

    markWindowClosed: (windowId) => {
      if (!windowId) return;
      set((s) => ({
        closedWindowIds: { ...s.closedWindowIds, [windowId]: true },
      }));
    },

    isWindowClosed: (windowId) => Boolean(get().closedWindowIds[windowId]),

    setTabs: (tabs, sourceWindowId) => {
      if (sourceWindowId && get().closedWindowIds[sourceWindowId]) {
        return;
      }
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
        let favoritesChanged = false;
        const nextFavorites = ws.favorites.map((fav) => {
          const favKey = normalizeUrlKey(fav.url);
          const live =
            (fav.tabId ? liveRoomTabs.find((t) => t.id === fav.tabId) : undefined) ??
            liveRoomTabs.find((t) => normalizeUrlKey(t.url) === favKey);
          if (!live) return fav;
          const nextTabId = fav.tabId ?? live.id;
          const nextTitle =
            normalizeUrlKey(live.url) === favKey && live.title?.trim()
              ? live.title.trim()
              : fav.title;
          if (nextTabId !== fav.tabId || nextTitle !== fav.title) {
            favoritesChanged = true;
            return { ...fav, tabId: nextTabId, title: nextTitle };
          }
          return fav;
        });
        const wsWithFavs = favoritesChanged ? { ...ws, favorites: nextFavorites } : ws;
        const mergedOpenTabs = mergeLiveTabsIntoOpenTabs(wsWithFavs.openTabs, liveRoomTabs, wsWithFavs);
        const nextLastActive =
          active && activeOwner === rKey && isPersistableTabUrl(active.url)
            ? active.url
            : ws.lastActiveUrl;
        if (
          favoritesChanged ||
          nextLastActive !== ws.lastActiveUrl ||
          !openTabsEqual(ws.openTabs, mergedOpenTabs)
        ) {
          const updatedWs: BrowserWorkspace = {
            ...wsWithFavs,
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
      const seq = (loadSeqByRoom.get(key) ?? 0) + 1;
      loadSeqByRoom.set(key, seq);
      const fetched = await fetchBrowserWorkspace(key);
      // Reject stale out-of-order response from an earlier room switch/reload.
      if (loadSeqByRoom.get(key) !== seq) {
        return get().workspaceByRoom[key] ?? { ...EMPTY_WORKSPACE };
      }
      const isCorrupted = fetched.corrupted === true;
      const fetchedGen =
        typeof fetched.generation === "number" && Number.isInteger(fetched.generation)
          ? fetched.generation
          : 0;
      const stableFetchedOpenTabs = assignStableOpenTabIds(fetched.openTabs ?? []);
      const normalizedFetched: BrowserWorkspace = {
        ...fetched,
        openTabs: stableFetchedOpenTabs,
      };
      if (isCorrupted) {
        set((s) => ({
          workspaceByRoom: { ...s.workspaceByRoom, [key]: normalizedFetched },
          workspaceLoadedRooms: { ...s.workspaceLoadedRooms, [key]: true },
          workspaceCorruptedByRoom: {
            ...s.workspaceCorruptedByRoom,
            [key]:
              fetched.error ?? "Workspace file is corrupted; explicit recovery required before saving",
          },
          workspaceGenerationByRoom: { ...s.workspaceGenerationByRoom, [key]: fetchedGen },
        }));
        return normalizedFetched;
      }
      const state = get();
      const liveForRoom = state.tabs.filter(
        (t) => (state.tabRoomMap[t.id] ?? state.activeRoom) === key,
      );
      const mergedOpenTabs = mergeLiveTabsIntoOpenTabs(
        stableFetchedOpenTabs,
        liveForRoom,
        normalizedFetched,
      );
      const ws: BrowserWorkspace = {
        ...normalizedFetched,
        openTabs: mergedOpenTabs,
        generation: fetchedGen,
      };
      set((s) => ({
        workspaceByRoom: { ...s.workspaceByRoom, [key]: ws },
        workspaceLoadedRooms: { ...s.workspaceLoadedRooms, [key]: true },
        workspaceGenerationByRoom: { ...s.workspaceGenerationByRoom, [key]: fetchedGen },
        workspaceCorruptedByRoom: { ...s.workspaceCorruptedByRoom, [key]: null },
      }));
      if (!openTabsEqual(stableFetchedOpenTabs, mergedOpenTabs)) {
        scheduleWorkspaceSave(key, ws);
      }
      return ws;
    },

    recoverRoomWorkspace: async (room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const next: BrowserWorkspace = {
        ...EMPTY_WORKSPACE,
        generation: 0,
      };
      const res = await saveBrowserWorkspaceWithResult(next, key, { recover: true });
      if (!res.ok) return false;
      const gen = typeof res.generation === "number" ? res.generation : 1;
      set((s) => ({
        workspaceByRoom: { ...s.workspaceByRoom, [key]: { ...next, generation: gen } },
        workspaceLoadedRooms: { ...s.workspaceLoadedRooms, [key]: true },
        workspaceGenerationByRoom: { ...s.workspaceGenerationByRoom, [key]: gen },
        workspaceCorruptedByRoom: { ...s.workspaceCorruptedByRoom, [key]: null },
      }));
      return true;
    },

    restoreRoomWorkspaceOnce: async (room, openTabFn) => {
      const key = normalizeRoomKey(room);
      if (get().restoredRooms[key]) {
        return 0;
      }
      set((s) => ({
        restoredRooms: { ...s.restoredRooms, [key]: true },
      }));
      const ws = await get().loadWorkspace(key);
      if (ws.corrupted === true) return 0;
      let restoredCount = 0;
      for (const entry of ws.openTabs) {
        if (entry.private === true || entry.incognito === true || entry.agentOwned === true) {
          continue;
        }
        if (!isPersistableTabUrl(entry.url)) continue;
        const opened = await openTabFn(entry.url, key);
        if (opened) {
          restoredCount += 1;
        }
      }
      return restoredCount;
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

    closeBrowserTab: async (tabId, opts) => {
      const before = get();
      const closing = before.tabs.find((t) => t.id === tabId);
      const ownerRoom = normalizeRoomKey(before.tabRoomMap[tabId] ?? before.activeRoom);
      const callerRoom = normalizeRoomKey(opts?.room ?? before.activeRoom);
      const roomsToPrune = new Set([ownerRoom, callerRoom]);
      const urlKeysToPrune = new Set<string>();
      if (closing?.url && closing.url !== "about:blank") {
        urlKeysToPrune.add(normalizeUrlKey(closing.url));
      }
      if (opts?.url && opts.url !== "about:blank") {
        urlKeysToPrune.add(normalizeUrlKey(opts.url));
      }

      const pruneSavedOpenTabs = () => {
        for (const rKey of roomsToPrune) {
          if (!get().workspaceLoadedRooms[rKey]) continue;
          updateRoomWorkspace(rKey, (ws) => ({
            ...ws,
            openTabs: ws.openTabs.filter(
              (o) => o.tabId !== tabId && !urlKeysToPrune.has(normalizeUrlKey(o.url)),
            ),
          }));
        }
      };

      // Optimistically remove both the live tab and its saved openTabs entry
      // immediately so a single click closes the tab cleanly without flashing
      // back as a sleeping saved tab.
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
      pruneSavedOpenTabs();

      try {
        await closeSidecarTabApi(tabId);
      } catch {
        // ignore if already closed
      }

      const refreshed = await get().refreshTabs();
      // Re-prune in case an in-flight event or stale workspace re-added the closed URL
      // while no other live tab holds it.
      const stillLiveUrlKeys = new Set(
        refreshed
          .filter((t) => t.url && t.url !== "about:blank")
          .map((t) => normalizeUrlKey(t.url)),
      );
      for (const k of [...urlKeysToPrune]) {
        if (stillLiveUrlKeys.has(k)) urlKeysToPrune.delete(k);
      }
      if (urlKeysToPrune.size > 0) {
        pruneSavedOpenTabs();
      }

      const nextActive = refreshed.find((t) => t.active) ?? null;
      const nextUrl =
        nextActive && nextActive.url && nextActive.url !== "about:blank" ? nextActive.url : "";
      useAppStore.getState().syncBrowseUrl(nextUrl);
      if (nextActive && nextUrl) {
        void get().refreshActiveTabHistory(nextActive.id);
      } else {
        set({ activeTabHistoryTabId: null, activeTabHistory: null });
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("cabinet:browser-tabs-changed"));
      }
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

    updateFavoriteUrl: (favoriteId, update, room) => {
      if (!update.url || update.url === "about:blank") return;
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const nextUrlKey = normalizeUrlKey(update.url);
      updateRoomWorkspace(key, (ws) => ({
        ...ws,
        favorites: ws.favorites.map((f) =>
          f.id === favoriteId
            ? {
                ...f,
                url: update.url,
                title: update.title?.trim() || update.url,
                faviconUrl: update.faviconUrl ?? faviconUrlFor(update.url) ?? f.faviconUrl,
                tabId: update.tabId ?? f.tabId,
              }
            : f,
        ),
        openTabs: ws.openTabs.filter(
          (o) =>
            normalizeUrlKey(o.url) !== nextUrlKey &&
            (!update.tabId || o.tabId !== update.tabId),
        ),
      }));
    },

    updateFavoriteForLiveTab: (tabId, currentUrl, nextUrl, room) => {
      if (!nextUrl || nextUrl === "about:blank") return false;
      const key = normalizeRoomKey(room ?? get().tabRoomMap[tabId] ?? get().activeRoom);
      const ws = get().workspaceByRoom[key];
      if (!ws || ws.favorites.length === 0) return false;
      const currentKey = currentUrl ? normalizeUrlKey(currentUrl) : null;
      const fav =
        ws.favorites.find((f) => f.tabId === tabId) ??
        (currentKey ? ws.favorites.find((f) => normalizeUrlKey(f.url) === currentKey) : undefined);
      if (!fav) return false;
      get().updateFavoriteUrl(fav.id, { url: nextUrl, tabId }, key);
      return true;
    },

    unpinFavorite: (favoriteId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const liveTabs = get().tabs;
      updateRoomWorkspace(key, (ws) => {
        const target = ws.favorites.find((f) => f.id === favoriteId);
        const remainingFavorites = ws.favorites.filter((f) => f.id !== favoriteId);
        if (!target) {
          return { ...ws, favorites: remainingFavorites };
        }
        const targetUrlKey = normalizeUrlKey(target.url);
        const live =
          (target.tabId ? liveTabs.find((t) => t.id === target.tabId) : undefined) ??
          liveTabs.find((t) => normalizeUrlKey(t.url) === targetUrlKey);
        const restoredUrl =
          live?.url && isPersistableTabUrl(live.url) ? live.url : target.url;
        if (!isPersistableTabUrl(restoredUrl)) {
          return { ...ws, favorites: remainingFavorites };
        }
        const restoredKey = normalizeUrlKey(restoredUrl);
        const restoredEntry: BrowserRoomOpenTab = {
          tabId: live?.id ?? target.tabId,
          url: restoredUrl,
          title: live?.title?.trim() || target.title || restoredUrl,
          faviconUrl: target.faviconUrl ?? faviconUrlFor(restoredUrl) ?? undefined,
        };
        const filteredOpenTabs = ws.openTabs.filter(
          (o) =>
            normalizeUrlKey(o.url) !== restoredKey &&
            (!restoredEntry.tabId || o.tabId !== restoredEntry.tabId),
        );
        return {
          ...ws,
          favorites: remainingFavorites,
          openTabs: [restoredEntry, ...filteredOpenTabs],
        };
      });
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
          .filter(
            (entry) =>
              entry.private !== true &&
              entry.incognito !== true &&
              entry.agentOwned !== true &&
              isPersistableTabUrl(entry.url),
          )
          .map((entry) => ({
            ...entry,
            id: entry.id ?? makeId("tab"),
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

    loadSessionSettings: async () => {
      try {
        const settings = await getResearchSessionSettingsApi();
        set({ sessionSettings: settings });
        return settings;
      } catch {
        return null;
      }
    },

    updateSessionSettings: async (patch) => {
      try {
        const settings = await updateResearchSessionSettingsApi(patch);
        set({ sessionSettings: settings });
        return settings;
      } catch {
        return null;
      }
    },

    loadRoomSessionSnapshots: async (room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const res = await listResearchSessionSnapshotsApi(key);
        set((s) => ({
          sessionSnapshotsByRoom: {
            ...s.sessionSnapshotsByRoom,
            [key]: Array.isArray(res.snapshots) ? res.snapshots : [],
          },
          sessionsCorruptedByRoom: {
            ...s.sessionsCorruptedByRoom,
            [key]: res.corrupted
              ? (res.error ?? "Session snapshots file is corrupted; explicit recovery required")
              : null,
          },
        }));
        return Array.isArray(res.snapshots) ? res.snapshots : [];
      } catch {
        return get().sessionSnapshotsByRoom[key] ?? [];
      }
    },

    saveRoomSessionSnapshot: async (input, room, opts) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const res = await saveResearchSessionSnapshotApi(input, key, opts);
      if (res.corrupted) {
        set((s) => ({
          sessionsCorruptedByRoom: {
            ...s.sessionsCorruptedByRoom,
            [key]: res.error ?? "Session snapshots file is corrupted; explicit recovery required",
          },
        }));
        return { ok: false, corrupted: true, error: res.error };
      }
      if (!res.ok) {
        return { ok: false, error: res.error };
      }
      set((s) => ({
        sessionSnapshotsByRoom: {
          ...s.sessionSnapshotsByRoom,
          [key]: res.snapshots ?? s.sessionSnapshotsByRoom[key] ?? [],
        },
        sessionsCorruptedByRoom: { ...s.sessionsCorruptedByRoom, [key]: null },
      }));
      return {
        ok: true,
        snapshot: res.snapshot,
        excludedCount: res.excludedCount,
      };
    },

    previewRoomSessionSnapshot: async (snapshotId, room, openUrls) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      try {
        const currentOpen =
          openUrls ??
          get()
            .tabs.filter((t) => (get().tabRoomMap[t.id] ?? get().activeRoom) === key)
            .map((t) => t.url);
        return await previewResearchSessionSnapshotApi(snapshotId, {
          room: key,
          openUrls: currentOpen,
        });
      } catch {
        return null;
      }
    },

    deleteRoomSessionSnapshot: async (snapshotId, room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const res = await deleteResearchSessionSnapshotApi(snapshotId, key);
      if (!res.ok) return false;
      set((s) => ({
        sessionSnapshotsByRoom: {
          ...s.sessionSnapshotsByRoom,
          [key]: res.snapshots ?? (s.sessionSnapshotsByRoom[key] ?? []).filter((x) => x.id !== snapshotId),
        },
      }));
      return true;
    },

    recoverRoomSessionSnapshots: async (room) => {
      const key = normalizeRoomKey(room ?? get().activeRoom);
      const res = await clearResearchSessionSnapshotsApi(key, { recover: true });
      if (!res.ok) return false;
      set((s) => ({
        sessionSnapshotsByRoom: { ...s.sessionSnapshotsByRoom, [key]: [] },
        sessionsCorruptedByRoom: { ...s.sessionsCorruptedByRoom, [key]: null },
      }));
      return true;
    },

    restoreResearchSessionSnapshot: async (room, snapshotId, opts) => {
      const key = normalizeRoomKey(room);
      const preview = await get().previewRoomSessionSnapshot(snapshotId, key);
      if (!preview) return { restoredCount: 0, skippedUnsafeCount: 0 };
      const selectedSet = opts?.selectedItemIds ? new Set(opts.selectedItemIds) : null;
      const openFn = opts?.openTabFn ?? ((u: string, r: string) => get().openTabInRoom(u, r));
      const activateFn =
        opts?.activateTabFn ?? ((id: string, r: string) => get().activateTabInRoom(id, r));
      let restoredCount = 0;
      let activeOpenedTabId: string | null = null;
      for (const item of preview.items) {
        if (selectedSet && !selectedSet.has(item.id)) continue;
        if (opts?.skipAlreadyOpen && item.alreadyOpen) continue;
        if (!/^https?:\/\//i.test(item.url)) continue;
        const opened = await openFn(item.url, key);
        if (opened) {
          restoredCount += 1;
          if (item.isActive || (preview.activeItemId && item.id === preview.activeItemId)) {
            activeOpenedTabId = opened.id;
          }
        }
      }
      if (activeOpenedTabId) {
        await activateFn(activeOpenedTabId, key).catch(() => null);
      }
      // Restore never enables or resumes browser automation / agent grants.
      return { restoredCount, skippedUnsafeCount: preview.skippedUnsafeCount };
    },

    clearControlNotice: () => {
      set({ lastControlNotice: null });
    },

    refreshAutomationRuns: async () => {
      try {
        const res = await fetchAutomationRunsApi();
        set({
          automationRuns: Array.isArray(res.runs) ? res.runs : EMPTY_AGENT_RUNS,
          automationApprovals: Array.isArray(res.approvals)
            ? res.approvals
            : EMPTY_AGENT_APPROVALS,
        });
      } catch {
        // Leave existing state unchanged on transient loopback/offline failures;
        // reconnect listeners re-sync authoritatively from cabinetd.
      }
    },

    takeoverAutomationRun: async (runId, reason) => {
      try {
        const res = await takeoverAutomationRunApi(runId, reason ?? "user_takeover");
        const parts = [`Paused ${res.run.agentSlug} — you have control.`];
        if (res.canceledQueued > 0) {
          parts.push(`Canceled ${res.canceledQueued} queued action${res.canceledQueued === 1 ? "" : "s"}.`);
        }
        if (res.alreadyDispatched) {
          parts.push(`In-flight action already dispatched: ${res.alreadyDispatched}.`);
        }
        set({ lastControlNotice: parts.join(" ") });
        await Promise.all([get().refreshAutomationRuns(), get().refreshTabs()]);
        return res;
      } catch (err) {
        set({
          lastControlNotice:
            err instanceof Error ? `Could not pause agent: ${err.message}` : "Could not pause agent.",
        });
        return null;
      }
    },

    stopAutomationRun: async (runId, reason) => {
      try {
        const res = await stopAutomationRunApi(runId, reason ?? "user_stop");
        const parts = [`Stopped and revoked ${res.run.agentSlug}.`];
        if (res.canceledQueued > 0) {
          parts.push(`Canceled ${res.canceledQueued} queued action${res.canceledQueued === 1 ? "" : "s"}.`);
        }
        if (res.alreadyDispatched) {
          parts.push(`In-flight action already dispatched: ${res.alreadyDispatched}.`);
        }
        set({ lastControlNotice: parts.join(" ") });
        await Promise.all([get().refreshAutomationRuns(), get().refreshTabs()]);
        return res;
      } catch (err) {
        set({
          lastControlNotice:
            err instanceof Error ? `Could not stop agent: ${err.message}` : "Could not stop agent.",
        });
        return null;
      }
    },

    resumeAutomationRun: async (runId, payload) => {
      try {
        const res = await resumeAutomationRunApi(runId, payload);
        set({
          lastControlNotice: `Resumed ${res.run.agentSlug} with fresh grant #${res.grantGeneration}.`,
        });
        await Promise.all([get().refreshAutomationRuns(), get().refreshTabs()]);
        return true;
      } catch (err) {
        set({
          lastControlNotice:
            err instanceof Error ? `Could not resume agent: ${err.message}` : "Could not resume agent.",
        });
        return false;
      }
    },

    decideAutomationApproval: async (requestId, approve, reason) => {
      try {
        const res = await decideAutomationApprovalApi(requestId, approve, reason);
        set({
          lastControlNotice: approve
            ? `Approved ${res.action} on ${res.destinationOrigin}.`
            : `Denied ${res.action} on ${res.destinationOrigin}.`,
        });
        await get().refreshAutomationRuns();
        return true;
      } catch (err) {
        set({
          lastControlNotice:
            err instanceof Error ? `Approval decision failed: ${err.message}` : "Approval decision failed.",
        });
        await get().refreshAutomationRuns();
        return false;
      }
    },

    notifyHumanInput: async (targetId, kind) => {
      try {
        const res = await notifyHumanInputOnTargetApi(targetId, kind);
        if (res.pausedRuns.length > 0) {
          const slug = res.pausedRuns[0].agentSlug;
          set({
            lastControlNotice: `Paused ${slug} after your browser input — you have control.`,
          });
          await Promise.all([get().refreshAutomationRuns(), get().refreshTabs()]);
        }
      } catch {
        // Non-fatal best-effort signal; explicit Take Control / Stop buttons remain authoritative.
      }
    },
  };
});
