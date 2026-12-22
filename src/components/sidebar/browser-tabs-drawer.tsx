"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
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
  rectSortingStrategy,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Archive,
  Bookmark,
  Bot,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Hand,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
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
  type BrowserFavoriteItem,
  type BrowserFolderTabItem,
  type BrowserTabFolder,
  type SidecarTab,
} from "@/lib/browser/sidecar-client";
import { SiteFavicon } from "./site-favicon";
import { SessionSnapshotsDialog } from "./session-snapshots-dialog";
import type { ResearchSessionSnapshot } from "@/lib/browser/session-snapshots";
import { getDefaultNewTabUrl } from "@/lib/browser/search-engine";

const EMPTY_SNAPSHOTS: ResearchSessionSnapshot[] = [];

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

function SortableFavoriteTile({
  fav,
  live,
  onOpen,
  onCloseLive,
  onUnpin,
}: {
  fav: BrowserFavoriteItem;
  live?: SidecarTab;
  onOpen: () => void;
  onCloseLive: (tabId: string) => void;
  onUnpin: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: `fav:${fav.id}`,
    data: { kind: "favorite", favorite: fav },
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const isActive = Boolean(live?.active);
  const label = live?.title?.trim() || fav.title || displayDomainFor(fav.url);

  return (
    <ContextMenu>
      <ContextMenuTrigger className="inline-flex">
        <button
          ref={setNodeRef}
          style={style}
          {...attributes}
          {...listeners}
          type="button"
          onClick={() => {
            if (!isDragging) onOpen();
          }}
          title={`${label}\n${fav.url}`}
          aria-label={label}
          className={cn(
            "relative flex h-10 w-10 aspect-square items-center justify-center rounded-lg border p-2 transition-all cursor-pointer touch-none select-none",
            isActive
              ? "border-amber-700/45 bg-[#E4D1B7] shadow-xs ring-1 ring-border/70"
              : "border-border/60 bg-background/80 hover:bg-accent/80 hover:border-border",
            isDragging && "opacity-40",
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
        <ContextMenuItem onClick={onOpen}>
          Open
        </ContextMenuItem>
        {live && (
          <ContextMenuItem onClick={() => void reloadTab(live.id).catch(() => {})}>
            <RefreshCw className="h-3.5 w-3.5 me-2" />
            Reload
          </ContextMenuItem>
        )}
        <ContextMenuItem
          onClick={() => void navigator.clipboard?.writeText(fav.url).catch(() => {})}
        >
          <Copy className="h-3.5 w-3.5 me-2" />
          Copy URL
        </ContextMenuItem>
        {live && (
          <ContextMenuItem onClick={() => onCloseLive(live.id)}>
            <X className="h-3.5 w-3.5 me-2" />
            Close Tab
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={onUnpin}>
          <PinOff className="h-3.5 w-3.5 me-2" />
          Unpin Favorite
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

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
  onTakeoverAgent,
  onStopAgent,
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
  onTakeoverAgent?: (runId: string) => void;
  onStopAgent?: (runId: string) => void;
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
  const agentControl = item.liveTab?.agentControl;
  const agentActive = agentControl?.state === "active";
  const agentPaused = agentControl?.state === "paused";
  const agentBadgeLabel = agentActive
    ? `Agent ${agentControl.agentSlug} active`
    : agentPaused
      ? `Agent ${agentControl.agentSlug} paused`
      : agentControl
        ? `Agent ${agentControl.agentSlug} ${agentControl.state}`
        : null;

  return (
    <ContextMenu>
      <ContextMenuTrigger>
        <div
          ref={setNodeRef}
          style={style}
          {...attributes}
          {...listeners}
          onClick={() => {
            if (!isDragging) onSelect();
          }}
          title={`${label}\n${item.url}`}
          className={cn(
            "group flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors cursor-pointer touch-none select-none",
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
          {agentControl && (
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[10px] font-medium",
                agentActive
                  ? "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300"
                  : agentPaused
                    ? "bg-amber-500/20 text-amber-900 dark:text-amber-200"
                    : "bg-rose-500/15 text-rose-800 dark:text-rose-300",
              )}
              title={agentBadgeLabel ?? undefined}
              aria-label={agentBadgeLabel ?? undefined}
            >
              <Bot className="h-2.5 w-2.5" />
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  agentActive ? "bg-emerald-500 animate-pulse" : agentPaused ? "bg-amber-500" : "bg-rose-500",
                )}
              />
            </span>
          )}
          {agentControl && (agentActive || agentPaused) && onStopAgent && (
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onStopAgent(agentControl.runId);
              }}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-rose-700 hover:bg-rose-500/15 transition-opacity"
              aria-label={`Stop agent ${agentControl.agentSlug}`}
              title={`Stop agent ${agentControl.agentSlug}`}
            >
              <Square className="h-2.5 w-2.5 fill-current" />
            </button>
          )}
          {item.liveTab && !item.active && !agentControl && (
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
            className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground transition-opacity"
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
        {agentControl && (agentActive || agentPaused) && (
          <>
            <ContextMenuSeparator />
            {agentActive && onTakeoverAgent && (
              <ContextMenuItem onClick={() => onTakeoverAgent(agentControl.runId)}>
                <Hand className="h-3.5 w-3.5 me-2" />
                Take Control
              </ContextMenuItem>
            )}
            {onStopAgent && (
              <ContextMenuItem onClick={() => onStopAgent(agentControl.runId)}>
                <Square className="h-3.5 w-3.5 me-2 fill-current text-rose-600" />
                Stop Agent
              </ContextMenuItem>
            )}
          </>
        )}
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
  const reorderFavorites = useBrowserStore((s) => s.reorderFavorites);
  const createTabFolder = useBrowserStore((s) => s.createTabFolder);
  const renameTabFolder = useBrowserStore((s) => s.renameTabFolder);
  const toggleTabFolderCollapsed = useBrowserStore((s) => s.toggleTabFolderCollapsed);
  const deleteTabFolder = useBrowserStore((s) => s.deleteTabFolder);
  const addTabToFolder = useBrowserStore((s) => s.addTabToFolder);
  const removeItemFromFolder = useBrowserStore((s) => s.removeItemFromFolder);
  const reorderRoomTabs = useBrowserStore((s) => s.reorderRoomTabs);
  const setBookmarkDialogRequest = useBrowserStore((s) => s.setBookmarkDialogRequest);
  const sessionSettings = useBrowserStore((s) => s.sessionSettings);
  const sessionSnapshots = useBrowserStore(
    (s) => s.sessionSnapshotsByRoom[s.activeRoom] ?? EMPTY_SNAPSHOTS,
  );
  const sessionsCorrupted = useBrowserStore((s) => s.sessionsCorruptedByRoom[s.activeRoom] ?? null);
  const loadSessionSettings = useBrowserStore((s) => s.loadSessionSettings);
  const loadRoomSessionSnapshots = useBrowserStore((s) => s.loadRoomSessionSnapshots);
  const takeoverAutomationRun = useBrowserStore((s) => s.takeoverAutomationRun);
  const stopAutomationRun = useBrowserStore((s) => s.stopAutomationRun);

  const setAppMode = useAppStore((s) => s.setAppMode);
  const syncBrowseUrl = useAppStore((s) => s.syncBrowseUrl);
  const openTaskPanelCompose = useAppStore((s) => s.openTaskPanelCompose);
  const rooms = useRoomsStore((s) => s.rooms);

  const [folderDialog, setFolderDialog] = useState<
    { mode: "create" } | { mode: "rename"; folderId: string; currentName: string } | null
  >(null);
  const [folderNameInput, setFolderNameInput] = useState("");
  const [draggingTab, setDraggingTab] = useState<VerticalTabItem | null>(null);
  const [draggingFavorite, setDraggingFavorite] = useState<BrowserFavoriteItem | null>(null);
  const [sessionsDialogOpen, setSessionsDialogOpen] = useState(false);

  useEffect(() => {
    void loadWorkspace(activeRoom);
  }, [activeRoom, loadWorkspace]);

  useEffect(() => {
    void loadSessionSettings();
  }, [loadSessionSettings]);

  useEffect(() => {
    void loadRoomSessionSnapshots(activeRoom);
  }, [activeRoom, loadRoomSessionSnapshots]);

  useEffect(() => {
    const onNewTab = () => {
      const targetUrl = getDefaultNewTabUrl();
      setAppMode("browse");
      void openTabInRoom(targetUrl, activeRoom).then((created) => {
        if (created) syncBrowseUrl(created.url && created.url !== "about:blank" ? created.url : targetUrl);
        window.dispatchEvent(new CustomEvent("cabinet:browser-tabs-changed"));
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
  }, [activeRoom, openTabInRoom, setAppMode, syncBrowseUrl]);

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

  // Exclude tabs that are already represented as pinned favorites (by tabId or URL) or folder items
  const pinnedUrlSet = useMemo(() => {
    const set = new Set<string>();
    for (const fav of favorites) set.add(normalizeUrlKey(fav.url));
    return set;
  }, [favorites]);

  const pinnedTabIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const fav of favorites) {
      if (fav.tabId) set.add(fav.tabId);
    }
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
        !pinnedTabIdSet.has(t.id) &&
        !pinnedUrlSet.has(normalizeUrlKey(t.url)) &&
        !folderTabIdSet.ids.has(t.id) &&
        !folderTabIdSet.urls.has(normalizeUrlKey(t.url)),
    );

    for (const saved of workspace?.openTabs ?? []) {
      if (!saved.url || saved.url === "about:blank") continue;
      const urlKey = normalizeUrlKey(saved.url);
      if (
        (saved.tabId && pinnedTabIdSet.has(saved.tabId)) ||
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
    // Always omit empty / `about:blank` placeholder tabs so they never clutter
    // the vertical Tabs sidebar (opening New Tab navigates to the default search engine).
    for (const live of liveUngrouped) {
      if (matchedLiveIds.has(live.id)) continue;
      if (!live.url || live.url === "about:blank") continue;
      const urlKey = normalizeUrlKey(live.url);
      if (seenUrlKeys.has(urlKey)) continue;
      seenUrlKeys.add(urlKey);
      items.push({
        key: live.id,
        url: live.url,
        title: live.title?.trim() || displayDomainFor(live.url) || "New Tab",
        active: live.active,
        liveTab: live,
      });
    }

    return items;
  }, [roomTabs, workspace?.openTabs, pinnedTabIdSet, pinnedUrlSet, folderTabIdSet]);

  const activeTab = useMemo(
    () => roomTabs.find((t) => t.active) ?? tabs.find((t) => t.active) ?? null,
    [roomTabs, tabs],
  );

  const { setNodeRef: setFavDropRef, isOver: isFavOver } = useDroppable({ id: "drop:favorites" });
  const { setNodeRef: setOpenTabsDropRef, isOver: isOpenTabsOver } = useDroppable({ id: "drop:open-tabs" });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  // Resolve drop targets intentionally based on what is being dragged:
  // - Dragging a tab onto the pinned favorites grid (or onto an existing favorite tile) pins it.
  // - Dragging a pinned favorite onto the open-tabs region (or onto a tab row) unpins it.
  const collisionDetection = useCallback<CollisionDetection>((args) => {
    const activeId = String(args.active.id);
    const isDraggingTabItem = activeId.startsWith("tab:");
    const isDraggingFavItem = activeId.startsWith("fav:");

    const pickPreferred = (hits: ReturnType<CollisionDetection>) => {
      if (hits.length === 0) return null;
      if (isDraggingTabItem) {
        const favHit = hits.find((c) => c.id === "drop:favorites" || String(c.id).startsWith("fav:"));
        if (favHit) return [favHit];
        const folderHit = hits.find((c) => String(c.id).startsWith("folder:"));
        if (folderHit) return [folderHit];
        const tabHit = hits.find((c) => String(c.id).startsWith("tab:"));
        if (tabHit) return [tabHit];
        return hits;
      }
      if (isDraggingFavItem) {
        const openHit = hits.find(
          (c) => c.id === "drop:open-tabs" || String(c.id).startsWith("tab:"),
        );
        if (openHit) return [openHit];
        const folderHit = hits.find((c) => String(c.id).startsWith("folder:"));
        if (folderHit) return [folderHit];
        const favHit = hits.find((c) => String(c.id).startsWith("fav:") && String(c.id) !== activeId);
        if (favHit) return [favHit];
        return hits;
      }
      return hits;
    };

    const pointerPick = pickPreferred(pointerWithin(args));
    if (pointerPick) return pointerPick;
    const rectPick = pickPreferred(rectIntersection(args));
    if (rectPick) return rectPick;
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
    if (fav.tabId) {
      const byExactId =
        roomTabs.find((t) => t.id === fav.tabId) ??
        tabs.find((t) => t.id === fav.tabId);
      if (byExactId) return byExactId;
    }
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
      setDraggingFavorite(null);
      setDraggingTab(verticalTabs.find((t) => t.key === key) ?? null);
    } else if (activeId.startsWith("fav:")) {
      const favId = activeId.slice(4);
      setDraggingTab(null);
      setDraggingFavorite(favorites.find((f) => f.id === favId) ?? null);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setDraggingTab(null);
    setDraggingFavorite(null);
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);

    if (activeId.startsWith("fav:")) {
      const favId = activeId.slice(4);
      const draggedFav = favorites.find((f) => f.id === favId);
      if (!draggedFav) return;

      if (overId === "drop:open-tabs" || overId.startsWith("tab:")) {
        unpinFavorite(favId, activeRoom);
        return;
      }

      if (overId.startsWith("folder:")) {
        const folderId = overId.slice(7);
        const live = findFavoriteLiveTab(draggedFav);
        addTabToFolder(
          folderId,
          {
            url: live?.url || draggedFav.url,
            title: live?.title?.trim() || draggedFav.title,
            tabId: live?.id ?? draggedFav.tabId,
            faviconUrl: draggedFav.faviconUrl,
          },
          activeRoom,
        );
        unpinFavorite(favId, activeRoom);
        return;
      }

      if (overId.startsWith("fav:") && activeId !== overId) {
        const oldIdx = favorites.findIndex((f) => `fav:${f.id}` === activeId);
        const newIdx = favorites.findIndex((f) => `fav:${f.id}` === overId);
        if (oldIdx >= 0 && newIdx >= 0) {
          const next = arrayMove(favorites, oldIdx, newIdx);
          reorderFavorites(next.map((f) => f.id), activeRoom);
        }
      }
      return;
    }

    if (activeId.startsWith("tab:")) {
      const key = activeId.slice(4);
      const dragged = verticalTabs.find((t) => t.key === key);
      if (!dragged) return;

      if (overId === "drop:favorites" || overId.startsWith("fav:")) {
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
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        onDragStart={handleDragStart}
        onDragCancel={() => {
          setDraggingTab(null);
          setDraggingFavorite(null);
        }}
        onDragEnd={handleDragEnd}
      >
        {/* Pinned Favorites Tile Grid (Arc / Ardia style) */}
        <div
          ref={setFavDropRef}
          className={cn(
            "rounded-xl p-1.5 transition-all",
            isFavOver && draggingTab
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
              <SortableContext
                items={favorites.map((f) => `fav:${f.id}`)}
                strategy={rectSortingStrategy}
              >
                <div className="flex flex-wrap gap-2">
                  {favorites.map((fav) => (
                    <SortableFavoriteTile
                      key={fav.id}
                      fav={fav}
                      live={findFavoriteLiveTab(fav)}
                      onOpen={() => void openOrActivateItem(fav, { isFavorite: true })}
                      onCloseLive={(tabId) =>
                        void closeBrowserTab(tabId, { room: activeRoom, url: fav.url })
                      }
                      onUnpin={() => unpinFavorite(fav.id, activeRoom)}
                    />
                  ))}
                </div>
              </SortableContext>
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
        <div
          ref={setOpenTabsDropRef}
          className={cn(
            "border-t border-border/60 pt-1.5 flex-1 min-h-0 flex flex-col rounded-xl transition-all",
            draggingFavorite &&
              (isOpenTabsOver
                ? "bg-primary/10 ring-2 ring-primary/45 p-1"
                : "bg-primary/5 ring-1 ring-dashed ring-primary/35 p-1"),
          )}
        >
          {draggingFavorite && (
            <div
              className={cn(
                "mb-1.5 rounded-lg border border-dashed px-2 py-1.5 text-center text-[10px] font-medium transition-colors",
                isOpenTabsOver
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border/70 text-muted-foreground",
              )}
            >
              Drop here to unpin
            </div>
          )}
          <div className="mb-1 flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                const targetUrl = getDefaultNewTabUrl();
                setAppMode("browse");
                void openTabInRoom(targetUrl, activeRoom).then((created) => {
                  if (created) syncBrowseUrl(created.url && created.url !== "about:blank" ? created.url : targetUrl);
                  notifyBrowserTabsChanged();
                  window.dispatchEvent(new CustomEvent("cabinet:focus-browser-address"));
                });
              }}
              className="flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground transition-colors"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span>New Tab</span>
            </button>
            {(sessionSettings?.enabled === true ||
              sessionSnapshots.length > 0 ||
              Boolean(sessionsCorrupted)) && (
              <button
                type="button"
                onClick={() => setSessionsDialogOpen(true)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-[11px] text-muted-foreground hover:bg-accent/70 hover:text-foreground transition-colors"
                title="Research session snapshots"
                aria-label="Research session snapshots"
              >
                <Archive className="h-3 w-3 shrink-0" />
                <span>Sessions</span>
              </button>
            )}
          </div>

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
                      void closeBrowserTab(item.liveTab.id, { room: activeRoom, url: item.url });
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
                  onTakeoverAgent={(runId) => {
                    void takeoverAutomationRun(runId, "user_takeover");
                  }}
                  onStopAgent={(runId) => {
                    void stopAutomationRun(runId, "user_stop");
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
                        void closeBrowserTab(other.liveTab.id, { room: activeRoom, url: other.url });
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
          ) : draggingFavorite ? (
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-border bg-popover/95 p-2 shadow-lg">
              <SiteFavicon url={draggingFavorite.url} faviconUrl={draggingFavorite.faviconUrl} size="md" />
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
      <SessionSnapshotsDialog
        open={sessionsDialogOpen}
        onOpenChange={setSessionsDialogOpen}
        room={activeRoom}
        onRestored={() => {
          setAppMode("browse");
          notifyBrowserTabsChanged();
        }}
      />
    </div>
  );
}
