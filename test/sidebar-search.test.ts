import assert from "node:assert/strict";
import test from "node:test";
import { createSidebarSearch } from "../src/lib/search/sidebar-search";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const response = (path: string) => Response.json({ pages: [{ id: path, path, title: path }] });

test("new queries invalidate hits and Enter during the debounce gap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const search = createSidebarSearch(async () => response("work/old"));
  search.getState().search("old", "work");
  t.mock.timers.tick(160);
  await settle();
  assert.equal(search.getState().selectedHit()?.path, "work/old");
  search.getState().search("new", "work");
  assert.equal(search.getState().status, "pending");
  assert.deepEqual(search.getState().hits, []);
  assert.equal(search.getState().selectedHit(), null);
  search.getState().dispose();
});

test("room changes abort the old request immediately and ignore late completions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = deferred<Response>();
  let signal: AbortSignal | null | undefined;
  const search = createSidebarSearch(async (_url, init) => { signal = init?.signal; return old.promise; });
  search.getState().search("word", "work");
  t.mock.timers.tick(160);
  search.getState().search("word", "personal");
  assert.equal(signal?.aborted, true);
  old.resolve(response("work/private"));
  await settle();
  assert.deepEqual(search.getState().hits, []);
  assert.equal(search.getState().selectedHit(), null);
  search.getState().dispose();
});

test("search distinguishes errors from empty results and supports retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let failing = true;
  const search = createSidebarSearch(async () => failing ? new Response(null, { status: 500 }) : Response.json({ pages: [] }));
  search.getState().search("word", "work");
  t.mock.timers.tick(160);
  await settle();
  assert.equal(search.getState().status, "error");
  failing = false;
  search.getState().search("word", "work");
  t.mock.timers.tick(160);
  await settle();
  assert.equal(search.getState().status, "ready");
  assert.deepEqual(search.getState().hits, []);
});
