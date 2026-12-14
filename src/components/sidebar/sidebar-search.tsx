"use client";

import { useCallback, useEffect, useRef, useState, useId, type ReactNode } from "react";
import { Search, X, FileText, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTreeStore } from "@/stores/tree-store";
import { useEditorStore } from "@/stores/editor-store";
import { useAppStore } from "@/stores/app-store";
import { useLocale } from "@/i18n/use-locale";
import { useStore } from "zustand";
import { createSidebarSearch } from "@/lib/search/sidebar-search";
import type { PageHit } from "@/stores/search-store";

const EMPTY_HITS: PageHit[] = [];

/**
 * Filter-as-you-type search for the Data drawer. Renders a compact input
 * above the file list; while a query is active it replaces `children` (the
 * tree) with inline results, so nothing overlays inside the ScrollArea.
 */
export function SidebarSearch({ children }: { children: ReactNode }) {
  const { t } = useLocale();
  const focusPath = useTreeStore((s) => s.focusPath);
  const loadPage = useEditorStore((s) => s.loadPage);
  // Scope the search to the active room (PRD §10.1) — the first segment of
  // the section's cabinet path. The server also fails closed if this is
  // empty, but passing it keeps the common case correct and explicit.
  const sectionCabinetPath = useAppStore((s) => s.section.cabinetPath);
  const activeRoom = (sectionCabinetPath || "").split("/")[0];

  const [controller] = useState(() => createSidebarSearch());
  const state = useStore(controller);
  const { query, activeIndex } = state;
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const trimmed = query.trim();
  const searching = trimmed.length > 0;
  // Hide the prior room on the first render, before effects have run.
  const current = state.room === activeRoom;
  const hits = current ? state.hits : EMPTY_HITS;
  const loading = searching && (!current || state.status === "pending");
  const failed = current && state.status === "error";

  useEffect(() => {
    controller.getState().search(controller.getState().query, activeRoom);
    return () => controller.getState().dispose();
  }, [controller, activeRoom]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-result-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, hits]);

  const clear = useCallback(() => controller.getState().search("", activeRoom), [controller, activeRoom]);
  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => controller.getState().search(event.target.value, activeRoom);
  const setActiveIndex = controller.getState().setActiveIndex;

  const openHit = useCallback(
    (hit: PageHit) => {
      const latest = controller.getState();
      const room = (useAppStore.getState().section.cabinetPath || "").split("/")[0];
      if (latest.room !== room || latest.status !== "ready" || !latest.hits.includes(hit)) return;
      // focusPath (not selectPage) expands ancestor folders and bumps
      // focusTick so the tree row scrolls itself into view — same reveal
      // the Cmd+K palette path relies on.
      focusPath(hit.path);
      void loadPage(hit.path);
      const appState = useAppStore.getState();
      if (appState.appMode === "browse") {
        appState.setAppMode("edit");
      }
      if (appState.section.type !== "page") {
        appState.setSection(
          appState.section.cabinetPath
            ? { type: "page", cabinetPath: appState.section.cabinetPath }
            : { type: "page" }
        );
      }
      clear();
      inputRef.current?.blur();
    },
    [controller, focusPath, loadPage, clear]
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (trimmed) clear();
        else inputRef.current?.blur();
        return;
      }
      if (hits.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex(activeIndex + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex(activeIndex - 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const hit = hits[activeIndex] ?? hits[0];
        if (hit) openHit(hit);
      }
    },
    [hits, activeIndex, trimmed, clear, openHit, setActiveIndex]
  );

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="relative mx-[15px] mb-1">
        <Search className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/50" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={searching}
          aria-controls={listId}
          aria-activedescendant={hits[activeIndex] ? `${listId}-${activeIndex}` : undefined}
          value={query}
          onChange={handleChange}
          onKeyDown={onKeyDown}
          aria-label={t("sidebar:search")}
          placeholder={t("sidebar:searchPlaceholder")}
          className="h-7 w-full rounded-md border-0 bg-foreground/[0.04] ring-1 ring-border/60 ps-7 pe-7 text-[12px] text-foreground placeholder:text-muted-foreground/60 outline-none transition-colors focus:bg-foreground/[0.06] focus:ring-primary/50"
        />
        {loading ? (
          <Loader2 className="pointer-events-none absolute end-2 top-1/2 size-3.5 -translate-y-1/2 animate-spin text-muted-foreground/50" />
        ) : query ? (
          <button
            type="button"
            aria-label={t("search:clearQuery")}
            onClick={() => {
              clear();
              inputRef.current?.focus();
            }}
            className="absolute end-1 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground/50 hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>

      {searching ? (
        <div className="flex flex-1 flex-col pt-0.5">
          <p role="status" aria-live="polite" className={hits.length ? "sr-only" : "px-3 py-2 text-[11px] text-muted-foreground"}>
            {loading ? t("sidebar:searchSearching") : failed ? t("sidebar:searchFailed") : hits.length ? t("sidebar:searchResultCount", { count: hits.length }) : t("sidebar:searchNoResults", { query: trimmed })}
          </p>
          {failed && <button type="button" className="mx-3 text-start text-xs underline focus-visible:outline" onClick={() => controller.getState().search(query, activeRoom)}>{t("csvViewer:retry")}</button>}
          <div ref={listRef} id={listId} role="listbox" aria-label={t("sidebar:search")} aria-busy={loading}>
          {hits.map((hit, i) => (
              <button
                key={hit.id}
                type="button"
                role="option"
                id={`${listId}-${i}`}
                data-result-index={i}
                aria-selected={i === activeIndex}
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => openHit(hit)}
                onMouseEnter={() => setActiveIndex(i)}
                style={{
                  animationDelay: `${Math.min(i, 12) * 18}ms`,
                  animationFillMode: "backwards",
                }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1 text-start focus-visible:outline text-[12px] text-foreground/75 transition-colors",
                  "animate-in fade-in slide-in-from-top-1 duration-200 ease-out",
                  i === activeIndex
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-foreground/[0.03] hover:text-foreground"
                )}
              >
                <span className="shrink-0 text-[13px] leading-none">
                  {hit.icon || (
                    <FileText className="size-3.5 text-muted-foreground/60" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{hit.title}</span>
                  {hit.path !== hit.title && (
                    <span className="block truncate text-[10px] text-muted-foreground/60">
                      {hit.path}
                    </span>
                  )}
                </span>
                {hit.matchCount > 0 && (
                  <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/40">
                    {hit.matchCount}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      ) : (
        children
      )}
    </div>
  );
}
