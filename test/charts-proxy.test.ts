import { cleanupIsolatedDocumentData } from "./support/isolated-document-data";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { NextRequest } from "next/server";
import { createInstance } from "i18next";
import en from "../src/i18n/locales/en.json";

const KEY = "a".repeat(64);
let server: http.Server;
let route: typeof import("../src/app/api/documents/[...op]/route");
const requests: string[] = [];

test.before(async () => {
  process.env.KB_PASSWORD = "";
  process.env.CABINET_CLOUD = "0";
  server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer test-doc-token");
    requests.push(req.url ?? "");
    if (req.url === `/documents/charts/artifacts/${KEY}/snapshot`) {
      res.writeHead(200, { "content-type": "application/json" }).end('{"version":1}');
    } else {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end("<svg/>");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.CABINET_DAEMON_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  route = await import("../src/app/api/documents/[...op]/route");
});

test.after(async () => {
  try {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    await cleanupIsolatedDocumentData();
  }
});

function get(op: string[]) {
  return route.GET(
    new NextRequest(`http://127.0.0.1/api/documents/${op.join("/")}`),
    { params: Promise.resolve({ op }) },
  );
}

test("Next chart artifact proxy accepts exactly three op segments", async () => {
  const response = await get(["charts", "artifacts", KEY]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/svg+xml");
  assert.equal(await response.text(), "<svg/>");
  assert.equal(requests.at(-1), `/documents/charts/artifacts/${KEY}`);
});

test("Next chart snapshot proxy accepts the fourth snapshot segment", async () => {
  const response = await get(["charts", "artifacts", KEY, "snapshot"]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { version: 1 });
  assert.equal(requests.at(-1), `/documents/charts/artifacts/${KEY}/snapshot`);
});

test("Next chart proxy rejects incomplete or trailing segments without forwarding", async () => {
  const before = requests.length;
  for (const op of [
    ["charts", "artifacts"],
    ["charts", "artifacts", KEY, "extra"],
    ["charts", "artifacts", KEY, "snapshot", "extra"],
  ]) {
    assert.equal((await get(op)).status, 404);
  }
  assert.equal(requests.length, before);
});

test("Next chart artifact proxy retains its authentication gate", async () => {
  const before = requests.length;
  process.env.KB_PASSWORD = "fixture-password";
  try {
    assert.equal((await get(["charts", "artifacts", KEY])).status, 401);
  } finally {
    process.env.KB_PASSWORD = "";
  }
  assert.equal(requests.length, before);
});

test("native chart failure feedback interpolates the saved asset path", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en }, defaultNS: "docxEditor", interpolation: { escapeValue: false } });
  assert.equal(
    i18n.t("tbChartAssetSaved", { path: "reports/revenue.chart.json" }),
    "Chart asset saved at reports/revenue.chart.json.",
  );
});
