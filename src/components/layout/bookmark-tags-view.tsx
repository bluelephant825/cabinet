"use client";

import { useMemo, useState } from "react";
import { ExternalLink, Tag, X } from "lucide-react";
import type { BookmarkFile, BookmarkNode } from "@/lib/browser/bookmarks-types";

export type TagBookmarkEntry = {
  id: string;
  name: string;
  url: string;
};

export type TagCloudEntry = {
  key: string;
  label: string;
  bookmarks: TagBookmarkEntry[];
};

export function collectBookmarkTagEntries(nodes: BookmarkNode[]): TagCloudEntry[] {
  const tagsMap = new Map<string, TagCloudEntry>();
  const walk = (items: BookmarkNode[]) => {
    for (const node of items) {
      if (node.type === "folder") {
        walk(node.children);
        continue;
      }
      const bookmarkName = node.name.trim() || node.url;
      const bookmarkUrl = node.url.trim();
      if (!bookmarkUrl) continue;
      for (const rawTag of node.tags) {
        const label = rawTag.trim();
        if (!label) continue;
        const key = label.toLocaleLowerCase();
        const existing = tagsMap.get(key);
        if (!existing) {
          tagsMap.set(key, {
            key,
            label,
            bookmarks: [{ id: node.id, name: bookmarkName, url: bookmarkUrl }],
          });
          continue;
        }
        const duplicate = existing.bookmarks.some(
          (bookmark) => bookmark.url === bookmarkUrl && bookmark.name === bookmarkName,
        );
        if (!duplicate) {
          existing.bookmarks.push({ id: node.id, name: bookmarkName, url: bookmarkUrl });
        }
      }
    }
  };
  walk(nodes);
  const entries = Array.from(tagsMap.values()).map((entry) => ({
    ...entry,
    bookmarks: [...entry.bookmarks].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    ),
  }));
  return entries.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

function stringToHue(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  return 220 + (Math.abs(hash) % 40);
}

export interface BookmarkTagsViewProps {
  bookmarks: BookmarkFile | null;
  onOpenBookmark: (bookmark: TagBookmarkEntry) => void;
}

export function BookmarkTagsView({ bookmarks, onOpenBookmark }: BookmarkTagsViewProps) {
  const [selectedTagKey, setSelectedTagKey] = useState<string | null>(null);

  const entries = useMemo(() => {
    if (!bookmarks) return [];
    return collectBookmarkTagEntries([
      bookmarks.roots.bookmark_bar,
      bookmarks.roots.other,
    ]);
  }, [bookmarks]);

  const selectedEntry = useMemo(
    () => (selectedTagKey ? entries.find((entry) => entry.key === selectedTagKey) ?? null : null),
    [entries, selectedTagKey],
  );

  return (
    <div
      data-bookmark-tags-view
      className="flex h-full w-full flex-col items-center justify-start overflow-y-auto overscroll-contain bg-[#efedf7] p-6 dark:bg-zinc-900"
      style={{ borderRadius: "20px" }}
    >
      <div
        className={`flex w-full max-w-[1200px] flex-wrap gap-3.5 rounded-[28px] p-8 transition-opacity ${
          selectedEntry ? "opacity-65" : "opacity-100"
        }`}
        style={{
          background:
            "radial-gradient(circle at top left, rgba(248, 238, 255, 0.92), rgb(224, 216, 255))",
        }}
      >
        {entries.length === 0 ? (
          <div className="flex w-full items-center justify-center gap-2 py-8 text-sm text-[#464a8a]">
            <Tag className="h-4 w-4 opacity-70" />
            <span>No bookmark tags yet. Add tags when saving or editing bookmarks.</span>
          </div>
        ) : (
          entries.map((entry, idx) => {
            const hue = stringToHue(entry.label);
            const sat = idx % 3 === 2 ? 66 : 72;
            const lightness = idx % 5 === 4 ? 72 : idx % 7 === 6 ? 64 : 68;
            const selected = selectedEntry?.key === entry.key;
            return (
              <button
                key={entry.key}
                type="button"
                data-tag-key={entry.key}
                aria-pressed={selected}
                onClick={() => setSelectedTagKey(entry.key)}
                className={`relative inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-5 py-2.5 text-[0.95rem] font-medium tracking-[0.01em] text-white/95 transition-all hover:-translate-y-0.5 hover:saturate-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#6d28d9] ${
                  selected ? "border-2 border-[#6d28d9]" : "border-2 border-transparent"
                }`}
                style={{
                  background: `linear-gradient(145deg, hsla(${hue}, ${sat}%, ${lightness + 6}%, 0.92), hsla(${hue}, ${sat}%, ${lightness}%, 0.95))`,
                  boxShadow:
                    "0 2px 6px rgba(72, 76, 160, 0.18), 0 10px 18px rgba(72, 76, 160, 0.08), inset 0 1px 1px rgba(255,255,255,0.45), inset 0 -1px 1px rgba(255,255,255,0.08)",
                }}
              >
                <span>{entry.label}</span>
                <span className="text-xs opacity-75 tabular-nums">{entry.bookmarks.length}</span>
              </button>
            );
          })
        )}
      </div>

      {selectedEntry && (
        <div
          data-tag-results
          className="mt-4 w-full max-w-[1200px] rounded-[20px] bg-white/80 p-5 shadow-sm backdrop-blur-sm dark:bg-zinc-800/90"
        >
          <div className="mb-3 flex items-center justify-between gap-3 text-[0.95rem] font-medium text-[#32366e] dark:text-zinc-100">
            <span>
              {selectedEntry.label} ({selectedEntry.bookmarks.length})
            </span>
            <button
              type="button"
              onClick={() => setSelectedTagKey(null)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[#484ca0]/12 px-3.5 py-1.5 text-xs font-medium text-[#24265d] transition-colors hover:bg-[#484ca0]/20 dark:bg-white/10 dark:text-zinc-100 dark:hover:bg-white/15"
            >
              <X className="h-3.5 w-3.5" />
              Close
            </button>
          </div>
          <div className="flex flex-col gap-2">
            {selectedEntry.bookmarks.length === 0 ? (
              <div className="text-sm text-[#464a8a]/70 dark:text-zinc-400">No bookmarks</div>
            ) : (
              selectedEntry.bookmarks.map((bookmark) => (
                <a
                  key={`${bookmark.id}:${bookmark.url}`}
                  href={bookmark.url}
                  data-tag-bookmark-link
                  onClick={(event) => {
                    event.preventDefault();
                    onOpenBookmark(bookmark);
                  }}
                  title={bookmark.url}
                  className="group flex items-center justify-between gap-3 rounded-[10px] bg-white/70 px-3 py-2.5 text-start text-[0.92rem] text-[#303480] no-underline transition-colors hover:bg-white dark:bg-zinc-900/60 dark:text-indigo-200 dark:hover:bg-zinc-900"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{bookmark.name}</div>
                    <div className="truncate text-xs opacity-65">{bookmark.url}</div>
                  </div>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 opacity-40 transition-opacity group-hover:opacity-80" />
                </a>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
