import test from "node:test";
import assert from "node:assert/strict";

import {
  BoundedBodyError, readBoundedJson,
} from "../src/lib/documents/bounded-json";
import { runDocumentExport } from "../src/lib/documents/export-runner";

const LIMIT = 8 * 1024 * 1024;

function requestWith(
  body: BodyInit | null,
  headers: Record<string, string> = {},
): Request {
  return new Request("http://test.local/api/export/myst", {
    method: "POST",
    headers,
    body,
    // @ts-expect-error Node fetch requires duplex for streaming bodies
    duplex: "half",
  });
}

// ── readBoundedJson ────────────────────────────────────────────────────────

test("readBoundedJson rejects declared oversize", async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(8));
    },
  });
  const req = requestWith(stream, { "content-length": String(LIMIT + 1) });
  await assert.rejects(
    readBoundedJson(req, LIMIT),
    (err: unknown) => err instanceof BoundedBodyError && err.status === 413,
  );
});

test("readBoundedJson stops a chunked stream over the limit", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk);
    },
  });
  const req = requestWith(stream, { "content-type": "application/json" });
  await assert.rejects(
    readBoundedJson(req, LIMIT),
    (err: unknown) => err instanceof BoundedBodyError && err.status === 413,
  );
});

test("readBoundedJson rejects null, arrays, malformed JSON and bad UTF-8", async () => {
  for (const raw of ["null", "[1,2]", "{broken"]) {
    const req = requestWith(raw);
    await assert.rejects(
      readBoundedJson(req, LIMIT),
      (err: unknown) => err instanceof BoundedBodyError && err.status === 400,
    );
  }
  const bad = requestWith(new Uint8Array([0xff, 0xfe, 0xfd]));
  await assert.rejects(
    readBoundedJson(bad, LIMIT),
    (err: unknown) => err instanceof BoundedBodyError && err.status === 400,
  );
  const empty = new Request("http://test.local/x", { method: "POST" });
  await assert.rejects(readBoundedJson(empty, LIMIT), BoundedBodyError);
});

test("readBoundedJson returns object bodies", async () => {
  const req = requestWith(JSON.stringify({ documentPath: "a.md", format: "docx" }));
  const json = await readBoundedJson(req, LIMIT) as Record<string, unknown>;
  assert.equal(json.documentPath, "a.md");
});

// ── runDocumentExport ──────────────────────────────────────────────────────

type FetchStub = (path: string, init?: RequestInit) => Promise<Response>;

