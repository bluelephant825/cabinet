/**
 * Step-7a PDF generation tests: composition sources through the service,
 * preview caching, the publish conflict contract (output-modified / copy /
 * replace), asset authorization, theme concurrency, and offline rendering.
 *
 * Renders go through the real worker pool (takumi-pdf wasm); each takes a
 * few seconds.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFArray, PDFDocument, PDFRawStream } from "pdf-lib";
import zlib from "node:zlib";

import { DATA_DIR } from "../src/lib/storage/path-utils";
import { runOp } from "../server/documents/worker-ops";
import type { PdfGeometryResult } from "../src/lib/documents/types";
import { DocumentService } from "../server/documents/service";
import { DocumentBroker } from "../server/documents/broker";
import { DocumentError } from "../src/lib/documents/errors";
import { renderComposition } from "../server/documents/pdf-generation";
import type { JobInfo } from "../src/lib/documents/types";
import type { PdfComposition } from "../src/lib/documents/pdf-composition";
import { suspendRoomHistoryCommits } from "./support/room-history-guard";

suspendRoomHistoryCommits();

const TEMPLATES_DIR = path.join(__dirname, "../src/lib/documents/pdf-templates");

const services: DocumentService[] = [];
function makeService(): DocumentService {
  const s = new DocumentService(new DocumentBroker({ concurrency: 1 }));
  services.push(s);
  return s;
}
test.after(async () => {
  for (const s of services) await s.shutdown();
  await fs.rm(path.join(DATA_DIR, "docs", "gen"), { recursive: true, force: true });
  // Drop docs/ itself only if this run created it (empty ⇒ nothing else lives there).
  await fs.rmdir(path.join(DATA_DIR, "docs")).catch(() => {});
});

const loadTemplate = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(TEMPLATES_DIR, `${name}.json`), "utf8"));

async function waitJob(svc: DocumentService, jobId: string, timeoutMs = 90_000): Promise<JobInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = svc.jobStatus(jobId);
    if (info.status !== "queued" && info.status !== "running") return info;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timed out (${info.status})`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function putSource(
  svc: DocumentService,
  virtualPath: string,
  composition: Record<string, unknown>,
): Promise<void> {
  await svc.pdfCompositionSaveSource({ virtualPath, composition });
}

// ── templates render + publish ────────────────────────────────────────────

test("templates render to valid PDFs via publish", { timeout: 300_000 }, async () => {
  const svc = makeService();
  for (const name of ["blank", "invoice", "report"]) {
    const vp = `docs/gen/${name}.pdf.source.json`;
    await putSource(svc, vp, loadTemplate(name));
    const { jobId } = await svc.pdfCompositionRender({
      sourceVirtualPath: vp,
      mode: "publish",
    });
    const job = await waitJob(svc, jobId);
    assert.equal(job.status, "done", `${name}: ${JSON.stringify(job.error)}`);
    assert.ok(job.result?.virtualPath?.endsWith(`${name}.pdf`));
    assert.ok((job.result?.pageCount ?? 0) >= 1);

    const outAbs = path.join(DATA_DIR, `docs/gen/${name}.pdf`);
    const bytes = await fs.readFile(outAbs);
    assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-");
    const doc = await PDFDocument.load(bytes);
    assert.equal(doc.getPageCount(), job.result!.pageCount);

    const status = await svc.pdfCompositionStatus(vp);
    assert.equal(status.output?.stale, false);
    assert.equal(status.output?.modified, false);
  }
});

// ── preview cache ─────────────────────────────────────────────────────────

test("preview render caches by content key", { timeout: 120_000 }, async () => {
  const svc = makeService();
  const vp = "docs/gen/cache.pdf.source.json";
  await putSource(svc, vp, loadTemplate("blank"));

  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const origRun = broker.run.bind(broker);
  let renders = 0;
  broker.run = ((op: string, args: Record<string, unknown>, job?: never) => {
    if (op === "pdfCompositionRender") renders++;
    return origRun(op, args, job);
  }) as typeof broker.run;
  try {
    const first = await waitJob(svc, (await svc.pdfCompositionRender({
      sourceVirtualPath: vp, mode: "preview",
    })).jobId);
    assert.equal(first.status, "done", JSON.stringify(first.error));
    assert.match(first.result?.previewKey ?? "", /^[a-f0-9]{64}$/);
    assert.equal(first.result?.cached, false);
    assert.ok(first.result?.layout);
    assert.ok((first.result?.pageCount ?? 0) >= 1);
    assert.equal(typeof first.result?.sourceRevision, "string");
    assert.equal(renders, 1);

    const second = await waitJob(svc, (await svc.pdfCompositionRender({
      sourceVirtualPath: vp, mode: "preview",
    })).jobId);
    assert.equal(second.result?.cached, true);
    assert.equal(second.result?.previewKey, first.result?.previewKey);
    assert.deepEqual(second.result?.layout, first.result?.layout);
    assert.deepEqual(second.result?.compositionWarnings, first.result?.compositionWarnings);
    assert.equal(second.result?.pageCount, first.result?.pageCount);
    assert.equal(renders, 1, "cache hit must not spawn a render");

    // Preview bytes are streamable and are a real PDF.
    const file = await svc.pdfPreviewFile(first.result!.previewKey!);
    const bytes = await fs.readFile(file);
    assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-");
  } finally {
    broker.run = origRun;
  }
});

// ── publish conflict contract ─────────────────────────────────────────────

test("stale flag, output-modified conflict, copy + replace", { timeout: 300_000 }, async () => {
  const svc = makeService();
  const vp = "docs/gen/conflict.pdf.source.json";
  await putSource(svc, vp, loadTemplate("blank"));
  const pub = async (extra: Record<string, unknown> = {}) =>
    waitJob(svc, (await svc.pdfCompositionRender({
      sourceVirtualPath: vp, mode: "publish", ...extra,
    })).jobId);

  const first = await pub();
  assert.equal(first.status, "done", JSON.stringify(first.error));
  assert.equal(first.result?.virtualPath, "docs/gen/conflict.pdf");

  // Edit the source → status reports stale output.
  const edited = { ...loadTemplate("blank"), title: "Edited" };
  await putSource(svc, vp, edited);
  const st = await svc.pdfCompositionStatus(vp);
  assert.equal(st.output?.stale, true);
  assert.equal(st.output?.modified, false);

  // Externally modify the generated PDF → publish conflicts.
  const outAbs = path.join(DATA_DIR, "docs/gen/conflict.pdf");
  const doc = await PDFDocument.load(await fs.readFile(outAbs));
  doc.addPage();
  await fs.writeFile(outAbs, await doc.save());

  const st2 = await svc.pdfCompositionStatus(vp);
  assert.equal(st2.output?.modified, true);

  const conflict = await pub();
  assert.equal(conflict.status, "failed");
  assert.equal(conflict.error?.code, "conflict");
  assert.equal((conflict.error?.details as { reason?: string })?.reason, "output-modified");

  // saveAsCopy → collision-free " (2).pdf".
  const copy = await pub({ saveAsCopy: true });
  assert.equal(copy.status, "done", JSON.stringify(copy.error));
  assert.equal(copy.result?.virtualPath, "docs/gen/conflict (2).pdf");

  // replace → overwrites the hand-modified output.
  const replaced = await pub({ replace: true });
  assert.equal(replaced.status, "done", JSON.stringify(replaced.error));
  assert.equal(replaced.result?.virtualPath, "docs/gen/conflict.pdf");
  const st3 = await svc.pdfCompositionStatus(vp);
  assert.equal(st3.output?.stale, false);
  assert.equal(st3.output?.modified, false);
});

// ── failures ──────────────────────────────────────────────────────────────

test("missing source → not-found; non-source suffix → invalid", async () => {
  const svc = makeService();
  await assert.rejects(
    () => svc.pdfCompositionRender({ sourceVirtualPath: "docs/gen/nope.pdf.source.json", mode: "preview" }),
    (e: DocumentError) => e.code === "not-found",
  );
  await assert.rejects(
    () => svc.pdfCompositionRender({ sourceVirtualPath: "docs/gen/x.pdf", mode: "preview" }),
    (e: DocumentError) => e.code === "invalid",
  );
  await assert.rejects(
    () => svc.pdfCompositionStatus("docs/gen/nope.pdf.source.json"),
    (e: DocumentError) => e.code === "not-found",
  );
});

test("asset escaping the source folder → unauthorized", async () => {
  const svc = makeService();
  // ".." asset paths are caught by validation; a symlink inside the folder
  // resolving outside the cabinet passes validation but must fail the
  // service-side canonical-path authorization.
  const dir = path.join(DATA_DIR, "docs/gen");
  await fs.mkdir(dir, { recursive: true });
  const link = path.join(dir, "link.png");
  await fs.rm(link, { force: true });
  await fs.symlink("/etc/hosts", link);
  const composition = loadTemplate("blank") as unknown as PdfComposition;
  composition.assets = { logo: { path: "link.png" } };
  composition.body = [
    { type: "image", id: "img1", props: { asset: "logo", width: 64, height: 64 } },
  ];
  await putSource(svc, "docs/gen/escape.pdf.source.json", composition as never);
  await assert.rejects(
    () => svc.pdfCompositionRender({ sourceVirtualPath: "docs/gen/escape.pdf.source.json", mode: "preview" }),
    (e: DocumentError) => e.code === "unauthorized",
  );
  await fs.rm(link, { force: true });
});

// ── chart nodes (catalog 1.2.0) ─────────────────────────────────────────────

const INLINE_CHART = {
  version: 1,
  type: "bar",
  title: "Key metric",
  caption: "Chart caption probe",
  data: { categories: ["A", "B", "C"], series: [{ name: "v", values: [4, 7, 5] }] },
};

function compositionWith(nodes: Record<string, unknown>[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = loadTemplate("blank");
  return { ...base, body: nodes, ...overrides };
}

async function csvBackedChartComposition(): Promise<Record<string, unknown>> {
  const dir = path.join(DATA_DIR, "docs/gen");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "chart-sales.csv"), "quarter,rev\nQ1,10\nQ2,20\n");
  return compositionWith([{
    type: "chart",
    id: "chart-1",
    props: { height: 220 },
    data: {
      version: 1,
      type: "bar",
      title: "Sales",
      caption: "Worker chart caption",
      dataSource: { kind: "csv", path: "chart-sales.csv", bindings: { category: "quarter", value: "rev" } },
    },
  }]);
}

async function contentStreamText(doc: PDFDocument): Promise<string> {
  const parts: string[] = [];
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
    for (const ref of streams) {
      const stream = doc.context.lookup(ref);
      if (stream instanceof PDFRawStream) {
        const raw = Buffer.from(stream.getContents());
        try {
          parts.push(zlib.inflateSync(raw).toString("latin1"));
        } catch {
          parts.push(raw.toString("latin1"));
        }
      }
    }
  }
  return parts.join("\n");
}

test("chart nodes resolve, capture snapshots, and render through the worker", { timeout: 300_000 }, async () => {
  const svc = makeService();
  const vp = "docs/gen/charts.pdf.source.json";
  await putSource(svc, vp, await csvBackedChartComposition());
  const { jobId } = await svc.pdfCompositionRender({ sourceVirtualPath: vp, mode: "publish" });
  const job = await waitJob(svc, jobId);
  assert.equal(job.status, "done", JSON.stringify(job.error));
  assert.equal(job.result?.chartSnapshotIds?.length, 1, "one captured chart snapshot expected");
  assert.deepEqual(job.result?.warnings ?? [], [], "chart render must not warn");
  const outAbs = path.join(DATA_DIR, "docs/gen/charts.pdf");
  const bytes = await fs.readFile(outAbs);
  const doc = await PDFDocument.load(bytes);
  assert.ok(doc.getPageCount() >= 1);
  const content = await contentStreamText(doc);
  const pathOps = (content.match(/\s[lcm]\s/g) ?? []).length;
  assert.ok(pathOps > 20, `expected chart vector paths in the content stream, got ${pathOps}`);
  const geo = await runOp("pdfPageGeometry", { inputPath: outAbs }) as PdfGeometryResult;
  const text = geo.pages.flatMap((p) => p.textLines.map((l) => l.text)).join("\n");
  assert.ok(text.includes("Worker chart caption"), `caption missing from page text: ${text.slice(0, 200)}`);
});

test("chart source edits invalidate the preview key and snapshot ids", { timeout: 300_000 }, async () => {
  const svc = makeService();
  const vp = "docs/gen/chart-cache.pdf.source.json";
  await putSource(svc, vp, await csvBackedChartComposition());
  const first = await waitJob(svc, (await svc.pdfCompositionRender({ sourceVirtualPath: vp, mode: "preview" })).jobId);
  assert.equal(first.status, "done", JSON.stringify(first.error));
  const key1 = first.result?.previewKey;
  const snap1 = first.result?.chartSnapshotIds?.[0];
  assert.ok(key1 && snap1);

  await fs.writeFile(path.join(DATA_DIR, "docs/gen/chart-sales.csv"), "quarter,rev\nQ1,11\nQ2,21\n");
  const second = await waitJob(svc, (await svc.pdfCompositionRender({ sourceVirtualPath: vp, mode: "preview" })).jobId);
  assert.equal(second.status, "done", JSON.stringify(second.error));
  assert.notEqual(second.result?.previewKey, key1, "source edit must produce a new preview key");
  assert.notEqual(second.result?.chartSnapshotIds?.[0], snap1, "source edit must produce a new snapshot id");
});

test("missing or invalid chart sources fail before a render job spawns", async () => {
  const svc = makeService();
  const vp = "docs/gen/chart-missing.pdf.source.json";
  await putSource(svc, vp, compositionWith([{
    type: "chart",
    id: "chart-1",
    data: {
      version: 1,
      type: "bar",
      dataSource: { kind: "csv", path: "nope.csv", bindings: { category: "a", value: "b" } },
    },
  }]));
  await assert.rejects(
    () => svc.pdfCompositionRender({ sourceVirtualPath: vp, mode: "preview" }),
    (e: DocumentError) => e.code === "not-found",
  );
});

test("legacy graph nodes are rejected with an explicit message", async () => {
  const svc = makeService();
  await assert.rejects(
    () => svc.pdfCompositionSaveSource({
      virtualPath: "docs/gen/legacy.pdf.source.json",
      composition: compositionWith([{ type: "graph", id: "g1", data: { data: [{ label: "A", value: 1 }] } }]),
    }),
    (e: DocumentError) =>
      e.code === "invalid" &&
      JSON.stringify(e.details).includes("graph") &&
      JSON.stringify(e.details).includes("chart"),
  );
});

test("in-memory renders draw all ten chart families plus captions, columns, and landscape", { timeout: 180_000 }, async () => {
  const families: Record<string, unknown>[] = [
    { type: "chart", id: "c-bar", data: INLINE_CHART },
    { type: "chart", id: "c-line", data: { version: 1, type: "line", data: { categories: ["Pneumonoultramicroscopicsilicovolcanoconiosis", "B"], series: [{ name: "s", values: [1, 3] }] } } },
    { type: "chart", id: "c-area", data: { version: 1, type: "area", data: { categories: ["A", "B"], series: [{ name: "s", values: [1, 3] }] } } },
    { type: "chart", id: "c-pie", data: { version: 1, type: "pie", data: { categories: ["A", "B"], series: [{ name: "s", values: [1, 3] }] } } },
    { type: "chart", id: "c-donut", data: { version: 1, type: "donut", data: { categories: ["A", "B"], series: [{ name: "s", values: [1, 3] }] } } },
    { type: "chart", id: "c-scatter", data: { version: 1, type: "scatter", data: { series: [{ name: "s", points: [[1, 2], [3, 4]] }] } } },
    { type: "chart", id: "c-radar", data: { version: 1, type: "radar", data: { indicators: [{ name: "A", max: 10 }, { name: "B", max: 10 }], series: [{ name: "s", values: [1, 2] }] } } },
    { type: "chart", id: "c-heat", data: { version: 1, type: "heatmap", data: { xCategories: ["a", "b"], yCategories: ["x"], values: [[0, 0, 1], [1, 0, 2]] } } },
    { type: "chart", id: "c-tree", data: { version: 1, type: "treemap", data: { nodes: [{ name: "root", value: 5, children: [{ name: "leaf", value: 5 }] }] } } },
    {
      type: "chart",
      id: "c-map",
      data: {
        version: 1,
        type: "map",
        data: {
          geometry: { type: "FeatureCollection", features: [{ type: "Feature", properties: { name: "Region" }, geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] } }] },
          regions: [{ name: "Region", value: 2 }],
        },
      },
    },
  ];
  const colChart = {
    type: "chart", id: "c-col",
    data: { version: 1, type: "bar", data: { categories: ["A", "B"], series: [{ name: "s", values: [1, 2] }] } },
  };
  const tableChart = { ...INLINE_CHART, type: "bar" };
  const composition = compositionWith(
    [
      ...families,
      { type: "columns", id: "cols", props: { gap: 18 }, children: [colChart, { type: "text", id: "col-t", props: { text: "narrow" } }] },
      { type: "chart", id: "c-table", props: { showDataTable: true }, data: tableChart },
    ],
    { page: { size: "A4", orientation: "landscape", margins: { top: 56, right: 48, bottom: 56, left: 48 } } },
  ) as unknown as PdfComposition;
  const result = await renderComposition({ composition, assetsDir: os.tmpdir(), mode: "preview" });
  assert.ok(result.pageCount >= 1);
  const chartWarnings = result.warnings.filter((w) => w.code === "missing-chart-data" || w.code === "chart-render");
  assert.deepEqual(chartWarnings, [], JSON.stringify(chartWarnings));
});

test("unprepared source-backed charts surface missing-chart-data, never fs access", { timeout: 120_000 }, async () => {
  const composition = compositionWith([{
    type: "chart",
    id: "c-ref",
    data: { version: 1, src: "charts/missing.chart.json" },
  }]) as unknown as PdfComposition;
  const result = await renderComposition({ composition, assetsDir: os.tmpdir(), mode: "preview" });
  assert.ok(result.warnings.some((w) => w.code === "missing-chart-data" && w.nodeId === "c-ref"));
});

test("publish fails hard on missing or render-failed charts", { timeout: 120_000 }, async () => {
  const composition = compositionWith([{
    type: "chart",
    id: "c-ref",
    data: { version: 1, src: "charts/missing.chart.json" },
  }]) as unknown as PdfComposition;
  await assert.rejects(
    () => renderComposition({ composition, assetsDir: os.tmpdir(), mode: "publish" }),
    (e: DocumentError) => e.code === "invalid" && e.message.includes("c-ref"),
  );
});

// ── renderer-level: themes concurrent + offline ───────────────────────────

test("concurrent renders with different themes stay isolated; fetch disabled", { timeout: 120_000 }, async () => {
  const base = loadTemplate("report") as unknown as PdfComposition;
  const a = { ...base, theme: "professional" };
  const b = { ...base, theme: "elegant" };
  const assetsDir = os.tmpdir();
  const originalFetch = globalThis.fetch;
  // Offline: any network attempt during render must throw.
  globalThis.fetch = (() => {
    throw new Error("network disabled in test");
  }) as typeof fetch;
  try {
    const [ra, rb] = await Promise.all([
      renderComposition({ composition: a, assetsDir, mode: "preview" }),
      renderComposition({ composition: b, assetsDir, mode: "preview" }),
    ]);
    assert.ok(ra.pageCount >= 1 && rb.pageCount >= 1);
    assert.notDeepEqual(ra.bytes, rb.bytes, "different themes must produce different bytes");
    assert.ok((ra.bytes?.byteLength ?? 0) > 1000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
