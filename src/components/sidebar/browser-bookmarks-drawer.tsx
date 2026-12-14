"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  Pin,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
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
import { useAppStore } from "@/stores/app-store";
import { useBrowserStore } from "@/stores/browser-store";
import {
  filterBookmarkNodes,
  normalizeBookmarkNodes,
  type BookmarkNode,
  type BookmarkUrlNode,
} from "@/lib/browser/bookmarks-types";
import { displayDomainFor } from "@/lib/browser/sidecar-client";
import { SiteFavicon } from "./site-favicon";

export function BrowserBookmarksDrawer() {
  const activeRoom = useBrowserStore((s) => s.activeRoom);
  const bookmarks = useBrowserStore((s) => s.bookmarksByRoom[s.activeRoom]);
  const loadBookmarks = useBrowserStore((s) => s.loadBookmarks);
  const createBookmarkFolder = useBrowserStore((s) => s.createBookmarkFolder);
  const deleteBookmark = useBrowserStore((s) => s.deleteBookmark);
  const markBookmarkUsed = useBrowserStore((s) => s.markBookmarkUsed);
  const openTabInRoom = useBrowserStore((s) => s.openTabInRoom);
  const pinFavorite = useBrowserStore((s) => s.pinFavorite);
  const setBookmarkDialogRequest = useBrowserStore((s) => s.setBookmarkDialogRequest);

  const setAppMode = useAppStore((s) => s.setAppMode);
  const syncBrowseUrl = useAppStore((s) => s.syncBrowseUrl);

  const [query, setQuery] = useState("");
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [newFolderOpen, setNewFolderOpen] = useState<{ parentId: string } | null>(null);
  const [newFolderName, setNewFolderName] = useState("");

  useEffect(() => {
    if (!bookmarks) {
      void loadBookmarks(activeRoom);
    }
  }, [activeRoom, bookmarks, loadBookmarks]);

  useEffect(() => {
    const onAddBookmark = () => {
      setAppMode("browse");
      setBookmarkDialogRequest({ kind: "add" });
    };
    const onNewBookmarkFolder = () => {
      setNewFolderName("");
      setNewFolderOpen({ parentId: bookmarks?.roots.bookmark_bar.id ?? "1" });
    };
    window.addEventListener("cabinet:browser-add-bookmark", onAddBookmark);
    window.addEventListener("cabinet:browser-new-bookmark-folder", onNewBookmarkFolder);
    return () => {
      window.removeEventListener("cabinet:browser-add-bookmark", onAddBookmark);
      window.removeEventListener("cabinet:browser-new-bookmark-folder", onNewBookmarkFolder);
    };
  }, [bookmarks?.roots.bookmark_bar.id, setAppMode, setBookmarkDialogRequest]);

  const toggleFolder = (id: string) => {
    setCollapsedFolders((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const openBookmark = (node: BookmarkUrlNode, newTab: boolean) => {
    void markBookmarkUsed(node.id, activeRoom);
    if (newTab) {
      setAppMode("browse");
      void openTabInRoom(node.url, activeRoom).then((tab) => {
        if (tab) {
          syncBrowseUrl(tab.url && tab.url !== "about:blank" ? tab.url : node.url);
          window.dispatchEvent(new CustomEvent("cabinet:browser-tabs-changed"));
        } else {
          setAppMode("browse", node.url);
        }
      });
      return;
    }
    setAppMode("browse", node.url);
  };

  const rootSections = useMemo(() => {
    if (!bookmarks) return [];
    const barChildren = filterBookmarkNodes(bookmarks.roots.bookmark_bar.children, query);
    const otherChildren = filterBookmarkNodes(bookmarks.roots.other.children, query);
    return [
      {
        id: bookmarks.roots.bookmark_bar.id,
        name: bookmarks.roots.bookmark_bar.name || "Bookmarks",
        children: barChildren,
      },
      ...(otherChildren.length > 0 || !query
        ? [
            {
              id: bookmarks.roots.other.id,
              name: bookmarks.roots.other.name || "Other Bookmarks",
              children: otherChildren,
            },
          ]
        : []),
    ];
  }, [bookmarks, query]);

  const totalCount = useMemo(() => {
    if (!bookmarks) return 0;
    const countNodes = (nodes: BookmarkNode[]): number =>
      nodes.reduce(
        (acc, n) => acc + (n.type === "url" ? 1 : countNodes(n.children)),
        0,
      );
    return (
      countNodes(bookmarks.roots.bookmark_bar.children) +
      countNodes(bookmarks.roots.other.children)
    );
  }, [bookmarks]);

  const renderNodes = (nodes: BookmarkNode[], parentId: string, depth: number): ReactNode => {
    return normalizeBookmarkNodes(nodes).map((node) => {
      if (node.type === "folder") {
        const isCollapsed = query ? false : Boolean(collapsedFolders[node.id]);
        return (
          <div key={node.id}>
            <ContextMenu>
              <ContextMenuTrigger>
                <div
                  onClick={() => toggleFolder(node.id)}
                  style={{ paddingInlineStart: `${8 + depth * 12}px` }}
                  className="group flex items-center gap-1.5 rounded-md pe-2 py-1.5 text-xs text-foreground/85 hover:bg-accent/70 cursor-pointer select-none"
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  {isCollapsed ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-amber-700/80 dark:text-amber-400/80" />
                  ) : (
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-700/80 dark:text-amber-400/80" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">{node.name}</span>
                  <span className="text-[10px] text-muted-foreground/70">{node.children.length}</span>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="w-44">
                <ContextMenuItem
                  onClick={() => {
                    setAppMode("browse");
                    setBookmarkDialogRequest({ kind: "add", parentId: node.id });
                  }}
                >
                  <BookmarkPlus className="h-3.5 w-3.5 me-2" />
                  Add Bookmark Here
                </ContextMenuItem>
                <ContextMenuItem
                  onClick={() => {
                    setNewFolderName("");
                    setNewFolderOpen({ parentId: node.id });
                  }}
                >
                  <FolderPlus className="h-3.5 w-3.5 me-2" />
                  New Subfolder
                </ContextMenuItem>
                <ContextMenuItem
                  onClick={() => {
                    setAppMode("browse");
                    setBookmarkDialogRequest({ kind: "edit", node, parentId });
                  }}
                >
                  <Pencil className="h-3.5 w-3.5 me-2" />
                  Rename Folder
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem
                  onClick={() => void deleteBookmark(node.id, activeRoom)}
                  className="text-destructive focus:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5 me-2" />
                  Delete Folder
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
            {!isCollapsed && node.children.length > 0 && renderNodes(node.children, node.id, depth + 1)}
          </div>
        );
      }

      return (
        <ContextMenu key={node.id}>
          <ContextMenuTrigger>
            <div
              onClick={(e) => openBookmark(node, e.metaKey || e.ctrlKey)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  openBookmark(node, true);
                }
              }}
              style={{ paddingInlineStart: `${12 + depth * 12}px` }}
              title={`${node.name}\n${node.url}`}
              className="group flex items-center gap-2 rounded-md pe-1.5 py-1.5 text-xs text-foreground/85 hover:bg-accent/70 cursor-pointer select-none"
            >
              <SiteFavicon url={node.url} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="truncate leading-tight">{node.name || displayDomainFor(node.url)}</div>
                {node.tags?.length > 0 && (
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {node.tags.slice(0, 3).map((tag) => (
                      <span
                        key={tag}
                        className="rounded bg-muted px-1 py-px text-[9px] text-muted-foreground"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setAppMode("browse");
                  setBookmarkDialogRequest({ kind: "edit", node, parentId });
                }}
                className="hidden h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground group-hover:inline-flex"
                title="Edit bookmark"
                aria-label="Edit bookmark"
              >
                <Pencil className="h-3 w-3" />
              </button>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-48">
            <ContextMenuItem onClick={() => openBookmark(node, false)}>
              Open
            </ContextMenuItem>
            <ContextMenuItem onClick={() => openBookmark(node, true)}>
              <ExternalLink className="h-3.5 w-3.5 me-2" />
              Open in New Tab
            </ContextMenuItem>
            <ContextMenuItem
              onClick={() => pinFavorite({ url: node.url, title: node.name }, activeRoom)}
            >
              <Pin className="h-3.5 w-3.5 me-2" />
              Pin to Favorites
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              onClick={() => {
                setAppMode("browse");
                setBookmarkDialogRequest({ kind: "edit", node, parentId });
              }}
            >
              <Pencil className="h-3.5 w-3.5 me-2" />
              Edit Bookmark
            </ContextMenuItem>
            <ContextMenuItem
              onClick={() => void deleteBookmark(node.id, activeRoom)}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5 me-2" />
              Delete Bookmark
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      );
    });
  };

  return (
    <div className="flex flex-1 min-h-0 flex-col gap-2 px-1.5 pt-2 pb-1 animate-in fade-in slide-in-from-top-1 duration-200 ease-out">
      {/* Search & quick actions */}
      <div className="flex items-center gap-1 px-0.5">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute start-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/70" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter or #tag..."
            className="h-7 w-full rounded-md border border-border/70 bg-background/80 ps-7 pe-6 text-xs text-foreground outline-none focus:ring-1 focus:ring-ring"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              aria-label="Clear filter"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            setNewFolderName("");
            setNewFolderOpen({ parentId: bookmarks?.roots.bookmark_bar.id ?? "1" });
          }}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground"
          title="New bookmark folder"
          aria-label="New bookmark folder"
        >
          <FolderPlus className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Folder tree */}
      <div className="space-y-2">
        {rootSections.map((sec) => {
          const isCollapsed = query ? false : Boolean(collapsedFolders[sec.id]);
          return (
            <div key={sec.id} className="space-y-0.5">
              <button
                type="button"
                onClick={() => toggleFolder(sec.id)}
                className="flex w-full items-center gap-1.5 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/75 hover:text-foreground"
              >
                {isCollapsed ? (
                  <ChevronRight className="h-3 w-3 shrink-0" />
                ) : (
                  <ChevronDown className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">{sec.name}</span>
              </button>
              {!isCollapsed &&
                (sec.children.length > 0 ? (
                  renderNodes(sec.children, sec.id, 0)
                ) : (
                  <div className="px-3 py-1 text-[11px] text-muted-foreground/65 italic">
                    {query ? "No matches" : "Empty"}
                  </div>
                ))}
            </div>
          );
        })}

        {totalCount === 0 && !query && (
          <div className="px-2 py-4 text-center text-xs text-muted-foreground/75">
            No bookmarks saved in this room yet. Use the bookmark icon in the browser toolbar to save pages.
          </div>
        )}
      </div>

      <Dialog
        open={newFolderOpen !== null}
        onOpenChange={(open) => !open && setNewFolderOpen(null)}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>New Bookmark Folder</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="Folder name"
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              if (!newFolderOpen) return;
              void createBookmarkFolder(
                newFolderName.trim() || "New Folder",
                newFolderOpen.parentId,
                activeRoom,
              );
              setNewFolderOpen(null);
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewFolderOpen(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (!newFolderOpen) return;
                void createBookmarkFolder(
                  newFolderName.trim() || "New Folder",
                  newFolderOpen.parentId,
                  activeRoom,
                );
                setNewFolderOpen(null);
              }}
            >
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
