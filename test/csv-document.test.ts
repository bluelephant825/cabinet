import test from "node:test";
import assert from "node:assert/strict";
import { createCsvDocument } from "../src/lib/csv/document";
import { parseCsv, rowsToCsv } from "../src/lib/csv/parse";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test("CSV rejects 404 HTML without exposing editable rows", async () => {
  const doc = createCsvDocument("a.csv", async () => new Response("<html>404</html>", { status: 404 }));
  await doc.getState().load();
  assert.equal(doc.getState().loadStatus, "error");
  assert.deepEqual(doc.getState().rows, []);
  doc.getState().updateCell(1, 0, "unsafe");
  assert.equal(doc.getState().revision, 0);
});

for (const status of [403, 413, 500]) {
  test(`CSV PUT ${status} keeps the draft dirty and allows retry`, async () => {
    let fail = true;
    const bodies: string[] = [];
    const doc = createCsvDocument("a.csv", async (_url, init) => {
      if (init?.method !== "PUT") return new Response("name,value\nold,1");
      bodies.push(String(init.body));
      return new Response(null, { status: fail ? status : 204 });
    });
    await doc.getState().load();
    doc.getState().updateCell(1, 0, "new");
    assert.equal(await doc.getState().save(), false);
    assert.equal(doc.getState().saveStatus, "error");
    assert.equal(doc.getState().dirty, true);
    fail = false;
    assert.equal(await doc.getState().save(), true);
    assert.equal(doc.getState().dirty, false);
    assert.deepEqual(bodies, ["name,value\nnew,1", "name,value\nnew,1"]);
  });
}

test("CSV aborts superseded reads and ignores a late response after close", async () => {
  const old = deferred<Response>();
  let signal: AbortSignal | null | undefined;
  let count = 0;
  const doc = createCsvDocument("a.csv", async (_url, init) => {
    if (++count === 1) { signal = init?.signal; return old.promise; }
    return new Response("fresh\nnew");
  });
  const first = doc.getState().load();
  doc.getState().close();
  assert.equal(signal?.aborted, true);
  await doc.getState().load();
  old.resolve(new Response("stale\nold"));
  await first;
  assert.equal(doc.getState().rows[0][0], "fresh");
});

test("CSV edits during save and source/table switches retain the newest revision", async () => {
  const writes: { csv: string; response: ReturnType<typeof deferred<Response>> }[] = [];
  const doc = createCsvDocument("a.csv", async (_url, init) => {
    if (init?.method !== "PUT") return new Response('name,value\n"a,b","line 1\nline 2"');
    const response = deferred<Response>();
    writes.push({ csv: String(init.body), response });
    return response.promise;
  });
  await doc.getState().load();
  doc.getState().toggleSource();
  const latest = 'name,value\n"é,日本語","new\nline"';
  doc.getState().updateSource("name,value\nfirst,1");
  const saving = doc.getState().save();
  doc.getState().updateSource(latest);
  doc.getState().toggleSource();
  writes[0].response.resolve(new Response(null, { status: 204 }));
  await settle();
  assert.equal(doc.getState().dirty, true);
  assert.deepEqual(doc.getState().rows, parseCsv(latest));
  assert.equal(writes.length, 2);
  assert.equal(writes[1].csv, rowsToCsv(parseCsv(latest)));
  writes[1].response.resolve(new Response(null, { status: 204 }));
  await saving;
  assert.equal(doc.getState().dirty, false);
});

test("CSV keeps an offline draft across close and reopen", async () => {
  let offline = false;
  const doc = createCsvDocument("a.csv", async (_url, init) => {
    if (offline) throw new TypeError("offline");
    return init?.method === "PUT" ? new Response(null, { status: 204 }) : new Response("header\noriginal");
  });
  await doc.getState().load();
  doc.getState().updateCell(1, 0, "recover me");
  offline = true;
  await doc.getState().close();
  await doc.getState().load();
  assert.equal(doc.getState().rows[1][0], "recover me");
  assert.equal(doc.getState().dirty, true);
  offline = false;
  assert.equal(await doc.getState().save(), true);
});

test("CSV saved source reopens with quoted commas, multiline fields and Unicode intact", async () => {
  let disk = 'name,note\n"é,日本語","line 1\nline 2"';
  const request = async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") { disk = String(init.body); return new Response(null, { status: 204 }); }
    return new Response(disk);
  };
  const first = createCsvDocument("a.csv", request);
  await first.getState().load();
  first.getState().updateCell(1, 1, 'line 1\n"quoted", שלום');
  await first.getState().save();
  const reopened = createCsvDocument("a.csv", request);
  await reopened.getState().load();
  assert.deepEqual(reopened.getState().rows, [["name", "note"], ["é,日本語", 'line 1\n"quoted", שלום']]);
});
