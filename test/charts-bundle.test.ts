import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataParent = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-charts-bundle-"));
fs.cpSync(path.join("test", "support", "fixtures", "seed-cabinet"), dataParent, { recursive: true });
process.env.CABINET_DATA_DIR = dataParent;
process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
process.env.CABINET_DOC_TEST_OPS = "1";

let DATA_DIR: typeof import("../src/lib/storage/path-utils").DATA_DIR;
let CABINET_INTERNAL_DIR: typeof import("../src/lib/storage/path-utils").CABINET_INTERNAL_DIR;
let DocumentExportService: typeof import("../server/documents/charts/document-export").DocumentExportService;
let DocumentBroker: typeof import("../server/documents/broker").DocumentBroker;
let createChartResolveSession: typeof import("../server/documents/charts/resolve").createChartResolveSession;
let extractDocumentCharts: typeof import("../src/lib/charts/document").extractDocumentCharts;
type JobInfo = import("../src/lib/documents/types").JobInfo;
type DocumentBroker = import("../server/documents/broker").DocumentBroker;

const CSV = "quarter,rev\nQ1,10\nQ2,20\n";
const GEOJSON = JSON.stringify({
  type: "FeatureCollection",
  features: [{
    type: "Feature",
    properties: { name: "Alpha" },
    geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
  }],
});

const brokers: DocumentBroker[] = [];
function makeService() {
  const broker = new DocumentBroker({ concurrency: 2 });
  brokers.push(broker);
  return new DocumentExportService(broker);
}

async function waitJob(broker: DocumentBroker, jobId: string, timeoutMs = 60_000): Promise<JobInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = broker.jobInfo(jobId);
    if (info.status === "done" || info.status === "failed" || info.status === "cancelled") return info;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timed out (${info.status})`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function runExport(
  svc: InstanceType<typeof DocumentExportService>,
  broker: DocumentBroker,
  request: Record<string, unknown>,
): Promise<{ job: JobInfo; bytes: Buffer }> {
  const { jobId } = await svc.exportMarkdown(request as never);
  const job = await waitJob(broker, jobId);
  if (job.status !== "done") return { job, bytes: Buffer.alloc(0) };
  const key = job.result?.exportArtifactKey;
  assert.equal(typeof key, "string");
  const artifact = await svc.artifact(key as string);
  assert.ok(artifact);
  return { job, bytes: await fsp.readFile(artifact.absPath) };
}

async function unzip(bytes: Buffer) {
  const { default: JSZip } = await import("jszip");
  return JSZip.loadAsync(bytes);
}

async function zipText(zip: Awaited<ReturnType<typeof unzip>>, name: string): Promise<string> {
  const entry = zip.file(name);
  assert.ok(entry, `missing ${name}`);
  return entry.async("string");
}

test.before(async () => {
  ({ DATA_DIR, CABINET_INTERNAL_DIR } = await import("../src/lib/storage/path-utils"));
  ({ DocumentExportService } = await import("../server/documents/charts/document-export"));
  ({ DocumentBroker } = await import("../server/documents/broker"));
  ({ createChartResolveSession } = await import("../server/documents/charts/resolve"));
  ({ extractDocumentCharts } = await import("../src/lib/charts/document"));

  await fsp.mkdir(path.join(DATA_DIR, "exp", "sub"), { recursive: true });
  await fsp.mkdir(path.join(DATA_DIR, "exp", "a"), { recursive: true });
  await fsp.mkdir(path.join(DATA_DIR, "exp", "b"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "exp", "data.csv"), CSV);
  await fsp.writeFile(path.join(DATA_DIR, "exp", "shared.csv"), CSV);
  await fsp.writeFile(path.join(DATA_DIR, "exp", "regions.geojson"), GEOJSON);
  await fsp.writeFile(path.join(DATA_DIR, "exp", "map.csv"), "name,v\nAlpha,1\n");
  const refSpec = {
    version: 1, type: "line", title: "Ref",
    dataSource: { kind: "csv", path: "data.csv", bindings: { category: "quarter", value: "rev" } },
  };
  await fsp.writeFile(path.join(DATA_DIR, "exp", "c.chart.json"), JSON.stringify(refSpec));
  await fsp.writeFile(path.join(DATA_DIR, "exp", "a", "c.chart.json"), JSON.stringify({
    ...refSpec, title: "A", dataSource: { ...refSpec.dataSource, path: "../shared.csv" },
  }));
  await fsp.writeFile(path.join(DATA_DIR, "exp", "b", "c.chart.json"), JSON.stringify({
    ...refSpec, title: "B", dataSource: { ...refSpec.dataSource, path: "../shared.csv" },
  }));
  await fsp.writeFile(path.join(DATA_DIR, "exp", "sub", "page.md"), [
    "# Sub page",
    "",
    "```echarts",
    JSON.stringify({ version: 1, src: "../c.chart.json" }),
    "```",
    "",
  ].join("\n"));
});

