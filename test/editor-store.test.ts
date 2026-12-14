import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createEditorStore } from "../src/stores/editor-store";
import { fetchPage, savePage, createPageApi } from "../src/lib/api/client";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function harness(t: TestContext) {
  const store = createEditorStore({ read: fetchPage, write: savePage, create: createPageApi, cabinet: () => "test" });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const writes: { path: string; content: string; frontmatter: Record<string, unknown>; response: ReturnType<typeof deferred<Response>> }[] = [];
  const reads: ReturnType<typeof deferred<Response>>[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const response = deferred<Response>();
      writes.push({ path: url, ...JSON.parse(String(init.body)), response });
      return response.promise;
    }
    const delayed = reads.shift();
    return delayed?.promise ?? Response.json({ path: url, content: `original ${url}`, frontmatter: { title: url, tags: [] } });
  });
  t.after(() => store.getState().clear());
  return { state: () => store.getState(), writes, reads };
}

test("save acknowledges only its revision and serializes the newest body and frontmatter", async (t) => {
  const h = harness(t);
  await h.state().loadPage("revision");
  h.state().updateContent("v1");
  const first = h.state().save();
  h.state().updateContent("v2");
  h.state().updateFrontmatter({ title: "second" });
  t.mock.timers.tick(650);
  assert.equal(h.writes.length, 1, "writes for a document must not overlap");
  h.writes[0].response.resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(h.state().isDirty, true);
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1].content, "v2");
  assert.equal(h.writes[1].frontmatter.title, "second");
  h.writes[1].response.resolve(new Response(null, { status: 204 }));
  await first;
  assert.equal(h.state().isDirty, false);
});

test("navigation preserves the old draft and its completion cannot acknowledge the new page", async (t) => {
  const h = harness(t);
  await h.state().loadPage("navigate-a");
  h.state().updateContent("unsaved A");
  await h.state().loadPage("navigate-b");
  assert.equal(h.writes.length, 1);
  h.writes[0].response.resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(h.state().currentPath, "navigate-b");
  assert.equal(h.state().saveStatus, "idle");
  assert.equal(h.state().lastSavedAt, null);
});

test("a failed navigation save remains recoverable when revisiting the page", async (t) => {
  const h = harness(t);
  await h.state().loadPage("retry-a");
  h.state().updateContent("keep this draft");
  const save = h.state().save();
  await h.state().loadPage("retry-b");
  h.writes[0].response.resolve(new Response(null, { status: 500 }));
  await save;
  await h.state().loadPage("retry-a");
  assert.equal(h.state().content, "keep this draft");
  assert.equal(h.state().isDirty, true);
  assert.equal(h.state().saveStatus, "error");
  const retry = h.state().save();
  h.writes[1].response.resolve(new Response(null, { status: 204 }));
  await retry;
  assert.equal(h.state().isDirty, false);
});

test("A to B to A rejects the first A response", async (t) => {
  const h = harness(t);
  const old = deferred<Response>();
  h.reads.push(old);
  const first = h.state().loadPage("load-a");
  await settle();
  await h.state().loadPage("load-b");
  await h.state().loadPage("load-a");
  old.resolve(Response.json({ content: "stale", frontmatter: {} }));
  await first;
  assert.notEqual(h.state().content, "stale");
});

test("same-path refresh cannot overwrite an edit made during the read", async (t) => {
  const h = harness(t);
  await h.state().loadPage("refresh");
  const read = deferred<Response>();
  h.reads.push(read);
  const refresh = h.state().loadPage("refresh");
  h.state().updateContent("newer edit");
  read.resolve(Response.json({ content: "older disk", frontmatter: {} }));
  await refresh;
  assert.equal(h.state().content, "newer edit");
  assert.equal(h.state().isDirty, true);
  const saved = h.state().save();
  h.writes[0].response.resolve(new Response(null, { status: 204 }));
  await saved;
});

test("failed loads never autosave blank editor updates", async (t) => {
  const h = harness(t);
  const read = deferred<Response>();
  h.reads.push(read);
  const load = h.state().loadPage("missing");
  h.state().updateContent("");
  read.resolve(new Response(null, { status: 404 }));
  await load;
  t.mock.timers.tick(1000);
  await h.state().save();
  assert.equal(h.state().loadStatus, "missing");
  assert.equal(h.writes.length, 0);
});

