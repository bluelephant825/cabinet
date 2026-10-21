import { cleanupIsolatedDocumentData, isolatedDocumentDataRoot } from "./support/isolated-document-data";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";

import { DATA_DIR } from "../src/lib/storage/path-utils";
import { buildBlankDocx } from "../src/vendor/genoffice/packages/docx-engine/src/blank";
import { DocumentService } from "../server/documents/service";
import { DocumentBroker } from "../server/documents/broker";
import { handleDocumentsRequest } from "../server/documents/http";
import { revisionOf } from "../src/lib/documents/revision";

process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
const TOKEN = process.env.CABINET_DAEMON_TOKEN;

let server: http.Server;
let base: string;
let service: DocumentService;

test.before(async () => {
  service = new DocumentService(new DocumentBroker({ concurrency: 1 }));
  server = http.createServer((req, res) => {
    void handleDocumentsRequest(req, res, service).then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test.after(async () => {
  try {
    await new Promise((r) => server.close(r));
    await service.shutdown();
  } finally {
    await cleanupIsolatedDocumentData();
  }
});

test("document HTTP fixtures use only the test-owned Cabinet root", () => {
  const relative = path.relative(isolatedDocumentDataRoot, DATA_DIR);
  assert.ok(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
});

const auth = (extra?: Record<string, string>) => ({
  authorization: `Bearer ${TOKEN}`,
  ...extra,
});

async function writeFixture(rel: string, bytes: Uint8Array): Promise<string> {
  const abs = path.join(DATA_DIR, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, bytes);
  return abs;
}

test("missing bearer → 401; invalid bearer → 401", async () => {
  const noAuth = await fetch(`${base}/documents/health`);
  assert.equal(noAuth.status, 401);
  const badAuth = await fetch(`${base}/documents/health`, {
    headers: { authorization: "Bearer wrong" },
  });
  assert.equal(badAuth.status, 401);
});

test("PUT /documents/save binary body → 200, byte-identical output", async () => {
  const bytes = await buildBlankDocx();
  const abs = await writeFixture("http/up.docx", bytes);
  const res = await fetch(
    `${base}/documents/save?path=${encodeURIComponent("http/up.docx")}&baseRevision=${encodeURIComponent(revisionOf(bytes))}`,
    { method: "PUT", headers: auth({ "content-type": "application/octet-stream" }), body: bytes as unknown as BodyInit },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.revision, revisionOf(bytes));
  assert.deepEqual(await fs.readFile(abs), Buffer.from(bytes));
});

test("PUT /documents/save stale revision → 409 with currentRevision", async () => {
  const bytes = await buildBlankDocx();
  const abs = await writeFixture("http/stale.docx", bytes);
  const res = await fetch(
    `${base}/documents/save?path=${encodeURIComponent("http/stale.docx")}&baseRevision=${encodeURIComponent("sha256:stale")}`,
    { method: "PUT", body: bytes as unknown as BodyInit, headers: auth() },
  );
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.code, "conflict");
  assert.equal(body.details.currentRevision, revisionOf(bytes));
  assert.deepEqual(await fs.readFile(abs), Buffer.from(bytes));
});

test("PUT /documents/save over cap → 413, no temp file left", async () => {
  process.env.CABINET_DOC_MAX_BYTES = "16";
  try {
    const bytes = await buildBlankDocx();
    const res = await fetch(
      `${base}/documents/save?path=${encodeURIComponent("http/big.docx")}`,
      { method: "PUT", body: bytes as unknown as BodyInit, headers: auth() },
    );
    assert.equal(res.status, 413);
    const dir = path.join(DATA_DIR, "http");
    const leftovers = (await fs.readdir(dir)).filter((f) => f.endsWith(".tmp") || f.endsWith(".docwork"));
    assert.deepEqual(leftovers, []);
  } finally {
    delete process.env.CABINET_DOC_MAX_BYTES;
  }
});

test("error bodies contain no absolute paths", async () => {
  const res = await fetch(`${base}/documents/open`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({ virtualPath: "../x.docx" }),
  });
  assert.equal(res.status, 401);
  const text = await res.text();
  assert.equal(text.includes(DATA_DIR), false, `error leaked ${DATA_DIR}: ${text}`);
});

test("POST /documents/open round trip", async () => {
  const bytes = await buildBlankDocx();
  await writeFixture("http/open.docx", bytes);
  const res = await fetch(`${base}/documents/open`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({ virtualPath: "http/open.docx" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.format, "docx");
  assert.ok(body.sessionId);
  assert.equal(body.revision, revisionOf(bytes));
});

test("POST /documents/patch response carries virtualPath", async () => {
  const bytes = await buildBlankDocx();
  await writeFixture("http/patch.docx", bytes);
  const openRes = await fetch(`${base}/documents/open`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({ virtualPath: "http/patch.docx" }),
  });
  const opened = await openRes.json();
  const inspectRes = await fetch(`${base}/documents/inspect`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({ sessionId: opened.sessionId }),
  });
  const inspected = await inspectRes.json();
  const para = inspected.paragraphs[0];
  const patchRes = await fetch(`${base}/documents/patch`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({
      sessionId: opened.sessionId,
      baseRevision: opened.revision,
      ops: [
        {
          kind: "replaceParagraphText",
          paragraphId: para.id,
          expectedText: para.text,
          newText: "patched via http",
        },
      ],
    }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.virtualPath, "http/patch.docx");
  assert.notEqual(patched.revision, opened.revision);
});

test("POST /documents/revision returns stat-based revision", async () => {
  const bytes = await buildBlankDocx();
  await writeFixture("http/rev.docx", bytes);
  const res = await fetch(`${base}/documents/revision`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({ virtualPath: "http/rev.docx" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.revision, revisionOf(bytes));
  assert.equal(body.size, bytes.byteLength);
  assert.ok(body.mtimeMs > 0);
});

test("recovery list shows previous entries after a save; draft PUT/DELETE works", async () => {
  const v0 = await buildBlankDocx();
  const abs = await writeFixture("http/rec.docx", v0);
  void abs;
  // One save over an existing file → previous entry.
  const v1 = await buildBlankDocx();
  const saveRes = await fetch(
    `${base}/documents/save?path=${encodeURIComponent("http/rec.docx")}&baseRevision=${encodeURIComponent(revisionOf(v0))}`,
    { method: "PUT", body: v1 as unknown as BodyInit, headers: auth() },
  );
  assert.equal(saveRes.status, 200);

  const listRes = await fetch(
    `${base}/documents/recovery?path=${encodeURIComponent("http/rec.docx")}`,
    { headers: auth() },
  );
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.ok(list.entries.some((e: { kind: string }) => e.kind === "previous"));

  const draftRes = await fetch(
    `${base}/documents/draft?path=${encodeURIComponent("http/rec.docx")}`,
    { method: "PUT", body: v0 as unknown as BodyInit, headers: auth() },
  );
  assert.equal(draftRes.status, 200);
  const list2 = await (
    await fetch(`${base}/documents/recovery?path=${encodeURIComponent("http/rec.docx")}`, {
      headers: auth(),
    })
  ).json();
  assert.equal(list2.draft.revision, revisionOf(v0));

  const delRes = await fetch(
    `${base}/documents/draft?path=${encodeURIComponent("http/rec.docx")}`,
    { method: "DELETE", headers: auth() },
  );
  assert.equal(delRes.status, 200);
  const list3 = await (
    await fetch(`${base}/documents/recovery?path=${encodeURIComponent("http/rec.docx")}`, {
      headers: auth(),
    })
  ).json();
  assert.equal(list3.draft, undefined);
});

test("POST /documents/recovery/restore round-trip via HTTP", async () => {
  const v0 = await buildBlankDocx();
  await writeFixture("http/restore.docx", v0);
  const v1 = await buildBlankDocx();
  await fetch(
    `${base}/documents/save?path=${encodeURIComponent("http/restore.docx")}&baseRevision=${encodeURIComponent(revisionOf(v0))}`,
    { method: "PUT", body: v1 as unknown as BodyInit, headers: auth() },
  );
  const restoreRes = await fetch(`${base}/documents/recovery/restore`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({
      virtualPath: "http/restore.docx",
      revision: revisionOf(v0),
      baseRevision: revisionOf(v1),
    }),
  });
  assert.equal(restoreRes.status, 200);
  const body = await restoreRes.json();
  assert.equal(body.revision, revisionOf(v0));
});

test("charts: POST resolve returns a snapshot; artifact + snapshot endpoints guard keys", async () => {
  await writeFixture("http/chart-doc.mdx", Buffer.from("# Doc\n"));
  const spec = {
    version: 1,
    type: "bar",
    data: { categories: ["A"], series: [{ name: "s", values: [1] }] },
  };
  const res = await fetch(`${base}/documents/charts/resolve`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({ input: spec, documentPath: "http/chart-doc.mdx" }),
  });
  assert.equal(res.status, 200);
  const snap = await res.json();
  assert.equal(snap.version, 1);
  assert.equal(snap.engine.id, "echarts");
  assert.equal(snap.engine.version, "6.1.0");
  assert.equal(snap.id.length, 64);
  assert.deepEqual(snap.sources, []);

  const missing = await fetch(`${base}/documents/charts/resolve`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({ input: spec, documentPath: "http/nope.mdx" }),
  });
  assert.equal(missing.status, 404);

  const badKey = await fetch(`${base}/documents/charts/artifacts/zzz`, { headers: auth() });
  assert.equal(badKey.status, 422);
  const missKey = await fetch(`${base}/documents/charts/artifacts/${"a".repeat(64)}`, { headers: auth() });
  assert.equal(missKey.status, 404);
  const missSnap = await fetch(`${base}/documents/charts/artifacts/${"a".repeat(64)}/snapshot`, { headers: auth() });
  assert.equal(missSnap.status, 404);
  const noAuthArtifact = await fetch(`${base}/documents/charts/artifacts/${"a".repeat(64)}`);
  assert.equal(noAuthArtifact.status, 401);
});

test("charts: trailing segments are 404 and oversized bodies are 413 without draining", async () => {
  const extra = await fetch(`${base}/documents/charts/resolve/extra`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: "{}",
  });
  assert.equal(extra.status, 404);
  const junk = await fetch(`${base}/documents/charts/artifacts/${"a".repeat(64)}/junk`, {
    headers: auth(),
  });
  assert.equal(junk.status, 404);
  const deep = await fetch(`${base}/documents/charts/artifacts/${"a".repeat(64)}/snapshot/x`, {
    headers: auth(),
  });
  assert.equal(deep.status, 404);
  const big = Buffer.alloc(8 * 1024 * 1024 + 16, 0x61);
  const res = await fetch(`${base}/documents/charts/resolve`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: big,
  });
  assert.equal(res.status, 413);
  const body = await res.json();
  assert.equal(body.code, "too-large");
});

test("exports: GET /documents/exports/:key/snapshots returns the manifest and guards keys", async () => {
  await writeFixture("http/exp-doc.md", Buffer.from([
    "# Export",
    "",
    "```echarts",
    '{"version":1,"type":"bar","title":"Http","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}',
    "```",
  ].join("\n")));
  const start = await fetch(`${base}/documents/export-markdown`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: JSON.stringify({
      documentPath: "http/exp-doc.md",
      format: "html",
      paperSize: "a4",
      orientation: "auto",
    }),
  });
  assert.equal(start.status, 200);
  const { jobId } = await start.json() as { jobId: string };
  const deadline = Date.now() + 120_000;
  let job: { status: string; result?: { exportArtifactKey?: string; exportSnapshotKey?: string } };
  for (;;) {
    const poll = await fetch(`${base}/documents/jobs/${jobId}`, { headers: auth() });
    job = await poll.json() as typeof job;
    if (["done", "failed", "cancelled"].includes(job.status)) break;
    assert.ok(Date.now() < deadline, "export job timed out");
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(job.status, "done");
  const key = job.result?.exportSnapshotKey;
  assert.equal(typeof key, "string");
  assert.equal(key, job.result?.exportArtifactKey);

  const snapRes = await fetch(`${base}/documents/exports/${key}/snapshots`, { headers: auth() });
  assert.equal(snapRes.status, 200);
  const manifest = await snapRes.json() as {
    version: number;
    snapshots: Record<string, { chart: { title?: string } }>;
  };
  assert.equal(manifest.version, 1);
  assert.equal(manifest.snapshots["chart-0"].chart.title, "Http");

  const missing = await fetch(
    `${base}/documents/exports/${"c".repeat(32)}/snapshots`, { headers: auth() },
  );
  assert.equal(missing.status, 404);
  const badKey = await fetch(`${base}/documents/exports/zzz/snapshots`, { headers: auth() });
  assert.equal(badKey.status, 404);
  const extra = await fetch(`${base}/documents/exports/${key}/snapshots/x`, { headers: auth() });
  assert.equal(extra.status, 405);
  const noAuth = await fetch(`${base}/documents/exports/${key}/snapshots`);
  assert.equal(noAuth.status, 401);
});
