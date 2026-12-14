"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  pointerWithin,
  rectIntersection,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import { useRoomsStore } from "@/stores/rooms-store";
import { normalizeRoomKey, useBrowserStore } from "@/stores/browser-store";
import {
  displayDomainFor,
  reloadTab,
  type BrowserFolderTabItem,
  type BrowserTabFolder,
  type SidecarTab,
} from "@/lib/browser/sidecar-client";
import { SiteFavicon } from "./site-favicon";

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

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).origin.toLowerCase() === new URL(b.trim()).origin.toLowerCase();
  } catch {
    return false;
  }
}

type VerticalTabItem = {
  key: string;
  url: string;
  title: string;
  faviconUrl?: string;
  active: boolean;
  liveTab?: SidecarTab;
};

function SortableTabRow({
  item,
  folders,
  rooms,
  activeRoom,
  onSelect,
  onClose,
  onPin,
  onAddToFolder,
  onMoveToRoom,
  onBookmark,
  onAskAi,
  onDuplicate,
  onCloseOthers,
}: {
  item: VerticalTabItem;
  folders: BrowserTabFolder[];
  rooms: { path: string; name: string }[];
  activeRoom: string;
  onSelect: () => void;
  onClose: () => void;
  onPin: () => void;
  onAddToFolder: (folderId: string) => void;
  onMoveToRoom: (roomPath: string) => void;
  onBookmark: () => void;
  onAskAi: () => void;
  onDuplicate: () => void;
  onCloseOthers: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `tab:${item.key}`,
    data: { kind: "tab", item },
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const label = item.title?.trim() || displayDomainFor(item.url) || "New Tab";

  return (
    <ContextMenu>
      <ContextMenuTrigger>
        <div
          ref={setNodeRef}
          style={style}
          {...attributes}
          {...listeners}
          onClick={onSelect}
          title={`${label}\n${item.url}`}
          className={cn(
            "group flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors cursor-pointer select-none",
            item.active
              ? "bg-[#E4D1B7]/85 text-foreground font-medium shadow-2xs ring-1 ring-border/60"
              : item.liveTab
                ? "text-foreground/85 hover:bg-accent/70 hover:text-foreground"
                : "text-foreground/70 hover:bg-accent/70 hover:text-foreground",
            isDragging && "opacity-50",
          )}
        >
          <SiteFavicon url={item.url} faviconUrl={item.faviconUrl} size="sm" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {item.liveTab && !item.active && (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500/65 group-hover:hidden"
              title="Open in browser"
            />
          )}
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground group-hover:inline-flex"
            aria-label="Close tab"
            title="Close tab"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        <ContextMenuItem onClick={onPin}>
          <Pin className="h-3.5 w-3.5 me-2" />
          Pin to Favorites
        </ContextMenuItem>
        {folders.length > 0 && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <FolderInput className="h-3.5 w-3.5 me-2" />
              Move to Folder
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="w-44">
              {folders.map((folder) => (
                <ContextMenuItem key={folder.id} onClick={() => onAddToFolder(folder.id)}>
                  <Folder className="h-3.5 w-3.5 me-2" />
                  <span className="truncate">{folder.name}</span>
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        {rooms.length > 1 && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <FolderOpen className="h-3.5 w-3.5 me-2" />
              Move to Room
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="w-44">
              {rooms
                .filter((r) => normalizeRoomKey(r.path) !== activeRoom)
                .map((room) => (
                  <ContextMenuItem key={room.path} onClick={() => onMoveToRoom(room.path)}>
                    <span className="truncate">{room.name}</span>
                  </ContextMenuItem>
                ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        <ContextMenuItem onClick={onBookmark}>
          <Bookmark className="h-3.5 w-3.5 me-2" />
          Bookmark Tab
        </ContextMenuItem>
        <ContextMenuItem onClick={onAskAi}>
          <Sparkles className="h-3.5 w-3.5 me-2" />
          Ask AI about Tab
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={onDuplicate}>
          <Copy className="h-3.5 w-3.5 me-2" />
          Duplicate Tab
        </ContextMenuItem>
        {item.liveTab && (
          <ContextMenuItem onClick={() => void reloadTab(item.liveTab!.id).catch(() => {})}>
            <RefreshCw className="h-3.5 w-3.5 me-2" />
            Reload Tab
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={onClose}>
          <X className="h-3.5 w-3.5 me-2" />
          Close Tab
        </ContextMenuItem>
        <ContextMenuItem onClick={onCloseOthers} className="text-destructive focus:text-destructive">
          <Trash2 className="h-3.5 w-3.5 me-2" />
          Close Other Tabs
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function FolderDropZone({
  folder,
  roomTabs,
  onToggle,
  onRename,
  onDelete,
  onAddCurrentTab,
  onOpenItem,
  onRemoveItem,
  onCloseLiveTab,
}: {
  folder: BrowserTabFolder;
  roomTabs: SidecarTab[];
  onToggle: () => void;
  onRename: () => void;
  onDelete: () => void;
  onAddCurrentTab: () => void;
  onOpenItem: (item: BrowserFolderTabItem) => void;
  onRemoveItem: (itemId: string) => void;
  onCloseLiveTab: (tabId: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `folder:${folder.id}` });

  const findLiveTab = (item: BrowserFolderTabItem): SidecarTab | undefined => {
    const key = normalizeUrlKey(item.url);
    const byUrl = roomTabs.find((t) => normalizeUrlKey(t.url) === key);
    if (byUrl) return byUrl;
    if (item.tabId) {
      const byId = roomTabs.find((t) => t.id === item.tabId && sameOrigin(t.url, item.url));
      if (byId) return byId;
    }
    return undefined;
  };

  return (
    <div
      ref={setNodeRef}
      className={cn(
        "rounded-md transition-colors",
        isOver && "bg-primary/10 ring-1 ring-primary/40",
      )}
    >
      <ContextMenu>
        <ContextMenuTrigger>
          <div
            onClick={onToggle}
            className="group flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-foreground/85 hover:bg-accent/70 cursor-pointer select-none"
          >
            {folder.collapsed ? (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            {folder.collapsed ? (
              <Folder className="h-3.5 w-3.5 shrink-0 text-amber-700/80 dark:text-amber-400/80" />
            ) : (
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-700/80 dark:text-amber-400/80" />
            )}
            <span className="min-w-0 flex-1 truncate font-medium">{folder.name}</span>
            <span className="text-[10px] text-muted-foreground/70">{folder.items.length}</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onAddCurrentTab();
              }}
              className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground group-hover:inline-flex"
              title="Add active tab to folder"
              aria-label="Add active tab to folder"
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-48">
          <ContextMenuItem onClick={onAddCurrentTab}>
            <Plus className="h-3.5 w-3.5 me-2" />
            Add Active Tab
          </ContextMenuItem>
          <ContextMenuItem onClick={onRename}>
            <Pencil className="h-3.5 w-3.5 me-2" />
            Rename Folder
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={onDelete} className="text-destructive focus:text-destructive">
            <Trash2 className="h-3.5 w-3.5 me-2" />
            Delete Folder
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {!folder.collapsed && (
        <div className="ms-3.5 space-y-0.5 border-s border-border/60 ps-2 py-0.5">
          {folder.items.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-muted-foreground/65 italic">
              Drag tabs here
            </div>
          ) : (
            folder.items.map((item) => {
              const live = findLiveTab(item);
              const label = live?.title?.trim() || item.title || displayDomainFor(item.url);
              return (
                <ContextMenu key={item.id}>
                  <ContextMenuTrigger>
                    <div
                      onClick={() => onOpenItem(item)}
                      title={`${label}\n${item.url}`}
                      className={cn(
                        "group flex items-center gap-2 rounded-md px-2 py-1 text-xs cursor-pointer select-none transition-colors",
                        live?.active
                          ? "bg-[#E4D1B7]/85 text-foreground font-medium ring-1 ring-border/60"
                          : live
                            ? "text-foreground/85 hover:bg-accent/70"
                            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                      )}
                    >
                      <SiteFavicon url={item.url} faviconUrl={item.faviconUrl} size="sm" />
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      {live && !live.active && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500/70"
                          title="Open tab"
                        />
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (live) {
                            onCloseLiveTab(live.id);
                          } else {
                            onRemoveItem(item.id);
                          }
                        }}
                        className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground group-hover:inline-flex"
                        title={live ? "Close tab" : "Remove from folder"}
                        aria-label={live ? "Close tab" : "Remove from folder"}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-44">
                    {live && (
                      <ContextMenuItem onClick={() => onCloseLiveTab(live.id)}>
                        <X className="h-3.5 w-3.5 me-2" />
                        Close Live Tab
                      </ContextMenuItem>
                    )}
                    <ContextMenuItem onClick={() => onRemoveItem(item.id)}>
                      <Trash2 className="h-3.5 w-3.5 me-2" />
                      Remove from Folder
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

export function BrowserTabsDrawer() {
  const activeRoom = useBrowserStore((s) => s.activeRoom);
  const tabs = useBrowserStore((s) => s.tabs);
  const tabRoomMap = useBrowserStore((s) => s.tabRoomMap);
  const workspace = useBrowserStore((s) => s.workspaceByRoom[s.activeRoom]);
  const loadWorkspace = useBrowserStore((s) => s.loadWorkspace);
  const openTabInRoom = useBrowserStore((s) => s.openTabInRoom);
  const activateTabInRoom = useBrowserStore((s) => s.activateTabInRoom);
  const closeBrowserTab = useBrowserStore((s) => s.closeBrowserTab);
  const removeSavedOpenTab = useBrowserStore((s) => s.removeSavedOpenTab);
  const moveTabToRoom = useBrowserStore((s) => s.moveTabToRoom);
  const moveSavedTabToRoom = useBrowserStore((s) => s.moveSavedTabToRoom);
  const pinFavorite = useBrowserStore((s) => s.pinFavorite);
  const updateFavoriteTabId = useBrowserStore((s) => s.updateFavoriteTabId);
  const unpinFavorite = useBrowserStore((s) => s.unpinFavorite);
  const createTabFolder = useBrowserStore((s) => s.createTabFolder);
  const renameTabFolder = useBrowserStore((s) => s.renameTabFolder);
  const toggleTabFolderCollapsed = useBrowserStore((s) => s.toggleTabFolderCollapsed);
  const deleteTabFolder = useBrowserStore((s) => s.deleteTabFolder);
  const addTabToFolder = useBrowserStore((s) => s.addTabToFolder);
  const removeItemFromFolder = useBrowserStore((s) => s.removeItemFromFolder);
  const reorderRoomTabs = useBrowserStore((s) => s.reorderRoomTabs);
  const setBookmarkDialogRequest = useBrowserStore((s) => s.setBookmarkDialogRequest);

  const setAppMode = useAppStore((s) => s.setAppMode);
  const syncBrowseUrl = useAppStore((s) => s.syncBrowseUrl);
  const openTaskPanelCompose = useAppStore((s) => s.openTaskPanelCompose);
  const rooms = useRoomsStore((s) => s.rooms);

  const [folderDialog, setFolderDialog] = useState<
    { mode: "create" } | { mode: "rename"; folderId: string; currentName: string } | null
  >(null);
  const [folderNameInput, setFolderNameInput] = useState("");
  const [draggingTab, setDraggingTab] = useState<VerticalTabItem | null>(null);

  useEffect(() => {
    void loadWorkspace(activeRoom);
  }, [activeRoom, loadWorkspace]);

  useEffect(() => {
    const onNewTab = () => {
      setAppMode("browse");
      void openTabInRoom("about:blank", activeRoom).then(() => {
        window.dispatchEvent(new CustomEvent("cabinet:focus-browser-address"));
      });
    };
    const onNewFolder = () => {
      setFolderNameInput("");
      setFolderDialog({ mode: "create" });
    };
    window.addEventListener("cabinet:browser-new-tab", onNewTab);
    window.addEventListener("cabinet:browser-new-folder", onNewFolder);
    return () => {
      window.removeEventListener("cabinet:browser-new-tab", onNewTab);
      window.removeEventListener("cabinet:browser-new-folder", onNewFolder);
    };
  }, [activeRoom, openTabInRoom, setAppMode]);

  const favorites = useMemo(() => workspace?.favorites ?? [], [workspace?.favorites]);
  const folders = useMemo(() => workspace?.folders ?? [], [workspace?.folders]);

  const roomTabs = useMemo(() => {
    const owned = tabs.filter((tab) => (tabRoomMap[tab.id] ?? activeRoom) === activeRoom);
    const savedOrder = workspace?.openTabs ?? [];
    if (savedOrder.length === 0) return owned;
    const rank = new Map<string, number>();
    savedOrder.forEach((entry, idx) => {
      if (entry.tabId) rank.set(entry.tabId, idx);
    });
    return [...owned].sort((a, b) => {
      const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }, [tabs, tabRoomMap, activeRoom, workspace?.openTabs]);

  // Exclude tabs that are already represented as pinned favorites or folder items
  const pinnedUrlSet = useMemo(() => {
    const set = new Set<string>();
    for (const fav of favorites) set.add(normalizeUrlKey(fav.url));
    return set;
  }, [favorites]);

  const folderTabIdSet = useMemo(() => {
    const ids = new Set<string>();
    const urls = new Set<string>();
    for (const f of folders) {
      for (const item of f.items) {
        if (item.tabId) ids.add(item.tabId);
        urls.add(normalizeUrlKey(item.url));
      }
    }
    return { ids, urls };
  }, [folders]);

  const verticalTabs = useMemo<VerticalTabItem[]>(() => {
    const items: VerticalTabItem[] = [];
    const matchedLiveIds = new Set<string>();
    const seenUrlKeys = new Set<string>();

    const liveUngrouped = roomTabs.filter(
      (t) =>
        !pinnedUrlSet.has(normalizeUrlKey(t.url)) &&
        !folderTabIdSet.ids.has(t.id) &&
        !folderTabIdSet.urls.has(normalizeUrlKey(t.url)),
    );

    for (const saved of workspace?.openTabs ?? []) {
      if (!saved.url || saved.url === "about:blank") continue;
      const urlKey = normalizeUrlKey(saved.url);
      if (
        pinnedUrlSet.has(urlKey) ||
        (saved.tabId && folderTabIdSet.ids.has(saved.tabId)) ||
        folderTabIdSet.urls.has(urlKey)
      ) {
        continue;
      }
      if (seenUrlKeys.has(urlKey)) continue;
      seenUrlKeys.add(urlKey);

      const live =
        (saved.tabId
          ? liveUngrouped.find((t) => !matchedLiveIds.has(t.id) && t.id === saved.tabId)
          : undefined) ??
        liveUngrouped.find(
          (t) => !matchedLiveIds.has(t.id) && normalizeUrlKey(t.url) === urlKey,
        );
      if (live) matchedLiveIds.add(live.id);

      const url = live?.url && live.url !== "about:blank" ? live.url : saved.url;
      items.push({
        key: live ? live.id : `saved:${urlKey}`,
        url,
        title: live?.title?.trim() || saved.title || displayDomainFor(url),
        faviconUrl: saved.faviconUrl,
        active: Boolean(live?.active),
        liveTab: live,
      });
    }

    // Append any live ungrouped tabs not yet present in saved openTabs.
    // Hide Chromium's lone placeholder `about:blank` tab (present after cold
    // start or after closing the last real tab) so it doesn't clutter the list;
    // clicking any saved tab reuses it seamlessly.
    const isSingleLiveBlank =
      tabs.length <= 1 &&
      liveUngrouped.length === 1 &&
      (!liveUngrouped[0].url || liveUngrouped[0].url === "about:blank");

    for (const live of liveUngrouped) {
      if (matchedLiveIds.has(live.id)) continue;
      if (isSingleLiveBlank && (!live.url || live.url === "about:blank")) continue;
      const urlKey = normalizeUrlKey(live.url);
      if (live.url && live.url !== "about:blank") {
        if (seenUrlKeys.has(urlKey)) continue;
        seenUrlKeys.add(urlKey);
      }
      items.push({
        key: live.id,
        url: live.url,
        title: live.title?.trim() || displayDomainFor(live.url) || "New Tab",
        active: live.active,
        liveTab: live,
      });
    }

    return items;
  }, [tabs.length, roomTabs, workspace?.openTabs, pinnedUrlSet, folderTabIdSet]);

  const activeTab = useMemo(
    () => roomTabs.find((t) => t.active) ?? tabs.find((t) => t.active) ?? null,
    [roomTabs, tabs],
  );

  const { setNodeRef: setFavDropRef, isOver: isFavOver } = useDroppable({ id: "drop:favorites" });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  // Prefer direct pointer hits on the pinned favorites area and folder drop zones
  // so dragging a tab onto the pinned grid always resolves to `drop:favorites`
  // instead of snapping back to the nearest vertical tab row.
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const pointerHits = pointerWithin(args);
    if (pointerHits.length > 0) {
      const favHit = pointerHits.find((c) => c.id === "drop:favorites");
      if (favHit) return [favHit];
      const folderHit = pointerHits.find((c) => String(c.id).startsWith("folder:"));
      if (folderHit) return [folderHit];
      return pointerHits;
    }
    const rectHits = rectIntersection(args);
    if (rectHits.length > 0) {
      const favHit = rectHits.find((c) => c.id === "drop:favorites");
      if (favHit) return [favHit];
      const folderHit = rectHits.find((c) => String(c.id).startsWith("folder:"));
      if (folderHit) return [folderHit];
      return rectHits;
    }
    return closestCenter(args);
  }, []);

  const notifyBrowserTabsChanged = () => {
    window.dispatchEvent(new CustomEvent("cabinet:browser-tabs-changed"));
  };

  const selectLiveTab = async (tab: SidecarTab): Promise<boolean> => {
    setAppMode("browse");
    const activated = await activateTabInRoom(tab.id, activeRoom);
    if (!activated) return false;
    const nextUrl = activated.url && activated.url !== "about:blank" ? activated.url : tab.url;
    if (nextUrl && nextUrl !== "about:blank") {
      syncBrowseUrl(nextUrl);
    }
    notifyBrowserTabsChanged();
    return true;
  };

  const findFavoriteLiveTab = (fav: { url: string; tabId?: string }): SidecarTab | undefined => {
    const key = normalizeUrlKey(fav.url);
    const byUrl =
      roomTabs.find((t) => normalizeUrlKey(t.url) === key) ??
      tabs.find((t) => normalizeUrlKey(t.url) === key);
    if (byUrl) return byUrl;
    if (fav.tabId) {
      const byId =
        roomTabs.find((t) => t.id === fav.tabId && sameOrigin(t.url, fav.url)) ??
        tabs.find((t) => t.id === fav.tabId && sameOrigin(t.url, fav.url));
      if (byId) return byId;
    }
    return undefined;
  };

  const openOrActivateItem = async (
    item: { id?: string; url: string; tabId?: string },
    opts?: { isFavorite?: boolean },
  ) => {
    const targetUrl = item.url.trim();
    if (!targetUrl) return;
    const live = findFavoriteLiveTab(item);
    if (live) {
      const ok = await selectLiveTab(live);
      if (ok) {
        if (opts?.isFavorite && item.id && item.tabId !== live.id) {
          updateFavoriteTabId(item.id, live.id, activeRoom);
        }
        return;
      }
    }
    setAppMode("browse");
    const created = await openTabInRoom(targetUrl, activeRoom);
    if (created) {
      if (opts?.isFavorite && item.id) {
        updateFavoriteTabId(item.id, created.id, activeRoom);
      }
      syncBrowseUrl(created.url && created.url !== "about:blank" ? created.url : targetUrl);
      notifyBrowserTabsChanged();
      return;
    }
    // Fallback (e.g. browser sidecar not yet started): hand URL to BrowserView's
    // lazy-launch navigation pipeline so it launches Chromium and loads the page.
    setAppMode("browse", targetUrl);
  };

  const handleDragStart = (event: DragStartEvent) => {
    const activeId = String(event.active.id);
    if (activeId.startsWith("tab:")) {
      const key = activeId.slice(4);
      setDraggingTab(verticalTabs.find((t) => t.key === key) ?? null);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setDraggingTab(null);
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);

    if (activeId.startsWith("tab:")) {
      const key = activeId.slice(4);
      const dragged = verticalTabs.find((t) => t.key === key);
      if (!dragged) return;

      if (overId === "drop:favorites") {
        if (dragged.url && dragged.url !== "about:blank") {
          pinFavorite(
            {
              url: dragged.url,
              title: dragged.title,
              tabId: dragged.liveTab?.id,
              faviconUrl: dragged.faviconUrl,
            },
            activeRoom,
          );
        }
        return;
      }

      if (overId.startsWith("folder:")) {
        const folderId = overId.slice(7);
        if (dragged.url && dragged.url !== "about:blank") {
          addTabToFolder(
            folderId,
            {
              url: dragged.url,
              title: dragged.title,
              tabId: dragged.liveTab?.id,
              faviconUrl: dragged.faviconUrl,
            },
            activeRoom,
          );
        }
        return;
      }

      if (overId.startsWith("tab:") && activeId !== overId) {
        const oldIdx = verticalTabs.findIndex((t) => `tab:${t.key}` === activeId);
        const newIdx = verticalTabs.findIndex((t) => `tab:${t.key}` === overId);
        if (oldIdx >= 0 && newIdx >= 0) {
          const next = arrayMove(verticalTabs, oldIdx, newIdx);
          reorderRoomTabs(
            next.map((t) => ({
              tabId: t.liveTab?.id,
              url: t.url,
              title: t.title,
              faviconUrl: t.faviconUrl,
            })),
            activeRoom,
          );
        }
      }
    }
  };

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-2 px-1.5 pt-2 pb-1 animate-in fade-in slide-in-from-top-1 duration-200 ease-out">
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={handleDragStart}
        onDragCancel={() => setDraggingTab(null)}
        onDragEnd={handleDragEnd}
      >
        {/* Pinned Favorites Tile Grid (Arc / Ardia style) */}
        <div
          ref={setFavDropRef}
          className={cn(
            "rounded-xl p-1.5 transition-all",
            isFavOver
              ? "bg-primary/12 ring-2 ring-primary/50"
              : draggingTab
                ? "bg-primary/5 ring-1 ring-dashed ring-primary/40"
                : favorites.length > 0
                  ? "bg-muted/35"
                  : "",
          )}
        >
          {favorites.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-2">
                {favorites.map((fav) => {
                  const live = findFavoriteLiveTab(fav);
                  const isActive = Boolean(live?.active);
                  const label = live?.title?.trim() || fav.title || displayDomainFor(fav.url);
                  return (
                    <ContextMenu key={fav.id}>
                      <ContextMenuTrigger className="inline-flex">
                        <button
                          type="button"
                          onClick={() => void openOrActivateItem(fav, { isFavorite: true })}
                          title={`${label}\n${fav.url}`}
                          aria-label={label}
                          className={cn(
                            "relative flex h-10 w-10 aspect-square items-center justify-center rounded-lg border p-2 transition-all cursor-pointer",
                            isActive
                              ? "border-amber-700/45 bg-[#E4D1B7] shadow-xs ring-1 ring-border/70"
                              : "border-border/60 bg-background/80 hover:bg-accent/80 hover:border-border",
                          )}
                        >
                          <SiteFavicon url={fav.url} faviconUrl={fav.faviconUrl} size="md" />
                          {live && (
                            <span
                              className={cn(
                                "absolute bottom-1 h-1 w-1 rounded-full",
                                isActive ? "bg-amber-700 dark:bg-amber-300" : "bg-foreground/35",
                              )}
                            />
                          )}
                        </button>
                      </ContextMenuTrigger>
                      <ContextMenuContent className="w-44">
                        <ContextMenuItem
                          onClick={() => void openOrActivateItem(fav, { isFavorite: true })}
                        >
                          Open
                        </ContextMenuItem>
                        {live && (
                          <ContextMenuItem onClick={() => void reloadTab(live.id).catch(() => {})}>
                            <RefreshCw className="h-3.5 w-3.5 me-2" />
                            Reload
                          </ContextMenuItem>
                        )}
                        <ContextMenuItem
                          onClick={() =>
                            void navigator.clipboard?.writeText(fav.url).catch(() => {})
                          }
                        >
                          <Copy className="h-3.5 w-3.5 me-2" />
                          Copy URL
                        </ContextMenuItem>
                        {live && (
                          <ContextMenuItem onClick={() => void closeBrowserTab(live.id)}>
                            <X className="h-3.5 w-3.5 me-2" />
                            Close Tab
                          </ContextMenuItem>
                        )}
                        <ContextMenuSeparator />
                        <ContextMenuItem onClick={() => unpinFavorite(fav.id, activeRoom)}>
                          <PinOff className="h-3.5 w-3.5 me-2" />
                          Unpin Favorite
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  );
                })}
              </div>
              {draggingTab && (
                <div
                  className={cn(
                    "rounded-lg border border-dashed px-2 py-1 text-center text-[10px] font-medium transition-colors",
                    isFavOver
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border/70 text-muted-foreground",
                  )}
                >
                  Drop here to pin
                </div>
              )}
            </div>
          ) : (
            <div
              className={cn(
                "flex items-center justify-between rounded-lg border border-dashed px-2.5 py-2.5 text-[11px] transition-colors",
                isFavOver
                  ? "border-primary bg-primary/10 text-primary font-medium"
                  : "border-border/60 text-muted-foreground/75",
              )}
            >
              <span>{isFavOver ? "Drop to pin tab" : "Drag tabs here to pin"}</span>
              {!draggingTab && activeTab && /^https?:\/\//i.test(activeTab.url) && (
                <button
                  type="button"
                  onClick={() =>
                    pinFavorite(
                      { url: activeTab.url, title: activeTab.title, tabId: activeTab.id },
                      activeRoom,
                    )
                  }
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-foreground/80 hover:bg-accent"
                  title="Pin active tab"
                >
                  <Pin className="h-2.5 w-2.5" />
                  Pin
                </button>
              )}
            </div>
          )}
        </div>

        {/* Folders section */}
        <div className="space-y-0.5">
          <div className="flex items-center justify-between px-2 pt-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
              Folders
            </span>
            <button
              type="button"
              onClick={() => {
                setFolderNameInput("");
                setFolderDialog({ mode: "create" });
              }}
              className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground/70 hover:bg-accent hover:text-foreground"
              title="New tab folder"
              aria-label="New tab folder"
            >
              <FolderPlus className="h-3 w-3" />
            </button>
          </div>

          {folders.map((folder) => (
            <FolderDropZone
              key={folder.id}
              folder={folder}
              roomTabs={roomTabs}
              onToggle={() => toggleTabFolderCollapsed(folder.id, activeRoom)}
              onRename={() => {
                setFolderNameInput(folder.name);
                setFolderDialog({
                  mode: "rename",
                  folderId: folder.id,
                  currentName: folder.name,
                });
              }}
              onDelete={() => deleteTabFolder(folder.id, activeRoom)}
              onAddCurrentTab={() => {
                if (activeTab && /^https?:\/\//i.test(activeTab.url)) {
                  addTabToFolder(
                    folder.id,
                    { url: activeTab.url, title: activeTab.title, tabId: activeTab.id },
                    activeRoom,
                  );
                }
              }}
              onOpenItem={(item) => void openOrActivateItem(item)}
              onRemoveItem={(itemId) => removeItemFromFolder(folder.id, itemId, activeRoom)}
              onCloseLiveTab={(tabId) => void closeBrowserTab(tabId)}
            />
          ))}
        </div>

        {/* Separator & Open Tabs */}
        <div className="border-t border-border/60 pt-1.5 flex-1 min-h-0 flex flex-col">
          <button
            type="button"
            onClick={() => {
              setAppMode("browse");
              void openTabInRoom("about:blank", activeRoom).then(() => {
                window.dispatchEvent(new CustomEvent("cabinet:focus-browser-address"));
              });
            }}
            className="mb-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground transition-colors"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>New Tab</span>
          </button>

          <SortableContext
            items={verticalTabs.map((t) => `tab:${t.key}`)}
            strategy={verticalListSortingStrategy}
          >
            <div className="space-y-0.5">
              {verticalTabs.map((item) => (
                <SortableTabRow
                  key={item.key}
                  item={item}
                  folders={folders}
                  rooms={rooms}
                  activeRoom={activeRoom}
                  onSelect={() => {
                    if (item.liveTab) {
                      void selectLiveTab(item.liveTab);
                    } else {
                      void openOrActivateItem({ url: item.url });
                    }
                  }}
                  onClose={() => {
                    if (item.liveTab) {
                      void closeBrowserTab(item.liveTab.id);
                    } else {
                      removeSavedOpenTab(item.url, activeRoom);
                    }
                  }}
                  onPin={() =>
                    pinFavorite(
                      {
                        url: item.url,
                        title: item.title,
                        tabId: item.liveTab?.id,
                        faviconUrl: item.faviconUrl,
                      },
                      activeRoom,
                    )
                  }
                  onAddToFolder={(folderId) =>
                    addTabToFolder(
                      folderId,
                      {
                        url: item.url,
                        title: item.title,
                        tabId: item.liveTab?.id,
                        faviconUrl: item.faviconUrl,
                      },
                      activeRoom,
                    )
                  }
                  onMoveToRoom={(roomPath) => {
                    if (item.liveTab) {
                      void moveTabToRoom(item.liveTab.id, roomPath);
                    } else {
                      void moveSavedTabToRoom(
                        { url: item.url, title: item.title, faviconUrl: item.faviconUrl },
                        roomPath,
                        activeRoom,
                      );
                    }
                  }}
                  onBookmark={() => {
                    setAppMode("browse");
                    setBookmarkDialogRequest({
                      kind: "add",
                      url: item.url,
                      title: item.title || displayDomainFor(item.url),
                    });
                  }}
                  onAskAi={() => {
                    setAppMode("browse");
                    const ensureLive = item.liveTab
                      ? selectLiveTab(item.liveTab).then(() => item.liveTab)
                      : openTabInRoom(item.url, activeRoom).then((created) => {
                          if (created?.url) syncBrowseUrl(created.url);
                          notifyBrowserTabsChanged();
                          return created;
                        });
                    void ensureLive.then((tab) => {
                      openTaskPanelCompose({
                        source: "browser",
                        browserTab: {
                          tabId: tab?.id ?? "",
                          url: tab?.url || item.url,
                          title: tab?.title || item.title || displayDomainFor(item.url),
                        },
                      });
                    });
                  }}
                  onDuplicate={() => {
                    setAppMode("browse");
                    void openTabInRoom(item.url, activeRoom);
                  }}
                  onCloseOthers={() => {
                    for (const other of verticalTabs) {
                      if (other.key === item.key) continue;
                      if (other.liveTab) {
                        void closeBrowserTab(other.liveTab.id);
                      } else {
                        removeSavedOpenTab(other.url, activeRoom);
                      }
                    }
                  }}
                />
              ))}
              {verticalTabs.length === 0 && favorites.length === 0 && folders.length === 0 && (
                <div className="px-2 py-4 text-center text-xs text-muted-foreground/70">
                  No open tabs in this room yet.
                </div>
              )}
            </div>
          </SortableContext>
        </div>
        <DragOverlay dropAnimation={null}>
          {draggingTab ? (
            <div className="flex max-w-[200px] items-center gap-2 rounded-md border border-border bg-popover/95 px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-lg">
              <SiteFavicon url={draggingTab.url} size="sm" />
              <span className="truncate">
                {draggingTab.title?.trim() || displayDomainFor(draggingTab.url) || "Tab"}
              </span>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      <Dialog open={folderDialog !== null} onOpenChange={(open) => !open && setFolderDialog(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {folderDialog?.mode === "rename" ? "Rename Tab Folder" : "New Tab Folder"}
            </DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={folderNameInput}
            onChange={(e) => setFolderNameInput(e.target.value)}
            placeholder="e.g. Research, Competitor Docs..."
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              if (!folderDialog) return;
              if (folderDialog.mode === "create") {
                createTabFolder(folderNameInput || "New Folder", activeRoom);
              } else {
                renameTabFolder(folderDialog.folderId, folderNameInput, activeRoom);
              }
              setFolderDialog(null);
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setFolderDialog(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (!folderDialog) return;
                if (folderDialog.mode === "create") {
                  createTabFolder(folderNameInput || "New Folder", activeRoom);
                } else {
                  renameTabFolder(folderDialog.folderId, folderNameInput, activeRoom);
                }
                setFolderDialog(null);
              }}
            >
              {folderDialog?.mode === "rename" ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