test.after(async () => {
  for (const b of brokers) {
    for (const job of b.jobs.values()) {
      if (job.status === "queued" || job.status === "running") b.cancelJob(job.jobId);
    }
    await b.shutdown().catch(() => {});
  }
  await fsp.rm(dataParent, { recursive: true, force: true });
  await fsp.rm(path.join(CABINET_INTERNAL_DIR, "documents", "exports"), { recursive: true, force: true });
});

test("markdown references bundle embeds chart and data files under the archive root", async () => {
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/sub/page.md",
    format: "markdown",
    paperSize: "a4",
    orientation: "auto",
    sourceMode: "references",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const zip = await unzip(bytes);
  const names = Object.keys(zip.files).filter((n) => !n.endsWith("/"));
  assert.ok(names.every((n) => !path.isAbsolute(n) && !n.split("/").includes("..")), JSON.stringify(names));
  assert.ok(names.includes("page.md"), JSON.stringify(names));
  const chartNames = names.filter((n) => n.startsWith("charts/") && n.endsWith("-c.chart.json"));
  assert.equal(chartNames.length, 1, JSON.stringify(names));
  const dataNames = names.filter((n) => n.startsWith("data/") && n.endsWith("-data.csv"));
  assert.equal(dataNames.length, 1, JSON.stringify(names));
  assert.equal(await zipText(zip, dataNames[0]!), CSV, "data file must keep captured bytes");
  assert.ok(names.includes("cabinetCharts.json"));

  const doc = await zipText(zip, "page.md");
  assert.match(doc, new RegExp(`src\\W*\\./${chartNames[0]}`), doc);

  const chartJson = JSON.parse(await zipText(zip, chartNames[0]!)) as {
    dataSource?: { path?: string };
    src?: string;
  };
  assert.equal(chartJson.src, undefined, "nested refs must not be emitted");
  assert.equal(chartJson.dataSource?.path, `../${dataNames[0]}`);
});

test("bundle deduplicates shared data and disambiguates same-basename chart files", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "two.md"), [
    "# Two",
    "",
    "```echarts",
    JSON.stringify({ version: 1, src: "a/c.chart.json" }),
    "```",
    "",
    "```echarts",
    JSON.stringify({ version: 1, src: "b/c.chart.json" }),
    "```",
    "",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/two.md",
    format: "markdown",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const zip = await unzip(bytes);
  const names = Object.keys(zip.files).filter((n) => !n.endsWith("/"));
  const chartNames = names.filter((n) => n.startsWith("charts/") && n.endsWith("-c.chart.json"));
  assert.equal(chartNames.length, 2, JSON.stringify(names));
  assert.notEqual(chartNames[0], chartNames[1]);
  const shared = names.filter((n) => n.startsWith("data/") && n.endsWith("-shared.csv"));
  assert.equal(shared.length, 1, JSON.stringify(names));
  for (const chartName of chartNames) {
    const spec = JSON.parse(await zipText(zip, chartName)) as { dataSource?: { path?: string } };
    assert.equal(spec.dataSource?.path, `../${shared[0]}`);
  }
});

test("bundle stages geometry sources and unsaved self markdown tables", async () => {
  const table = "| quarter | rev |\n| --- | --- |\n| Q1 | 55 |\n";
  const geoChart = JSON.stringify({
    version: 1, type: "map", title: "Geo",
    dataSource: {
      kind: "csv", path: "map.csv", bindings: { category: "name", value: "v" },
      geometry: { path: "regions.geojson" },
    },
  });
  const tableChart = JSON.stringify({
    version: 1, type: "bar", title: "Self",
    dataSource: { kind: "markdown-table", path: "geo.md", bindings: { category: "quarter", value: "rev" } },
  });
  const content = ["# Geo", "", "```echarts", geoChart, "```", "", "```echarts", tableChart, "```", "", table].join("\n");
  await fsp.writeFile(path.join(DATA_DIR, "exp", "geo.md"), "# Geo\n\nstale table\n");
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/geo.md",
    content,
    format: "markdown",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const zip = await unzip(bytes);
  const names = Object.keys(zip.files).filter((n) => !n.endsWith("/"));
  const geo = names.filter((n) => n.startsWith("data/") && n.endsWith("-regions.geojson"));
  const csv = names.filter((n) => n.startsWith("data/") && n.endsWith("-map.csv"));
  const selfMd = names.filter((n) => n.startsWith("data/") && n.endsWith("-geo.md"));
  assert.equal(geo.length, 1, JSON.stringify(names));
  assert.equal(csv.length, 1, JSON.stringify(names));
  assert.equal(selfMd.length, 1, JSON.stringify(names));
  assert.equal(await zipText(zip, geo[0]!), GEOJSON);
  assert.equal(await zipText(zip, selfMd[0]!), content, "unsaved body must be captured");
  const doc = await zipText(zip, "geo.md");
  assert.match(doc, /dataSource"?\s*:\s*\{[^}]*data\//s, doc);
});

test("snapshot mode inlines charts and skips source files", async () => {
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/sub/page.md",
    format: "markdown",
    paperSize: "a4",
    orientation: "auto",
    sourceMode: "snapshot",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const zip = await unzip(bytes);
  const names = Object.keys(zip.files).filter((n) => !n.endsWith("/"));
  assert.ok(names.includes("page.md"));
  assert.ok(names.includes("cabinetCharts.json"));
  assert.ok(!names.some((n) => n.startsWith("charts/") || n.startsWith("data/")), JSON.stringify(names));
  const doc = await zipText(zip, "page.md");
  const [chart] = extractDocumentCharts(doc);
  assert.ok(chart, doc);
  const input = chart.input as { data?: { series?: { values: number[] }[] } };
  assert.deepEqual(input.data?.series?.[0]?.values, [10, 20]);
});

test("unzipped bundle resolves the same captured chart", async () => {
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/sub/page.md",
    format: "markdown",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const zip = await unzip(bytes);
  const manifest = JSON.parse(await zipText(zip, "cabinetCharts.json")) as {
    snapshots: Record<string, { chart: { data: { series: { values: number[] }[] } } }>;
  };

  const unpackDir = path.join(DATA_DIR, "unpacked");
  await fsp.rm(unpackDir, { recursive: true, force: true });
  for (const name of Object.keys(zip.files)) {
    if (name.endsWith("/")) continue;
    const target = path.join(unpackDir, name);
    assert.ok(!path.relative(unpackDir, target).startsWith(".."));
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, await zip.file(name)!.async("nodebuffer"));
  }

  const body = await fsp.readFile(path.join(unpackDir, "page.md"), "utf8");
  const charts = extractDocumentCharts(body);
  assert.equal(charts.length, 1);
  const session = await createChartResolveSession("unpacked/page.md");
  const snapshot = await session.resolve(charts[0]!.input, body);
  const resolved = snapshot.chart as { data: { series: { values: number[] }[] } };
  assert.deepEqual(
    resolved.data.series[0]?.values,
    manifest.snapshots["chart-0"]?.chart.data.series[0]?.values,
  );
});

