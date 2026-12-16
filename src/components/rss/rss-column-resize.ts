"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";

export type RssColumnKey = "feeds" | "articles";

export interface RssColumnWidths {
  feeds: number;
  articles: number;
}

export interface RssColumnBound {
  min: number;
  max: number;
  defaultWidth: number;
}

export const RSS_COLUMNS_STORAGE_KEY = "cabinet.rss.column-widths";
export const RSS_MIN_ARTICLE_WIDTH = 240;
export const RSS_DIVIDERS_WIDTH = 2;

export const RSS_COLUMN_BOUNDS: Record<RssColumnKey, RssColumnBound> = {
  feeds: { min: 120, max: 420, defaultWidth: 176 },
  articles: { min: 180, max: 640, defaultWidth: 288 },
};

export const DEFAULT_RSS_COLUMN_WIDTHS: RssColumnWidths = {
  feeds: RSS_COLUMN_BOUNDS.feeds.defaultWidth,
  articles: RSS_COLUMN_BOUNDS.articles.defaultWidth,
};

export function clampColumnWidth(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const upper = Math.max(min, max);
  return Math.min(upper, Math.max(min, Math.round(value)));
}

function getCombinedBudget(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return Infinity;
  const available = Math.max(0, containerWidth - RSS_DIVIDERS_WIDTH);
  const minCombined =
    RSS_COLUMN_BOUNDS.feeds.min +
    RSS_COLUMN_BOUNDS.articles.min +
    RSS_MIN_ARTICLE_WIDTH;
  if (available >= minCombined) {
    return available - RSS_MIN_ARTICLE_WIDTH;
  }
  return Math.max(0, Math.floor(available * 0.65));
}

/**
 * Resolves effective desktop column widths so the feeds and articles panes stay
 * within their bounds and always leave room for the article reader pane.
 */
export function resolveRssColumnWidths(
  preferred: RssColumnWidths,
  containerWidth: number
): RssColumnWidths {
  const feeds = clampColumnWidth(
    preferred.feeds,
    RSS_COLUMN_BOUNDS.feeds.min,
    RSS_COLUMN_BOUNDS.feeds.max
  );
  const articles = clampColumnWidth(
    preferred.articles,
    RSS_COLUMN_BOUNDS.articles.min,
    RSS_COLUMN_BOUNDS.articles.max
  );

  const budget = getCombinedBudget(containerWidth);
  if (!Number.isFinite(budget) || feeds + articles <= budget) {
    return { feeds, articles };
  }

  const minSum = RSS_COLUMN_BOUNDS.feeds.min + RSS_COLUMN_BOUNDS.articles.min;
  if (budget <= minSum) {
    const ratio = feeds + articles > 0 ? feeds / (feeds + articles) : 0.4;
    const nextFeeds = Math.round(budget * ratio);
    return {
      feeds: nextFeeds,
      articles: Math.max(0, budget - nextFeeds),
    };
  }

  const excess = feeds + articles - budget;
  const feedsSlack = feeds - RSS_COLUMN_BOUNDS.feeds.min;
  const articlesSlack = articles - RSS_COLUMN_BOUNDS.articles.min;
  const totalSlack = feedsSlack + articlesSlack;
  if (totalSlack <= 0) {
    return {
      feeds: RSS_COLUMN_BOUNDS.feeds.min,
      articles: RSS_COLUMN_BOUNDS.articles.min,
    };
  }

  const feedsTrim = Math.min(
    feedsSlack,
    Math.round((excess * feedsSlack) / totalSlack)
  );
  const articlesTrim = Math.min(articlesSlack, excess - feedsTrim);
  const remaining = excess - feedsTrim - articlesTrim;

  return {
    feeds: feeds - feedsTrim - Math.min(feedsSlack - feedsTrim, remaining),
    articles: articles - articlesTrim,
  };
}

export function computeMaxColumnWidth(
  column: RssColumnKey,
  currentWidths: RssColumnWidths,
  containerWidth: number
): number {
  const bound = RSS_COLUMN_BOUNDS[column];
  const budget = getCombinedBudget(containerWidth);
  if (!Number.isFinite(budget)) return bound.max;
  if (column === "feeds") {
    const minArticles = Math.min(
      RSS_COLUMN_BOUNDS.articles.min,
      Math.floor(budget * 0.5)
    );
    return clampColumnWidth(budget - minArticles, bound.min, bound.max);
  }
  const availableForArticles = Math.max(0, budget - currentWidths.feeds);
  return clampColumnWidth(availableForArticles, bound.min, bound.max);
}

/**
 * Computes next column widths when dragging one of the two vertical dividers.
 * Dragging toward the inline-end widens the column to the inline-start of the
 * divider; RTL mirrors the screen-space pointer delta.
 */
