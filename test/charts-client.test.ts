import test from "node:test";
import assert from "node:assert/strict";

import type { ChartInput } from "../src/lib/charts/types";

const CHART: ChartInput = {
  version: 1,
  type: "bar",
  data: { categories: ["A"], series: [{ name: "s", values: [1] }] },
};

const SNAPSHOT = {
  version: 1,
  input: CHART,
  chart: CHART,
  sources: [],
  id: "c".repeat(64),
  createdAt: "2026-01-01T00:00:00.000Z",
  engine: { id: "echarts", version: "6.1.0" },
  converterVersion: 1,
};

const KEY = "a".repeat(64);

interface FetchRecorder {
  calls: { method: string; url: string }[];
  restore(): void;
}

function mockFetch(
  impl: (url: string, init?: RequestInit) => Promise<Response>,
): FetchRecorder {
  const calls: { method: string; url: string }[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(url) });
    return impl(String(url), init);
  }) as typeof fetch;
  return {
    calls,
    restore() {
      globalThis.fetch = saved;
    },
  };
}

test("client: pre-aborted signal rejects before any fetch", async () => {
  const rec = mockFetch(async () => {
    throw new Error("fetch must not run");
  });
  try {
    const { renderChartStatic, resolveChartBatch } = await import("../src/lib/charts/client");
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => resolveChartBatch("docs/a.md", [CHART], controller.signal),
      (e: Error) => e.name === "AbortError",
    );
    await assert.rejects(
      () => renderChartStatic({ input: CHART, documentPath: "docs/a.md", format: "svg" }, controller.signal),
      (e: Error) => e.name === "AbortError",
    );
    assert.equal(rec.calls.length, 0);
  } finally {
    rec.restore();
  }
});

test("client: batch resolve posts one request and returns snapshots in order", async () => {
  const rec = mockFetch(async (url, init) => {
    assert.equal(url, "/api/documents/charts/resolve-batch");
    const body = JSON.parse(String(init?.body)) as { inputs: ChartInput[]; documentPath: string };
    assert.equal(body.documentPath, "docs/a.md");
    return Response.json({
      snapshots: body.inputs.map((input, i) => ({ ...SNAPSHOT, input, id: `${i}${"0".repeat(63)}` })),
    });
  });
  try {
    const { resolveChartBatch } = await import("../src/lib/charts/client");
    const snapshots = await resolveChartBatch("docs/a.md", [CHART, { ...CHART, type: "line" }], new AbortController().signal, "content");
    assert.equal(snapshots.length, 2);
    assert.equal((snapshots[0].input as { type: string }).type, "bar");
    assert.equal((snapshots[1].input as { type: string }).type, "line");
    assert.equal(rec.calls.length, 1);
  } finally {
    rec.restore();
  }
});

test("client: abort during poll posts exactly one remote cancel", async () => {
  const rec = mockFetch(async (url, init) => {
    if (url === "/api/documents/charts/render") return Response.json({ jobId: "job-9" });
    if (url === "/api/documents/jobs/job-9/cancel") return Response.json({ ok: true });
    if (url === "/api/documents/jobs/job-9") {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }
    return Response.json({ error: "nope" }, { status: 404 });
  });
  try {
    const { renderChartStatic } = await import("../src/lib/charts/client");
    const controller = new AbortController();
    const promise = renderChartStatic(
      { input: CHART, documentPath: "docs/a.md", format: "svg" },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    await assert.rejects(promise, (e: Error) => e.name === "AbortError");
    await new Promise((r) => setTimeout(r, 20));
    const cancels = rec.calls.filter((c) => c.url === "/api/documents/jobs/job-9/cancel");
    assert.equal(cancels.length, 1, JSON.stringify(rec.calls));
  } finally {
    rec.restore();
  }
});

test("client: deadline terminates a fetch that ignores abort", async () => {
  const rec = mockFetch(async (url, init) => {
    if (url === "/api/documents/charts/render") return Response.json({ jobId: "job-5" });
    if (url === "/api/documents/jobs/job-5/cancel") return Response.json({ ok: true });
    if (url === "/api/documents/jobs/job-5") {
      return new Promise<Response>(() => {
        init?.signal?.addEventListener("abort", () => {
          // deliberately does not settle — simulates a stalled response
        });
      });
    }
    return Response.json({ error: "nope" }, { status: 404 });
  });
  try {
    const { renderChartStatic, ChartClientError } = await import("../src/lib/charts/client");
    const started = Date.now();
    await assert.rejects(
      () => renderChartStatic(
        { input: CHART, documentPath: "docs/a.md", format: "svg" },
        new AbortController().signal,
        80,
      ),
      (e: Error) => e instanceof ChartClientError && (e as InstanceType<typeof ChartClientError>).code === "deadline",
    );
    assert.ok(Date.now() - started < 2000, "deadline must bound the wait");
    const cancels = rec.calls.filter((c) => c.url === "/api/documents/jobs/job-5/cancel");
    assert.equal(cancels.length, 1);
  } finally {
    rec.restore();
  }
});

test("client: poll wait removes its abort listener when the timer resolves", async () => {
  let polls = 0;
  const rec = mockFetch(async (url) => {
    if (url === "/api/documents/charts/render") return Response.json({ jobId: "job-7" });
    if (url === "/api/documents/jobs/job-7") {
      polls += 1;
      return Response.json({
        jobId: "job-7", kind: "chart-render",
        status: polls < 2 ? "running" : "done",
        result: polls < 2 ? undefined : { chartArtifactKey: KEY, snapshotId: "c".repeat(64) },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
    if (url === `/api/documents/charts/artifacts/${KEY}`) {
      return new Response(new Uint8Array([1, 2, 3]));
    }
    return Response.json({ error: "nope" }, { status: 404 });
  });
  const controller = new AbortController();
  let removals = 0;
  const savedRemove = AbortSignal.prototype.removeEventListener;
  AbortSignal.prototype.removeEventListener = function (this: AbortSignal, type: string, listener: unknown, opts?: unknown) {
    removals += 1;
    return savedRemove.call(this, type, listener as never, opts as never);
  } as typeof AbortSignal.prototype.removeEventListener;
  try {
    const { renderChartStatic } = await import("../src/lib/charts/client");
    const result = await renderChartStatic(
      { input: CHART, documentPath: "docs/a.md", format: "svg" },
      controller.signal,
    );
    assert.equal(result.key, KEY);
    assert.ok(removals >= 2, `expected poll listener + linked listener removal, got ${removals}`);
  } finally {
    AbortSignal.prototype.removeEventListener = savedRemove;
    rec.restore();
  }
});
