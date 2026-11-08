/**
 * putPdfBytes — the EmbedPDF frame's whole-document save. Exercises the
 * request shape against a stubbed global fetch: URL + query encoding, raw
 * bytes body, and the 200/409/500 response mapping the frame relies on.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { putPdfBytes } from "../src/lib/documents/pdf-bytes-save";

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

function stubFetch(impl: FetchImpl) {
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test("putPdfBytes PUTs raw bytes to /api/documents/save with encoded params", async () => {
  const bytes = new Uint8Array([37, 80, 68, 70, 1, 2, 3]);
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const restore = stubFetch(async (url, init) => {
    seenUrl = String(url);
    seenInit = init;
    return new Response(JSON.stringify({ revision: "r9" }), { status: 200 });
  });
  try {
    const result = await putPdfBytes({
      virtualPath: "dir/a file.pdf",
      baseRevision: "r8",
      bytes,
    });
    assert.equal(result.revision, "r9");
    const [route, query] = seenUrl.split("?");
    assert.equal(route, "/api/documents/save");
    const params = new URLSearchParams(query);
    assert.equal(params.get("path"), "dir/a file.pdf");
    assert.equal(params.get("baseRevision"), "r8");
    assert.equal(seenInit?.method, "PUT");
    // The body is the raw bytes — never JSON, never re-encoded text.
    assert.ok(seenInit?.body instanceof Uint8Array);
    assert.deepEqual([...(seenInit.body as Uint8Array)], [...bytes]);
  } finally {
    restore();
  }
});

test("putPdfBytes returns the committed revision on 200", async () => {
  const restore = stubFetch(async () => {
    return new Response(JSON.stringify({ revision: "abc123" }), { status: 200 });
  });
  try {
    const result = await putPdfBytes({
      virtualPath: "paper.pdf",
      baseRevision: "r1",
      bytes: new ArrayBuffer(4),
    });
    assert.deepEqual(result, { revision: "abc123" });
  } finally {
    restore();
  }
});

test("putPdfBytes maps 409 to a conflict error carrying currentRevision", async () => {
  const restore = stubFetch(async () => {
    return new Response(JSON.stringify({ currentRevision: "r2" }), { status: 409 });
  });
  try {
    await assert.rejects(
      () =>
        putPdfBytes({
          virtualPath: "paper.pdf",
          baseRevision: "r1",
          bytes: new Uint8Array([1]),
        }),
      (err: unknown) => {
        const e = err as Error & { code?: string; currentRevision?: string };
        assert.equal(e.code, "conflict");
        assert.equal(e.currentRevision, "r2");
        return true;
      },
    );
  } finally {
    restore();
  }
});

test("putPdfBytes passes the server error message through on other failures", async () => {
  const restore = stubFetch(async () => {
    return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
  });
  try {
    await assert.rejects(
      () =>
        putPdfBytes({
          virtualPath: "paper.pdf",
          baseRevision: "r1",
          bytes: new Uint8Array([1]),
        }),
      (err: unknown) => {
        assert.equal((err as Error).message, "boom");
        return true;
      },
    );
  } finally {
    restore();
  }
});