export function computePointerColumnWidths(
  column: RssColumnKey,
  startWidths: RssColumnWidths,
  startX: number,
  clientX: number,
  rtl: boolean,
  containerWidth: number
): RssColumnWidths {
  const delta = clientX - startX;
  const signedDelta = rtl ? -delta : delta;
  const budget = getCombinedBudget(containerWidth);

  if (column === "feeds") {
    const minArticles = Number.isFinite(budget)
      ? Math.min(RSS_COLUMN_BOUNDS.articles.min, Math.floor(budget * 0.5))
      : RSS_COLUMN_BOUNDS.articles.min;
    const minFeeds = Number.isFinite(budget)
      ? Math.min(RSS_COLUMN_BOUNDS.feeds.min, Math.floor(budget * 0.5))
      : RSS_COLUMN_BOUNDS.feeds.min;
    const maxFeeds = Number.isFinite(budget)
      ? Math.min(RSS_COLUMN_BOUNDS.feeds.max, Math.max(minFeeds, budget - minArticles))
      : RSS_COLUMN_BOUNDS.feeds.max;
    const nextFeeds = clampColumnWidth(startWidths.feeds + signedDelta, minFeeds, maxFeeds);
    const nextArticles =
      Number.isFinite(budget) && nextFeeds + startWidths.articles > budget
        ? clampColumnWidth(budget - nextFeeds, minArticles, startWidths.articles)
        : startWidths.articles;
    return { feeds: nextFeeds, articles: nextArticles };
  }

  const minArticles = Number.isFinite(budget)
    ? Math.min(RSS_COLUMN_BOUNDS.articles.min, Math.max(0, budget - startWidths.feeds))
    : RSS_COLUMN_BOUNDS.articles.min;
  const maxArticles = Number.isFinite(budget)
    ? Math.min(
        RSS_COLUMN_BOUNDS.articles.max,
        Math.max(minArticles, budget - startWidths.feeds)
      )
    : RSS_COLUMN_BOUNDS.articles.max;
  const nextArticles = clampColumnWidth(
    startWidths.articles + signedDelta,
    minArticles,
    maxArticles
  );
  return { feeds: startWidths.feeds, articles: nextArticles };
}

/**
 * Keyboard resize handler for the RSS vertical separators.
 * Returns the next widths when the key is handled, or `null` otherwise.
 */
export function computeKeyboardColumnWidths(
  column: RssColumnKey,
  currentWidths: RssColumnWidths,
  key: string,
  shiftKey: boolean,
  rtl: boolean,
  containerWidth: number
): RssColumnWidths | null {
  const step = shiftKey ? 48 : 24;
  const bound = RSS_COLUMN_BOUNDS[column];
  switch (key) {
    case "ArrowLeft":
      return computePointerColumnWidths(
        column,
        currentWidths,
        0,
        rtl ? step : -step,
        false,
        containerWidth
      );
    case "ArrowRight":
      return computePointerColumnWidths(
        column,
        currentWidths,
        0,
        rtl ? -step : step,
        false,
        containerWidth
      );
    case "Home":
      return computePointerColumnWidths(
        column,
        currentWidths,
        0,
        bound.min - currentWidths[column],
        false,
        containerWidth
      );
    case "End":
      return computePointerColumnWidths(
        column,
        currentWidths,
        0,
        bound.max - currentWidths[column],
        false,
        containerWidth
      );
    case "Enter":
      return resolveRssColumnWidths(
        { ...currentWidths, [column]: bound.defaultWidth },
        containerWidth
      );
    default:
      return null;
  }
}

export function safeReadRssColumnWidths(
  storage: Pick<Storage, "getItem"> | null | undefined,
  key = RSS_COLUMNS_STORAGE_KEY
): RssColumnWidths {
  if (!storage) return DEFAULT_RSS_COLUMN_WIDTHS;
  try {
    const raw = storage.getItem(key);
    if (!raw) return DEFAULT_RSS_COLUMN_WIDTHS;
    const parsed = JSON.parse(raw) as Partial<RssColumnWidths> | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_RSS_COLUMN_WIDTHS;
    return {
      feeds:
        typeof parsed.feeds === "number" && Number.isFinite(parsed.feeds)
          ? clampColumnWidth(
              parsed.feeds,
              RSS_COLUMN_BOUNDS.feeds.min,
              RSS_COLUMN_BOUNDS.feeds.max
            )
          : DEFAULT_RSS_COLUMN_WIDTHS.feeds,
      articles:
        typeof parsed.articles === "number" && Number.isFinite(parsed.articles)
          ? clampColumnWidth(
              parsed.articles,
              RSS_COLUMN_BOUNDS.articles.min,
              RSS_COLUMN_BOUNDS.articles.max
            )
          : DEFAULT_RSS_COLUMN_WIDTHS.articles,
    };
  } catch {
    return DEFAULT_RSS_COLUMN_WIDTHS;
  }
}