test("clear flushes pending edits and retains a failed draft", async (t) => {
  const h = harness(t);
  await h.state().loadPage("clear");
  h.state().updateContent("retained after teardown");
  h.state().clear();
  assert.equal(h.writes.length, 1);
  h.writes[0].response.resolve(new Response(null, { status: 403 }));
  await settle();
  assert.equal(h.state().currentPath, null);
  assert.equal(h.state().hasUnsavedChanges(), true);
  await h.state().loadPage("clear");
  assert.equal(h.state().content, "retained after teardown");
  const retry = h.state().save();
  h.writes[1].response.resolve(new Response(null, { status: 204 }));
  await retry;
});

test("rename drains old writes and preserves edits made during the file operation", async (t) => {
  const h = harness(t);
  await h.state().loadPage("folder/page");
  h.state().updateContent("before move");
  const operation = deferred<string>();
  let moving = false;
  const moved = h.state().mutatePath("folder", () => { moving = true; return operation.promise; });
  assert.equal(moving, false);
  h.writes[0].response.resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(moving, true);
  h.state().updateContent("during move");
  t.mock.timers.tick(1000);
  assert.equal(h.writes.length, 1);
  operation.resolve("new-folder");
  await moved;
  assert.equal(h.state().currentPath, "new-folder/page");
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1].path, "/api/pages/new-folder/page");
  assert.equal(h.writes[1].content, "during move");
  h.writes[1].response.resolve(new Response(null, { status: 204 }));
  await settle();
  t.mock.timers.tick(2500);
  assert.equal(h.writes.length, 2, "no queued write may recreate the old folder");
});

test("failed save prevents a destructive file operation", async (t) => {
  const h = harness(t);
  await h.state().loadPage("delete");
  h.state().updateContent("do not lose");
  let called = false;
  const operation = h.state().mutatePath("delete", async () => { called = true; return null; });
  const rejection = assert.rejects(operation, /Save failed/);
  h.writes[0].response.resolve(new Response(null, { status: 500 }));
  await rejection;
  assert.equal(called, false);
  assert.equal(h.state().content, "do not lose");
  const retry = h.state().save();
  h.writes[1].response.resolve(new Response(null, { status: 204 }));
  await retry;
});

test("a saved status timer cannot hide a newer save failure", async (t) => {
  const h = harness(t);
  await h.state().loadPage("status");
  h.state().updateContent("v1");
  const first = h.state().save();
  h.writes[0].response.resolve(new Response(null, { status: 204 }));
  await first;
  h.state().updateContent("v2");
  const second = h.state().save();
  h.writes[1].response.resolve(new Response(null, { status: 500 }));
  await second;
  t.mock.timers.tick(2500);
  assert.equal(h.state().saveStatus, "error");
  assert.equal(h.state().isDirty, true);
  const retry = h.state().save();
  h.writes[2].response.resolve(new Response(null, { status: 204 }));
  await retry;
});

test("same paths in different cabinets have separate drafts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cabinet = "one";
  const store = createEditorStore({
    cabinet: () => cabinet,
    read: async (path) => ({ path, content: cabinet, frontmatter: { title: cabinet } as never }),
    create: async () => {},
    write: async () => { throw new Error("offline"); },
  });
  await store.getState().loadPage("same");
  store.getState().updateContent("draft one");
  cabinet = "two";
  await store.getState().loadPage("same");
  assert.equal(store.getState().content, "two");
  cabinet = "one";
  await store.getState().loadPage("same");
  assert.equal(store.getState().content, "draft one");
});

test("latest revision reopens from a real file in an isolated cabinet", async (t) => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const matter = (await import("gray-matter")).default;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-editor-reopen-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(path.resolve("test/support/fixtures/seed-cabinet"), root, { recursive: true });
  const file = path.join(root, "page.md");
  await fs.writeFile(file, "---\ntitle: Initial\n---\ninitial");
  const gate = deferred<void>();
  let writes = 0;
  const store = createEditorStore({
    cabinet: () => root,
    read: async (pagePath) => {
      const parsed = matter(await fs.readFile(file, "utf8"));
      return { path: pagePath, content: parsed.content, frontmatter: parsed.data as never };
    },
    create: async () => {},
    write: async (_pagePath, content, frontmatter) => {
      if (++writes === 1) await gate.promise;
      await fs.writeFile(file, matter.stringify(content, frontmatter));
    },
  });
  await store.getState().loadPage("page");
  store.getState().updateContent("v1");
  const save = store.getState().save();
  store.getState().updateContent("v2 — 日本語");
  store.getState().updateFrontmatter({ title: "Final" });
  gate.resolve();
  await save;
  store.getState().clear();
  await store.getState().loadPage("page");
  assert.equal(store.getState().content.trim(), "v2 — 日本語");
  assert.equal(store.getState().frontmatter?.title, "Final");
  assert.equal(writes, 2);
  store.getState().clear();
});