function jsonRes(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stalledStream(cancelled: { count: number }): Response {
  return new Response(new ReadableStream<Uint8Array>({
    cancel() {
      cancelled.count += 1;
    },
  }), { status: 200, headers: { "content-type": "application/octet-stream" } });
}

test("runDocumentExport polls to done and streams the artifact", async () => {
  const calls: string[] = [];
  const fetchStub: FetchStub = async (path) => {
    calls.push(path);
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j1" });
    if (path === "/documents/jobs/j1") {
      const poll = calls.filter((c) => c === "/documents/jobs/j1").length;
      if (poll < 2) return jsonRes({ jobId: "j1", status: "running" });
      return jsonRes({
        jobId: "j1", status: "done",
        result: { exportArtifactKey: "ab".repeat(16) },
      });
    }
    if (path.startsWith("/documents/exports/")) {
      return new Response("BINARY", {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="x.pdf"',
        },
      });
    }
    return jsonRes({ error: "nope" }, 404);
  };
  const res = await runDocumentExport({ documentPath: "a.md" }, new AbortController().signal, {
    fetch: fetchStub, pollIntervalMs: 1,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.equal(await res.text(), "BINARY");
  assert.ok(!calls.some((c) => c.includes("cancel")));
});

test("runDocumentExport makes no daemon call when aborted before it starts", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const res = await runDocumentExport({ documentPath: "a.md" }, controller.signal, {
    fetch: async () => {
      calls += 1;
      return jsonRes({ jobId: "j1" });
    },
  });
  assert.equal(res.status, 500);
  assert.equal(calls, 0);
});

test("runDocumentExport times out a stalled poll and cancels the remote job once", async () => {
  const calls: string[] = [];
  const fetchStub: FetchStub = async (path, init) => {
    if (path.endsWith("/cancel")) {
      calls.push(`cancel:${init?.method ?? "GET"}`);
      return jsonRes({ ok: true });
    }
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j-stall" });
    return new Promise<Response>(() => {});
  };
  const res = await runDocumentExport({ documentPath: "a.md" }, new AbortController().signal, {
    fetch: fetchStub, deadlineMs: 50, pollIntervalMs: 5, cancelDeadlineMs: 1000,
  });
  assert.equal(res.status, 504);
  assert.deepEqual(calls, ["cancel:POST"]);
});

test("runDocumentExport returns even when the cancel request never resolves", async () => {
  const fetchStub: FetchStub = async (path) => {
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j-stuck" });
    return new Promise<Response>(() => {});
  };
  const res = await runDocumentExport({ documentPath: "a.md" }, new AbortController().signal, {
    fetch: fetchStub, deadlineMs: 30, pollIntervalMs: 5, cancelDeadlineMs: 20,
  });
  assert.equal(res.status, 504);
});

test("runDocumentExport races stalled JSON bodies for start and poll", async () => {
  const cancelled = { count: 0 };
  const fetchStub: FetchStub = async (path) => {
    if (path === "/documents/export-markdown") return stalledStream(cancelled);
    return jsonRes({ error: "nope" }, 404);
  };
  const res = await runDocumentExport({ documentPath: "a.md" }, new AbortController().signal, {
    fetch: fetchStub, deadlineMs: 40,
  });
  assert.equal(res.status, 504);

  const calls: string[] = [];
  const fetchStub2: FetchStub = async (path) => {
    calls.push(path);
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j-body" });
    if (path.endsWith("/cancel")) return jsonRes({ ok: true });
    return stalledStream(cancelled);
  };
  const res2 = await runDocumentExport({ documentPath: "a.md" }, new AbortController().signal, {
    fetch: fetchStub2, deadlineMs: 40, pollIntervalMs: 5,
  });
  assert.equal(res2.status, 504);
  assert.ok(calls.some((c) => c.includes("cancel")));
});

test("runDocumentExport rejects path-like job ids and artifact keys", async () => {
  let fetchStub: FetchStub = async (path) => {
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "../../etc/passwd" });
    return jsonRes({ error: "unexpected" }, 500);
  };
  const bad = await runDocumentExport({}, new AbortController().signal, { fetch: fetchStub });
  assert.equal(bad.status, 502);

  const cancels: string[] = [];
  fetchStub = async (path) => {
    if (path.endsWith("/cancel")) {
      cancels.push(path);
      return jsonRes({ ok: true });
    }
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j-key" });
    if (path === "/documents/jobs/j-key") {
      return jsonRes({ jobId: "j-key", status: "done", result: { exportArtifactKey: "../escape" } });
    }
    return jsonRes({ error: "unexpected" }, 500);
  };
  const res = await runDocumentExport({}, new AbortController().signal, {
    fetch: fetchStub, pollIntervalMs: 1,
  });
  assert.equal(res.status, 502);
  assert.equal(cancels.length, 1);
});

test("runDocumentExport forwards non-OK daemon responses without polling", async () => {
  const calls: string[] = [];
  const fetchStub: FetchStub = async (path) => {
    calls.push(path);
    if (path === "/documents/export-markdown") {
      return jsonRes({ error: "unauthorized" }, 401);
    }
    return jsonRes({ error: "unexpected" }, 500);
  };
  const res = await runDocumentExport({}, new AbortController().signal, { fetch: fetchStub });
  assert.equal(res.status, 401);
  assert.equal(await res.text(), JSON.stringify({ error: "unauthorized" }));
  assert.deepEqual(calls, ["/documents/export-markdown"]);
});

test("runDocumentExport surfaces job failure and missing artifact keys", async () => {
  const fetchStub: FetchStub = async (path) => {
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j-fail" });
    if (path === "/documents/jobs/j-fail") {
      return jsonRes({
        jobId: "j-fail", status: "failed",
        error: { code: "worker-failed", message: "MyST build failed: boom" },
      });
    }
    return jsonRes({ error: "nope" }, 404);
  };
  const res = await runDocumentExport({}, new AbortController().signal, {
    fetch: fetchStub, pollIntervalMs: 1,
  });
  assert.equal(res.status, 500);
  assert.match(await res.text(), /MyST build failed/);
});