test("captured source copies cannot mutate session state", async () => {
  const session = await createChartResolveSession("exp/sub/page.md");
  const body = await fsp.readFile(path.join(DATA_DIR, "exp", "sub", "page.md"), "utf8");
  const [chart] = extractDocumentCharts(body);
  await session.resolve(chart!.input, body);
  const first = session.capturedSources();
  assert.ok(first.length >= 1);
  const csvEntry = first.find((s) => s.virtualPath.endsWith("data.csv"));
  assert.ok(csvEntry);
  csvEntry!.bytes.fill(0);
  const second = session.capturedSources().find((s) => s.virtualPath.endsWith("data.csv"));
  assert.equal(second!.bytes.toString("utf8"), CSV);
});

test("invalid sourceMode is rejected", async () => {
  const svc = makeService();
  await assert.rejects(
    svc.exportMarkdown({
      documentPath: "exp/sub/page.md", format: "markdown",
      paperSize: "a4", orientation: "auto", sourceMode: "bogus",
    } as never),
    /sourceMode/i,
  );
  await assert.rejects(
    svc.exportMarkdown({
      documentPath: "exp/sub/page.md", format: "docx",
      paperSize: "a4", orientation: "auto", sourceMode: "snapshot",
    } as never),
    /sourceMode/i,
  );
});

test("missing chart sources fail the export", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "broken.md"), [
    "# B",
    "",
    "```echarts",
    JSON.stringify({ version: 1, src: "missing.chart.json" }),
    "```",
    "",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { jobId } = await svc.exportMarkdown({
    documentPath: "exp/broken.md", format: "markdown",
    paperSize: "a4", orientation: "auto",
  } as never);
  const job = await waitJob(broker, jobId);
  assert.equal(job.status, "failed");
  assert.match(job.error?.message ?? "", /not found|outside|unauthorized|invalid/i);
});

test("out-of-room symlink chart source is rejected", async () => {
  await fsp.mkdir(path.join(DATA_DIR, "roomB"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "roomB", ".cabinet"), "kind: room\nname: B\n");
  await fsp.writeFile(path.join(DATA_DIR, "roomB", "secret.csv"), "a,b\n1,2\n");
  await fsp.mkdir(path.join(DATA_DIR, "roomC"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "roomC", ".cabinet"), "kind: room\nname: C\n");
  await fsp.symlink(
    path.join(DATA_DIR, "roomB", "secret.csv"),
    path.join(DATA_DIR, "roomC", "linked.csv"),
  );
  await fsp.writeFile(path.join(DATA_DIR, "roomC", "doc.md"), [
    "# C",
    "",
    "```echarts",
    JSON.stringify({
      version: 1, type: "bar",
      dataSource: { kind: "csv", path: "linked.csv", bindings: { category: "a", value: "b" } },
    }),
    "```",
    "",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { jobId } = await svc.exportMarkdown({
    documentPath: "roomC/doc.md", format: "markdown",
    paperSize: "a4", orientation: "auto",
  } as never);
  const job = await waitJob(broker, jobId);
  assert.equal(job.status, "failed");
  assert.match(job.error?.message ?? "", /unauthorized|escapes|outside|invalid/i);
});
