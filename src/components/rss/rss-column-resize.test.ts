import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RSS_COLUMN_WIDTHS,
  RSS_COLUMN_BOUNDS,
  RSS_DIVIDERS_WIDTH,
  RSS_MIN_ARTICLE_WIDTH,
  computeKeyboardColumnWidths,
  computeMaxColumnWidth,
  computePointerColumnWidths,
  resolveRssColumnWidths,
  safeReadRssColumnWidths,
  safeWriteRssColumnWidths,
} from "./rss-column-resize";

test("resolveRssColumnWidths clamps bounds and preserves minimum reader width", () => {
  assert.deepEqual(
    resolveRssColumnWidths({ feeds: 50, articles: 999 }, 0),
    { feeds: RSS_COLUMN_BOUNDS.feeds.min, articles: RSS_COLUMN_BOUNDS.articles.max }
  );

  // Plenty of space: keeps preferred widths intact.
  assert.deepEqual(
    resolveRssColumnWidths({ feeds: 240, articles: 360 }, 1100),
    { feeds: 240, articles: 360 }
  );

  // Tight container: trims slack proportionally while leaving at least RSS_MIN_ARTICLE_WIDTH.
  const tight = resolveRssColumnWidths({ feeds: 360, articles: 520 }, 800);
  assert.ok(tight.feeds >= RSS_COLUMN_BOUNDS.feeds.min);
  assert.ok(tight.articles >= RSS_COLUMN_BOUNDS.articles.min);
  assert.ok(
    800 - RSS_DIVIDERS_WIDTH - tight.feeds - tight.articles >= RSS_MIN_ARTICLE_WIDTH,
    `expected at least ${RSS_MIN_ARTICLE_WIDTH}px for reader, got ${800 - RSS_DIVIDERS_WIDTH - tight.feeds - tight.articles}`
  );

  // Very narrow desktop pane: scales below minimums rather than overflowing.
  const cramped = resolveRssColumnWidths({ feeds: 200, articles: 300 }, 420);
  assert.ok(cramped.feeds + cramped.articles < 420 - RSS_DIVIDERS_WIDTH);
});

test("computePointerColumnWidths resizes feeds and articles in LTR and RTL", () => {
  const start = { feeds: 176, articles: 288 };

  // Dragging feeds divider right in LTR widens feeds, leaving articles unchanged.
  assert.deepEqual(
    computePointerColumnWidths("feeds", start, 200, 260, false, 1100),
    { feeds: 236, articles: 288 }
  );

  // Dragging feeds divider left in RTL widens feeds.
  assert.deepEqual(
    computePointerColumnWidths("feeds", start, 200, 140, true, 1100),
    { feeds: 236, articles: 288 }
  );

  // Dragging articles divider right in LTR widens articles without moving feeds.
  assert.deepEqual(
    computePointerColumnWidths("articles", start, 500, 620, false, 1100),
    { feeds: 176, articles: 408 }
  );

  // Dragging articles divider left in RTL widens articles.
  assert.deepEqual(
    computePointerColumnWidths("articles", start, 500, 380, true, 1100),
    { feeds: 176, articles: 408 }
  );

  // Dragging feeds divider far right in a tight container compresses articles down to min
  // while keeping reader at >= RSS_MIN_ARTICLE_WIDTH.
  const pushed = computePointerColumnWidths("feeds", { feeds: 176, articles: 300 }, 100, 400, false, 700);
  const budget = 700 - RSS_DIVIDERS_WIDTH - RSS_MIN_ARTICLE_WIDTH;
  assert.equal(pushed.feeds + pushed.articles, budget);
  assert.equal(pushed.articles, RSS_COLUMN_BOUNDS.articles.min);

  // Dragging articles divider cannot crush the reader pane below RSS_MIN_ARTICLE_WIDTH.
  const clampedArticles = computePointerColumnWidths("articles", { feeds: 200, articles: 288 }, 500, 900, false, 760);
  assert.equal(clampedArticles.feeds, 200);
  assert.equal(clampedArticles.articles, 760 - RSS_DIVIDERS_WIDTH - RSS_MIN_ARTICLE_WIDTH - 200);
  assert.equal(
    computeMaxColumnWidth("articles", { feeds: 200, articles: 288 }, 760),
    clampedArticles.articles
  );
});

test("computeKeyboardColumnWidths handles Arrow, Shift+Arrow, Home, End, and Enter", () => {
  const start = { feeds: 200, articles: 300 };

  assert.deepEqual(
    computeKeyboardColumnWidths("feeds", start, "ArrowRight", false, false, 1200),
    { feeds: 224, articles: 300 }
  );
  assert.deepEqual(
    computeKeyboardColumnWidths("feeds", start, "ArrowLeft", true, false, 1200),
    { feeds: 152, articles: 300 }
  );
  // RTL mirrors arrow keys.
  assert.deepEqual(
    computeKeyboardColumnWidths("articles", start, "ArrowLeft", false, true, 1200),
    { feeds: 200, articles: 324 }
  );
  assert.deepEqual(
    computeKeyboardColumnWidths("feeds", start, "Home", false, false, 1200),
    { feeds: RSS_COLUMN_BOUNDS.feeds.min, articles: 300 }
  );
  assert.deepEqual(
    computeKeyboardColumnWidths("feeds", start, "End", false, false, 1200),
    { feeds: RSS_COLUMN_BOUNDS.feeds.max, articles: 300 }
  );
  assert.deepEqual(
    computeKeyboardColumnWidths("feeds", { feeds: 320, articles: 350 }, "Enter", false, false, 1200),
    { feeds: RSS_COLUMN_BOUNDS.feeds.defaultWidth, articles: 350 }
  );
  assert.equal(
    computeKeyboardColumnWidths("feeds", start, "Escape", false, false, 1200),
    null
  );
});

test("safeReadRssColumnWidths and safeWriteRssColumnWidths tolerate invalid or throwing storage", () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };

  assert.deepEqual(safeReadRssColumnWidths(storage), DEFAULT_RSS_COLUMN_WIDTHS);

  safeWriteRssColumnWidths(storage, { feeds: 260, articles: 410 });
  assert.deepEqual(safeReadRssColumnWidths(storage), { feeds: 260, articles: 410 });

  // Corrupt JSON falls back to defaults.
  storage.setItem("cabinet.rss.column-widths", "{not-json");
  assert.deepEqual(safeReadRssColumnWidths(storage), DEFAULT_RSS_COLUMN_WIDTHS);

  // Out-of-bounds values are clamped.
  storage.setItem("cabinet.rss.column-widths", JSON.stringify({ feeds: 10, articles: 5000 }));
  assert.deepEqual(safeReadRssColumnWidths(storage), {
    feeds: RSS_COLUMN_BOUNDS.feeds.min,
    articles: RSS_COLUMN_BOUNDS.articles.max,
  });

  // Throwing storage does not throw.
  const broken = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.deepEqual(safeReadRssColumnWidths(broken), DEFAULT_RSS_COLUMN_WIDTHS);
  assert.doesNotThrow(() => safeWriteRssColumnWidths(broken, { feeds: 200, articles: 300 }));
});