export function safeWriteRssColumnWidths(
  storage: Pick<Storage, "setItem"> | null | undefined,
  widths: RssColumnWidths,
  key = RSS_COLUMNS_STORAGE_KEY
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(widths));
  } catch {
    // Ignore storage quota or disabled storage errors.
  }
}

interface DragState {
  column: RssColumnKey;
  startX: number;
  startWidths: RssColumnWidths;
  rtl: boolean;
}

export function useRssColumnResize(storageKey = RSS_COLUMNS_STORAGE_KEY) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [widths, setWidths] = useState<RssColumnWidths>(() =>
    safeReadRssColumnWidths(
      typeof window !== "undefined" ? window.localStorage : null,
      storageKey
    )
  );
  const [activeHandle, setActiveHandle] = useState<RssColumnKey | null>(null);

  const effectiveWidths = resolveRssColumnWidths(widths, containerWidth);
  const latestWidthsRef = useRef(widths);
  const latestEffectiveRef = useRef(effectiveWidths);
  const containerWidthRef = useRef(containerWidth);
  const dragRef = useRef<DragState | null>(null);

  useEffect(() => {
    latestWidthsRef.current = widths;
    latestEffectiveRef.current = effectiveWidths;
    containerWidthRef.current = containerWidth;
  }, [widths, effectiveWidths, containerWidth]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => {
      const next = Math.round(element.getBoundingClientRect().width);
      setContainerWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const persistWidths = useCallback(
    (next: RssColumnWidths) => {
      safeWriteRssColumnWidths(
        typeof window !== "undefined" ? window.localStorage : null,
        next,
        storageKey
      );
    },
    [storageKey]
  );

  useEffect(() => {
    function endResize() {
      if (!dragRef.current) return;
      dragRef.current = null;
      setActiveHandle(null);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      persistWidths(latestWidthsRef.current);
    }

    function handlePointerMove(event: PointerEvent) {
      const drag = dragRef.current;
      if (!drag) return;
      if (event.pointerType === "mouse" && event.buttons === 0) {
        endResize();
        return;
      }
      const measuredWidth =
        containerRef.current?.getBoundingClientRect().width ?? containerWidthRef.current;
      const next = computePointerColumnWidths(
        drag.column,
        drag.startWidths,
        drag.startX,
        event.clientX,
        drag.rtl,
        measuredWidth
      );
      latestWidthsRef.current = next;
      setWidths(next);
    }

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", endResize);
    window.addEventListener("pointercancel", endResize);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", endResize);
      window.removeEventListener("pointercancel", endResize);
      if (dragRef.current) {
        dragRef.current = null;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
    };
  }, [persistWidths]);

  const startResize = useCallback(
    (column: RssColumnKey, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic events or unsupported environments can omit pointer capture.
      }
      const measuredWidth =
        containerRef.current?.getBoundingClientRect().width ?? containerWidthRef.current;
      const startWidths = resolveRssColumnWidths(
        latestEffectiveRef.current,
        measuredWidth
      );
      dragRef.current = {
        column,
        startX: event.clientX,
        startWidths,
        rtl:
          typeof document !== "undefined" &&
          document.documentElement.dir === "rtl",
      };
      setActiveHandle(column);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    []
  );

  const resetColumn = useCallback(
    (column: RssColumnKey) => {
      const next = resolveRssColumnWidths(
        {
          ...latestWidthsRef.current,
          [column]: RSS_COLUMN_BOUNDS[column].defaultWidth,
        },
        containerWidthRef.current
      );
      latestWidthsRef.current = next;
      setWidths(next);
      persistWidths(next);
    },
    [persistWidths]
  );

  const handleResizeKeyDown = useCallback(
    (column: RssColumnKey, event: ReactKeyboardEvent<HTMLDivElement>) => {
      const rtl =
        typeof document !== "undefined" &&
        document.documentElement.dir === "rtl";
      const measuredWidth =
        containerRef.current?.getBoundingClientRect().width ?? containerWidthRef.current;
      const next = computeKeyboardColumnWidths(
        column,
        latestEffectiveRef.current,
        event.key,
        event.shiftKey,
        rtl,
        measuredWidth
      );
      if (!next) return;
      event.preventDefault();
      latestWidthsRef.current = next;
      setWidths(next);
      persistWidths(next);
    },
    [persistWidths]
  );

  const maxWidths: RssColumnWidths = {
    feeds: computeMaxColumnWidth("feeds", effectiveWidths, containerWidth),
    articles: computeMaxColumnWidth("articles", effectiveWidths, containerWidth),
  };

  return {
    containerRef,
    effectiveWidths,
    maxWidths,
    activeHandle,
    startResize,
    resetColumn,
    handleResizeKeyDown,
  };
}
