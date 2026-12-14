import test from "node:test";
import assert from "node:assert/strict";
import { createMarkdownCoalescer } from "@/lib/editor/markdown-coalescer";
import { createEditorStore } from "@/stores/editor-store";
import { htmlToMarkdown } from "@/lib/markdown/to-markdown";
import { markdownToHtml } from "@/lib/markdown/to-html";

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();

  const setTimer = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { due: now + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  const clearTimer = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as typeof clearTimeout;

  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, entry] of timers) {
        if (entry.due <= target && entry.due < earliestDue) {
          earliestDue = entry.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = entry.due;
      entry.fn();
    }
    now = target;
  };

  return { setTimer, clearTimer, advance };
}

test("coalescer batches rapid keystrokes, respects maxWait, and flushes synchronously on demand", () => {
  const clock = createFakeClock();
  let flushes = 0;
  const coalescer = createMarkdownCoalescer({
    debounceMs: 180,
    maxWaitMs: 1000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onFlush: () => {
      flushes++;
    },
  });

  // 10 rapid keystrokes spaced 100ms apart (900ms total): debounce keeps pushing out,
  // zero flushes until 1000ms maxWait fires.
  for (let i = 0; i < 10; i++) {
    coalescer.schedule();
    if (i < 9) clock.advance(100);
  }
  assert.equal(flushes, 0);
  assert.equal(coalescer.isPending(), true);

  clock.advance(100); // hits 1000ms maxWait
  assert.equal(flushes, 1);
  assert.equal(coalescer.isPending(), false);

  // Explicit synchronous flush before debounce expires
  coalescer.schedule();
  clock.advance(40);
  assert.equal(flushes, 1);
  coalescer.flush();
  assert.equal(flushes, 2);
  assert.equal(coalescer.isPending(), false);

  // Advancing further does not double-flush
  clock.advance(2000);
  assert.equal(flushes, 2);
});

test("editor store synchronously flushes pending editor serialization on save and navigation", async () => {
  const writes: Array<{ path: string; content: string }> = [];
  const store = createEditorStore({
    read: async (path) => ({
      path,
      slug: path.split("/").pop() ?? path,
      assetBase: path,
      content: `initial ${path}`,
      frontmatter: {
        title: path,
        type: "page",
        created: "2026-12-14",
        modified: "2026-12-14",
        tags: [],
      },
    }),
    write: async (path, content) => {
      writes.push({ path, content });
    },
    create: async () => undefined,
    cabinet: () => "cab-1",
  });

  await store.getState().loadPage("notes/a");
  let liveEditorText = "initial notes/a";
  const unregister = store.getState().registerEditorFlush("notes/a", () => {
    store.getState().commitSerializedContent(liveEditorText);
  });

  // User types: only marks pending edit (no serialization yet)
  liveEditorText = "initial notes/a + fast edit";
  store.getState().markPendingEdit();
  assert.equal(store.getState().isDirty, true);
  assert.equal(store.getState().hasUnsavedChanges(), true);
  assert.equal(store.getState().content, "initial notes/a");

  // Navigating to page B before debounce fires must synchronously serialize and flush page A!
  await store.getState().loadPage("notes/b");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { path: "notes/a", content: "initial notes/a + fast edit" });

  unregister();
});

test("markdown round-trip preserves links, code, tables, and intentional empty page", async () => {
  const fixtures = [
    "Check [Cabinet](https://example.com) and `inline_code`.",
    "| Name | Value |\n| --- | --- |\n| Alpha | 42 |",
    "",
  ];
  for (const md of fixtures) {
    const html = await markdownToHtml(md, "notes/sample");
    const back = htmlToMarkdown(html, "notes/sample", "notes/sample");
    if (md === "") {
      assert.equal(back.trim(), "");
    } else if (md.includes("[Cabinet]")) {
      assert.ok(back.includes("[Cabinet](https://example.com)"));
      assert.ok(back.includes("`inline_code`"));
    } else if (md.includes("| Alpha |")) {
      assert.ok(back.includes("Alpha"));
      assert.ok(back.includes("42"));
    }
  }
});
