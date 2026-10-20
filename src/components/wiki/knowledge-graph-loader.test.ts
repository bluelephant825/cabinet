import test from "node:test";
import assert from "node:assert/strict";
import { startGraphLoad, GRAPH_LOAD_TIMEOUT_MS, type GraphLoadResult } from "./knowledge-graph-loader";
import type { WikiGraph } from "../../lib/llm-wiki/graph/types";

const graph: WikiGraph = {
  schemaVersion: 1, kind: "cabinet-wiki-graph", cabinetId: "cab", jobId: "job",
  generatedAt: "2026-10-20T00:00:00Z", inventoryFingerprint: "fp",
  nodes: [], edges: [], layers: [], warnings: [],
  stats: { nodes: 0, edges: 0, byNodeType: {}, byEdgeType: {}, explicitEdges: 0, inferredEdges: 0, unresolvedLinks: 0 },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("graph loads use no-store, an encoded path, and an owned abort signal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let receivedUrl: unknown;
  let receivedInit: RequestInit | undefined;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    receivedUrl = url;
    receivedInit = init;
    return Response.json(graph);
  });
  const results: GraphLoadResult[] = [];
  const cleanup = startGraphLoad("rooms/Research & Work/wiki/graph.json", (result) => results.push(result),
    () => assert.fail("valid graphs must not fall back"));
  t.after(cleanup);
  await flush();
  assert.equal(receivedUrl, "/api/llm-wiki/graph?path=rooms%2FResearch%20%26%20Work%2Fwiki%2Fgraph.json");
  assert.equal(receivedInit?.cache, "no-store");
  assert.ok(receivedInit?.signal instanceof AbortSignal);
  assert.deepEqual(results, [{ kind: "ready", data: graph }]);
  t.mock.timers.tick(GRAPH_LOAD_TIMEOUT_MS);
  assert.equal(results.length, 1, "successful requests must clear their deadline");
});

test("leaving and revisiting a pending graph starts a fresh load and ignores the old response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferred<Response>();
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => {
    signals.push(init!.signal!);
    return signals.length === 1 ? pending.promise : Promise.resolve(Response.json(graph));
  });
  const oldResults: GraphLoadResult[] = [];
  const newResults: GraphLoadResult[] = [];
  let fallbackCount = 0;
  const leave = startGraphLoad("wiki/graph.json", (result) => oldResults.push(result), () => fallbackCount++);
  leave();
  assert.equal(signals[0].aborted, true);
  const cleanup = startGraphLoad("wiki/graph.json", (result) => newResults.push(result), () => fallbackCount++);
  t.after(cleanup);
  await flush();
  assert.equal(signals.length, 2, "revisiting must not join a stalled shared request");
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[1].aborted, false);
  assert.deepEqual(newResults, [{ kind: "ready", data: graph }]);
  pending.resolve(Response.json({ error: "Not a Wiki graph" }, { status: 404 }));
  await flush();
  t.mock.timers.tick(GRAPH_LOAD_TIMEOUT_MS);
  assert.deepEqual(oldResults, []);
  assert.equal(fallbackCount, 0, "a late response must not send the new visit to the JSON fallback");
});

test("StrictMode cleanup and replay do not cancel the replacement request", async (t) => {
  const first = deferred<Response>();
  let calls = 0;
  t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => {
    if (++calls > 1) return Promise.resolve(Response.json(graph));
    init!.signal!.addEventListener("abort", () => first.reject(new Error("AbortError")), { once: true });
    return first.promise;
  });
  const results: GraphLoadResult[] = [];
  const publish = (result: GraphLoadResult) => results.push(result);
  const fallback = () => assert.fail("must not fall back");
  startGraphLoad("wiki/graph.json", publish, fallback)();
  const cleanup = startGraphLoad("wiki/graph.json", publish, fallback);
  t.after(cleanup);
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(results, [{ kind: "ready", data: graph }]);
});