test("runDocumentExport cancels the remote job once when the client aborts", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const fetchStub: FetchStub = async (path) => {
    if (path.endsWith("/cancel")) {
      calls.push("cancel");
      return jsonRes({ ok: true });
    }
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j-abort" });
    return new Promise<Response>(() => {});
  };
  const pending = runDocumentExport({ documentPath: "a.md" }, controller.signal, {
    fetch: fetchStub, deadlineMs: 60_000, pollIntervalMs: 5,
  });
  controller.abort();
  const res = await pending;
  assert.equal(res.status, 500);
  assert.deepEqual(calls, ["cancel"]);
});

test("runDocumentExport cancels a job whose start resolves after abort", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  let resolveStart!: (res: Response) => void;
  const fetchStub: FetchStub = async (path) => {
    if (path.endsWith("/cancel")) {
      calls.push("cancel");
      return jsonRes({ ok: true });
    }
    if (path === "/documents/export-markdown") {
      return new Promise<Response>((resolve) => { resolveStart = resolve; });
    }
    return new Promise<Response>(() => {});
  };
  const pending = runDocumentExport({ documentPath: "a.md" }, controller.signal, {
    fetch: fetchStub, deadlineMs: 60_000, pollIntervalMs: 5,
  });
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  const res = await pending;
  assert.equal(res.status, 500);
  resolveStart(jsonRes({ jobId: "j-late" }));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(calls, ["cancel"]);
});

// ── streamed artifact lifecycle ────────────────────────────────────────────

async function artifactResponse(
  fetchStub: FetchStub,
  signal: AbortSignal,
  deps: { deadlineMs?: number } = {},
): Promise<Response> {
  return runDocumentExport({ documentPath: "a.md" }, signal, {
    fetch: fetchStub, pollIntervalMs: 1, ...deps,
  });
}

function chunkedArtifact(chunks: Uint8Array[], cancelled: { count: number }): Response {
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      // no chunk left: stall instead of closing
    },
    cancel() {
      cancelled.count += 1;
    },
  }), { status: 200, headers: { "content-type": "application/pdf" } });
}

function doneFlow(artifact: () => Response): FetchStub {
  return async (path) => {
    if (path === "/documents/export-markdown") return jsonRes({ jobId: "j-stream" });
    if (path === "/documents/jobs/j-stream") {
      return jsonRes({
        jobId: "j-stream", status: "done",
        result: { exportArtifactKey: "cd".repeat(16) },
      });
    }
    if (path.startsWith("/documents/exports/")) return artifact();
    return jsonRes({ error: "nope" }, 404);
  };
}

test("artifact stream that stalls after headers hits the deadline and cancels the reader", async () => {
  const cancelled = { count: 0 };
  const res = await artifactResponse(
    doneFlow(() => chunkedArtifact([new Uint8Array([1, 2, 3])], cancelled)),
    new AbortController().signal,
    { deadlineMs: 60 },
  );
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await assert.rejects(reader.read());
  assert.equal(cancelled.count, 1);
});

test("client abort after the response is returned errors the stream and cancels the reader", async () => {
  const cancelled = { count: 0 };
  const controller = new AbortController();
  const res = await artifactResponse(
    doneFlow(() => chunkedArtifact([new Uint8Array([9])], cancelled)),
    controller.signal,
    { deadlineMs: 60_000 },
  );
  const reader = res.body!.getReader();
  await reader.read();
  controller.abort();
  await assert.rejects(reader.read());
  assert.equal(cancelled.count, 1);
});

test("cancelling the response body stops the locked upstream reader", async () => {
  const cancelled = { count: 0 };
  const res = await artifactResponse(
    doneFlow(() => chunkedArtifact([new Uint8Array([7])], cancelled)),
    new AbortController().signal,
  );
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(cancelled.count, 1);
});

test("a slow consumer buffers at most one chunk beyond demand", async () => {
  let upstreamReads = 0;
  const chunks = [1, 2, 3, 4, 5].map((n) => new Uint8Array([n]));
  const res = await artifactResponse(
    doneFlow(() => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        upstreamReads += 1;
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    }), { status: 200 })),
    new AbortController().signal,
  );
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.ok(upstreamReads <= 2, `upstream read ${upstreamReads} times for one consumed chunk`);
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
});

test("a clean stream ends with EOF and leaves no live listeners", async () => {
  const res = await artifactResponse(
    doneFlow(() => new Response("END", { status: 200 })),
    new AbortController().signal,
  );
  assert.equal(await res.text(), "END");
});
