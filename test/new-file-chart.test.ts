import { cleanupIsolatedDocumentData } from "./support/isolated-document-data";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/system/create-file/route";
import { DATA_DIR } from "../src/lib/storage/path-utils";
import { ORDER_SIDECAR } from "../src/lib/storage/order-store";
import { buildTree } from "../src/lib/storage/tree-builder";
import { CHART_TYPES } from "../src/lib/charts/catalog";
import { validateChart } from "../src/lib/charts/schema";
import { addKnowledgeSource, removeKnowledgeSource } from "../src/lib/knowledge-sources/store";
import { ChartService } from "../server/documents/charts/service";
import { DocumentBroker } from "../server/documents/broker";
import { DocumentError } from "../src/lib/documents/errors";
import { flushPendingCommits } from "../src/lib/history/engine";

let server: http.Server;
let broker: DocumentBroker;
let service: ChartService;
let requests = 0;
let forcedStatus: number | null = null;

test.before(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.copyFile(
    new URL("./support/fixtures/e2e-cabinet/.cabinet", import.meta.url),
    path.join(DATA_DIR, ".cabinet"),
  );
  broker = new DocumentBroker({ concurrency: 1 });
  service = new ChartService(broker, () => {});
  server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/documents/charts/create");
      assert.equal(req.headers.authorization, "Bearer test-doc-token");
      requests++;
      if (forcedStatus) {
        res.writeHead(forcedStatus, { "content-type": "application/json" }).end('{"error":"Creation denied"}');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString());
      const created = await service.create(input);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(created));
    } catch (error) {
      res.writeHead(error instanceof DocumentError ? error.httpStatus : 500, {
        "content-type": "application/json",
      }).end(JSON.stringify({ error: error instanceof Error ? error.message : "Failed" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.CABINET_DAEMON_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await broker.shutdown();
  await flushPendingCommits();
  await cleanupIsolatedDocumentData();
});

function create(body: Record<string, unknown>) {
  return POST(new NextRequest("http://localhost/api/system/create-file", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "chart", ...body }),
  }));
}

test("sidebar chart creation writes a valid starter, assigns order and appears in the tree", async () => {
  const response = await create({ parentPath: "Charts", name: "Revenue" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, path: "Charts/Revenue.chart.json", isPage: false });
  const spec = JSON.parse(await fs.readFile(path.join(DATA_DIR, "Charts/Revenue.chart.json"), "utf8"));
  assert.equal(spec.title, "Revenue");
  assert.equal(spec.type, "bar");
  assert.ok(validateChart(spec).ok);
  assert.match(await fs.readFile(path.join(DATA_DIR, "Charts", ORDER_SIDECAR), "utf8"), /Revenue\.chart\.json/);
  const tree = await buildTree(false, true);
  const serialized = JSON.stringify(tree);
  assert.ok(serialized.includes("Charts/Revenue.chart.json"));
});

test("sidebar chart creation supports every catalog type", async () => {
  for (const chartType of CHART_TYPES) {
    const response = await create({ parentPath: "Catalog", name: chartType, chartType });
    assert.equal(response.status, 200, `${chartType}: ${await response.clone().text()}`);
    const result = await response.json();
    const spec = JSON.parse(await fs.readFile(path.join(DATA_DIR, result.path), "utf8"));
    assert.equal(spec.type, chartType);
    assert.ok(validateChart(spec).ok, chartType);
  }
});

test("compound suffixes and duplicate names preserve the existing chart", async () => {
  const before = await fs.readFile(path.join(DATA_DIR, "Charts/Revenue.chart.json"), "utf8");
  const response = await create({ parentPath: "Charts", name: "Revenue.chart.json", chartType: "scatter" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).path, "Charts/Revenue-1.chart.json");
  assert.equal(await fs.readFile(path.join(DATA_DIR, "Charts/Revenue.chart.json"), "utf8"), before);
  const rootResponse = await create({ name: "Quarter.4.chart.json", chartType: "line" });
  assert.equal(rootResponse.status, 200);
  assert.equal((await rootResponse.json()).path, "Quarter.4.chart.json");
});

test("invalid chart types fail before calling the daemon or creating a directory", async () => {
  const before = requests;
  const response = await create({ parentPath: "Invalid", name: "Bad", chartType: "not-a-chart" });
  assert.equal(response.status, 400);
  assert.equal(requests, before);
  await assert.rejects(fs.access(path.join(DATA_DIR, "Invalid")));
});

test("chart creation preserves daemon denials and creates no file or ordering sidecar", async () => {
  try {
    for (const status of [403, 409, 422, 503]) {
      forcedStatus = status;
      const response = await create({ parentPath: "Denied", name: "Chart" });
      assert.equal(response.status, status);
      assert.equal((await response.json()).error, "Creation denied");
      await assert.rejects(fs.access(path.join(DATA_DIR, "Denied")));
    }
  } finally {
    forcedStatus = null;
  }
});

test("read-only mounts reject chart creation before forwarding or creating directories", async () => {
  const source = await addKnowledgeSource(".", {
    provider: "local",
    absPath: DATA_DIR,
    name: "Read only",
    policy: "read-only",
    surface: "inline",
    treePath: "ReadOnly",
  });
  try {
    const before = requests;
    const response = await create({ parentPath: "ReadOnly/Nested", name: "Chart" });
    assert.equal(response.status, 403);
    assert.equal(requests, before);
    await assert.rejects(fs.access(path.join(DATA_DIR, "ReadOnly")));
  } finally {
    await removeKnowledgeSource(".", source.id);
  }
});

test("symlink escapes cannot create charts or ordering metadata outside the cabinet", async () => {
  const outside = await fs.mkdtemp(path.join(path.dirname(DATA_DIR), "chart-outside-"));
  try {
    await fs.symlink(outside, path.join(DATA_DIR, "Outside"));
    const response = await create({ parentPath: "Outside", name: "Chart" });
    assert.equal(response.status, 401);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }
});