test("a stalled request times out visibly and retry starts a fresh request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferred<Response>();
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => {
    signals.push(init!.signal!);
    return signals.length === 1 ? pending.promise : Promise.resolve(Response.json(graph));
  });
  const results: GraphLoadResult[] = [];
  const fallback = () => assert.fail("timeouts must not trigger JSON fallback");
  const cleanup = startGraphLoad("wiki/graph.json", (result) => results.push(result), fallback);
  t.after(cleanup);
  t.mock.timers.tick(GRAPH_LOAD_TIMEOUT_MS - 1);
  assert.equal(results.length, 0);
  t.mock.timers.tick(1);
  assert.equal(results[0].kind, "error");
  assert.match(results[0].kind === "error" ? results[0].message : "", /timed out.*retry/i);
  assert.equal(signals[0].aborted, true);
  cleanup();
  const retry = startGraphLoad("wiki/graph.json", (result) => results.push(result), fallback);
  t.after(retry);
  await flush();
  assert.deepEqual(results[1], { kind: "ready", data: graph });
  pending.resolve(Response.json(graph));
  await flush();
  assert.equal(results.length, 2, "late completion must not overwrite timeout or retry");
});

test("the deadline covers a stalled response body, not only response headers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const body = deferred<WikiGraph>();
  const response = Response.json(graph);
  t.mock.method(response, "json", () => body.promise);
  let signal!: AbortSignal;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    signal = init!.signal!;
    return response;
  });
  const results: GraphLoadResult[] = [];
  const cleanup = startGraphLoad("wiki/graph.json", (result) => results.push(result),
    () => assert.fail("must not fall back"));
  t.after(cleanup);
  await flush();
  assert.equal(results.length, 0);
  t.mock.timers.tick(GRAPH_LOAD_TIMEOUT_MS);
  assert.equal(results[0].kind, "error");
  assert.equal(signal.aborted, true);
  body.resolve(graph);
  await flush();
  assert.equal(results.length, 1);
});

test("navigation while parsing the response body suppresses results and clears the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const body = deferred<WikiGraph>();
  const response = Response.json(graph);
  t.mock.method(response, "json", () => body.promise);
  t.mock.method(globalThis, "fetch", async () => response);
  const results: GraphLoadResult[] = [];
  const cleanup = startGraphLoad("wiki/graph.json", (result) => results.push(result),
    () => assert.fail("disposed loads must not fall back"));
  await flush();
  cleanup();
  t.mock.timers.tick(GRAPH_LOAD_TIMEOUT_MS);
  body.resolve(graph);
  await flush();
  assert.deepEqual(results, []);
});

for (const [name, body, status, expected] of [
  ["missing graph", { error: "No knowledge graph yet" }, 404, { kind: "empty" }],
  ["non-graph path", { error: "Not a Wiki graph" }, 404, null],
  ["foreign JSON", { kind: "other" }, 200, null],
  ["API error", { error: "Unable to read Wiki graph" }, 500, { kind: "error", message: "Unable to read Wiki graph" }],
] as const) {
  test(`graph loading preserves ${name} handling`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json(body, { status }));
    const results: GraphLoadResult[] = [];
    let fallbackCount = 0;
    const cleanup = startGraphLoad("wiki/graph.json", (result) => results.push(result), () => fallbackCount++);
    t.after(cleanup);
    await flush();
    assert.deepEqual(results, expected ? [expected] : []);
    assert.equal(fallbackCount, expected ? 0 : 1);
  });
}

test("network failures produce a retryable error instead of leaving the viewer loading", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network unavailable"); });
  const results: GraphLoadResult[] = [];
  const cleanup = startGraphLoad("wiki/graph.json", (result) => results.push(result),
    () => assert.fail("network errors must not fall back"));
  t.after(cleanup);
  await flush();
  assert.deepEqual(results, [{ kind: "error", message: "Network unavailable" }]);
});
