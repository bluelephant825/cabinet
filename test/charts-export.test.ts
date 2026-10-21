import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataParent = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-charts-exp-"));
fs.cpSync(path.join("test", "support", "fixtures", "seed-cabinet"), dataParent, { recursive: true });
process.env.CABINET_DATA_DIR = dataParent;
process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
process.env.CABINET_DOC_TEST_OPS = "1";
// The chart HTML runtime is a build artifact — always rebuild it into a
// test-owned resource root (never reuse a stale dist/ bundle). Other resource
// subdirs (pdf-fonts, etc.) are symlinked so docResourceDir keeps working.
const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-chart-rt-"));
for (const entry of fs.readdirSync("resources/documents")) {
  if (entry !== "charts") {
    fs.symlinkSync(path.resolve("resources/documents", entry), path.join(runtimeRoot, entry));
  }
}
fs.mkdirSync(path.join(runtimeRoot, "charts"), { recursive: true });
process.env.CABINET_DOC_RESOURCES_DIR = runtimeRoot;

let DATA_DIR: typeof import("../src/lib/storage/path-utils").DATA_DIR;
let CABINET_INTERNAL_DIR: typeof import("../src/lib/storage/path-utils").CABINET_INTERNAL_DIR;
let DocumentExportService: typeof import("../server/documents/charts/document-export").DocumentExportService;
let prepareChartDocument: typeof import("../server/documents/charts/document-export").prepareChartDocument;
let DocumentBroker: typeof import("../server/documents/broker").DocumentBroker;
let repairDocxChartMedia: typeof import("../server/documents/export-myst").repairDocxChartMedia;
let extractDocumentCharts: typeof import("../src/lib/charts/document").extractDocumentCharts;
let continuationPrefix: typeof import("../src/lib/charts/document").continuationPrefix;
type JobInfo = import("../src/lib/documents/types").JobInfo;
type DocumentBroker = import("../server/documents/broker").DocumentBroker;

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const CSV = "quarter,rev\nQ1,10\nQ2,20\n";

const brokers: DocumentBroker[] = [];
function makeService() {
  const broker = new DocumentBroker({ concurrency: 2 });
  brokers.push(broker);
  return new DocumentExportService(broker);
}

async function waitJob(broker: DocumentBroker, jobId: string, timeoutMs = 120_000): Promise<JobInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = broker.jobInfo(jobId);
    if (info.status === "done" || info.status === "failed" || info.status === "cancelled") return info;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timed out (${info.status})`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

test.before(async () => {
  ({ DATA_DIR, CABINET_INTERNAL_DIR } = await import("../src/lib/storage/path-utils"));
  ({ DocumentExportService, prepareChartDocument } = await import("../server/documents/charts/document-export"));
  ({ DocumentBroker } = await import("../server/documents/broker"));
  ({ repairDocxChartMedia } = await import("../server/documents/export-myst"));
  ({ extractDocumentCharts, continuationPrefix } = await import("../src/lib/charts/document"));

  // The chart runtime is a build artifact; build it once into the test-owned
  // resource root so exports never embed a stale bundle.
  const runtime = path.join(runtimeRoot, "charts", "chart-runtime.js");
  const { build } = await import("esbuild");
  const atAlias = {
    name: "at-alias",
    setup(b: { onResolve: (f: { filter: RegExp }, cb: (a: { path: string }) => { path: string } | null) => void }) {
      b.onResolve({ filter: /^@\// }, (a) => {
        const base = path.resolve("src", a.path.slice(2));
        for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
          if (fs.existsSync(c)) return { path: c };
        }
        return null;
      });
    },
  };
  await build({
    bundle: true, format: "iife", platform: "browser", target: "es2020",
    entryPoints: ["src/lib/charts/html-runtime.ts"],
    outfile: runtime, plugins: [atAlias], logLevel: "warning",
  });

  await fsp.mkdir(path.join(DATA_DIR, "exp"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "exp", "sales.csv"), CSV);
  await fsp.writeFile(path.join(DATA_DIR, "exp", "pic.png"), PNG_1PX);
  await fsp.writeFile(path.join(DATA_DIR, "exp", "ref.chart.json"), JSON.stringify({
    version: 1, type: "line", title: "Ref line",
    dataSource: { kind: "csv", path: "sales.csv", bindings: { category: "quarter", value: "rev" } },
  }));
});

test.after(async () => {
  for (const b of brokers) {
    for (const job of b.jobs.values()) {
      if (job.status === "queued" || job.status === "running") b.cancelJob(job.jobId);
    }
    await b.shutdown().catch(() => {});
  }
  await fsp.rm(dataParent, { recursive: true, force: true });
  await fsp.rm(runtimeRoot, { recursive: true, force: true });
  await fsp.rm(path.join(CABINET_INTERNAL_DIR, "documents", "exports"), { recursive: true, force: true });
});

// ── pure extraction ────────────────────────────────────────────────────────

test("extractDocumentCharts finds fences and mdx with stable offsets", () => {
  const md = [
    "# T",
    "",
    "```echarts",
    '{"version":1,"type":"bar","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}',
    "```",
    "",
    'mid <Chart spec={{"version":1,"type":"line","data":{"categories":["A"],"series":[{"name":"s","values":[2]}]}}} height={240} /> end',
  ].join("\n");
  const charts = extractDocumentCharts(md);
  assert.equal(charts.length, 2);
  assert.equal(charts[0].format, "fence");
  assert.equal(charts[1].format, "mdx");
  assert.equal(charts[1].height, 240);
  assert.equal(md.slice(charts[0].start, charts[0].end).startsWith("```echarts"), true);
  assert.equal(charts[0].index, 0);
  assert.equal(charts[1].index, 1);
});

test("extractDocumentCharts handles tilde and 4+ backtick fences", () => {
  const spec = '{"version":1,"type":"bar","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}';
  const md = `~~~echarts\n${spec}\n~~~\n\n\`\`\`\`echarts\n${spec}\n\`\`\`\`\n`;
  const charts = extractDocumentCharts(md);
  assert.equal(charts.length, 2);
  assert.equal(charts[0].format, "fence");
  assert.equal(charts[1].format, "fence");
});

test("extractDocumentCharts skips inline code and <Chart> inside code blocks", () => {
  const spec = '{"version":1,"type":"bar","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}';
  const md = [
    "`<Chart spec={{\"version\":1}} />` inline example",
    "",
    "```json",
    `{"note":"<Chart spec={{\\"version\\":1}} />", "chart": ${spec}}`,
    "```",
    "",
    "```echarts",
    spec,
    "```",
  ].join("\n");
  const charts = extractDocumentCharts(md);
  assert.equal(charts.length, 1);
  assert.equal(charts[0].format, "fence");
});

test("extractDocumentCharts throws explicit validation errors", () => {
  assert.throws(
    () => extractDocumentCharts("```echarts\n{not json}\n```\n"),
    /failed validation/,
  );
  assert.throws(
    () => extractDocumentCharts('<Chart spec={"bogus":true} />'),
    /failed validation/,
  );
});

test("extractDocumentCharts keeps list/blockquote container positions", () => {
  const spec = '{"version":1,"type":"bar","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}';
  const md = `- item\n  \`\`\`echarts\n  ${spec}\n  \`\`\`\n\n> quote\n> \`\`\`echarts\n> ${spec}\n> \`\`\`\n`;
  const charts = extractDocumentCharts(md);
  assert.equal(charts.length, 2);
  assert.equal(continuationPrefix(md, charts[0].start), "  ");
  assert.equal(continuationPrefix(md, charts[1].start), "> ");
});

// ── prepareChartDocument ───────────────────────────────────────────────────

test("prepareChartDocument resolves charts, splits frontmatter, stages images", async () => {
  const doc = [
    "---",
    "title: Export Me",
    "---",
    "# Body",
    "",
    "```echarts",
    '{"version":1,"type":"bar","title":"Revenue","dataSource":{"kind":"csv","path":"sales.csv","bindings":{"category":"quarter","value":"rev"}}}',
    "```",
    "",
    "![pic](pic.png)",
  ].join("\n");
  await fsp.writeFile(path.join(DATA_DIR, "exp", "export.md"), doc);
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-prep-"));
  try {
    const prepared = await prepareChartDocument({ documentPath: "exp/export.md", stagingDir: staging });
    assert.equal(prepared.version, 1);
    assert.equal(prepared.title, "Export Me");
    assert.equal(prepared.charts.length, 1);
    assert.equal(prepared.charts[0].snapshot.chart.type, "bar");
    assert.ok(!("dataSource" in prepared.charts[0].snapshot.chart));
    assert.equal(prepared.assets.length, 1);
    assert.equal(prepared.assets[0].mime, "image/png");
    assert.equal(await fsp.readFile(prepared.assets[0].inputPath).then((b) => b.equals(PNG_1PX)), true);
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
});

test("prepareChartDocument uses live content for unsaved edits", async () => {
  const prepared = await prepareChartDocument({
    documentPath: "exp/export.md",
    documentContent: "# Draft\n\n```echarts\n{\"version\":1,\"type\":\"bar\",\"data\":{\"categories\":[\"A\"],\"series\":[{\"name\":\"s\",\"values\":[3]}]}}\n```\n",
    stagingDir: await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-prep-")),
  });
  assert.equal(prepared.charts.length, 1);
  assert.equal(prepared.title, "export");
});

test("prepareChartDocument rejects external images", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "external.md"), "# X\n\n![r](https://evil.example/x.png)\n");
  await assert.rejects(
    prepareChartDocument({
      documentPath: "exp/external.md",
      stagingDir: await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-prep-")),
    }),
    /network access/,
  );
});

test("prepareChartDocument rejects out-of-room symlinks", async () => {
  await fsp.mkdir(path.join(DATA_DIR, "roomB"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "roomB", ".cabinet"), "kind: room\nname: B\n");
  await fsp.writeFile(path.join(DATA_DIR, "roomB", "secret.png"), PNG_1PX);
  await fsp.mkdir(path.join(DATA_DIR, "roomC"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "roomC", ".cabinet"), "kind: room\nname: C\n");
  await fsp.symlink(
    path.join(DATA_DIR, "roomB", "secret.png"),
    path.join(DATA_DIR, "roomC", "linked.png"),
  );
  await fsp.writeFile(path.join(DATA_DIR, "roomC", "doc.md"), "# C\n\n![x](linked.png)\n");
  await assert.rejects(
    prepareChartDocument({
      documentPath: "roomC/doc.md",
      stagingDir: await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-prep-")),
    }),
    /unauthorized|escapes|outside|room/i,
  );
});

// ── service export jobs ────────────────────────────────────────────────────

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

test("export-markdown produces a DOCX with embedded chart PNG, alt text and snapshots", async () => {
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/export.md",
    format: "docx",
    paperSize: "a4",
    orientation: "portrait",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  assert.equal(job.result?.contentType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.ok((job.result?.snapshotIds ?? []).length === 1);

  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const media = Object.keys(zip.files).filter((n) => n.startsWith("word/media/"));
  assert.ok(media.length >= 2, `expected chart + image media, got ${JSON.stringify(media)}`);
  const xml = await zip.file("word/document.xml")!.async("string");
  assert.match(xml, /descr="Revenue"/);
  const charts = zip.file("customXml/cabinetCharts.json");
  assert.ok(charts, "customXml/cabinetCharts.json missing");
  const snapshots = JSON.parse(await charts!.async("string")) as { snapshots: Record<string, { chart: { type: string } }> };
  assert.equal(snapshots.snapshots["chart-0"].chart.type, "bar");
  const types = await zip.file("[Content_Types].xml")!.async("string");
  assert.match(types, /cabinetCharts\.json/);
});

test("export-markdown tex bundle includes assets", async () => {
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/export.md",
    format: "tex",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  assert.match(job.result?.filename ?? "", /\.zip$/);
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files);
  const texName = names.find((n) => n.endsWith(".tex"));
  assert.ok(texName, JSON.stringify(names));
  const tex = await zip.file(texName!)!.async("string");
  const refs = [...tex.matchAll(/\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g)].map((m) => m[1]);
  assert.ok(refs.length >= 1, "expected at least one includegraphics");
  for (const ref of refs) {
    assert.ok(names.includes(ref!), `TeX reference ${ref} missing from bundle: ${names}`);
    assert.ok(!path.isAbsolute(ref!) && !ref!.split("/").includes(".."));
  }
  assert.ok(names.every((n) => !path.isAbsolute(n)), JSON.stringify(names));
  assert.ok(names.includes("cabinetCharts.json"));
});

test("export-markdown html is offline, sanitized and carries chart payload", async () => {
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/export.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const html = bytes.toString("utf8");
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /data-cabinet-chart-payload/);
  assert.match(html, /cabinet-chart-static/);
  assert.match(html, /data:image\/svg\+xml;base64/);
  assert.match(html, /data:image\/png;base64/);
  assert.doesNotMatch(html, /src="https?:\/\//);
  assert.doesNotMatch(html, /<\s*script[^>]*src=/i);
  assert.doesNotMatch(html, /\\u003cChart/i); // payload source never contains raw spec markup
});

test("export-markdown keeps empty no-chart documents working", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "plain.md"), "# Just text\n\nHello.\n");
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job } = await runExport(svc, broker, {
    documentPath: "exp/plain.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  assert.deepEqual(job.result?.snapshotIds ?? [], []);
});

test("concurrent exports do not touch each other's scratch", async () => {
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const [a, b] = await Promise.all([
    (async () => {
      const { jobId } = await svc.exportMarkdown({ documentPath: "exp/export.md", format: "html", paperSize: "a4", orientation: "auto" } as never);
      return waitJob(broker, jobId);
    })(),
    (async () => {
      const { jobId } = await svc.exportMarkdown({ documentPath: "exp/plain.md", format: "html", paperSize: "a4", orientation: "auto" } as never);
      return waitJob(broker, jobId);
    })(),
  ]);
  assert.equal(a.status, "done", JSON.stringify(a.error));
  assert.equal(b.status, "done", JSON.stringify(b.error));
  assert.notEqual(a.result?.exportArtifactKey, b.result?.exportArtifactKey);
});

test("export uses the captured snapshot, not a later source edit", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "snap.md"), [
    "# S",
    "",
    "```echarts",
    '{"version":1,"type":"bar","title":"Snap","dataSource":{"kind":"csv","path":"sales.csv","bindings":{"category":"quarter","value":"rev"}}}',
    "```",
  ].join("\n"));
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-prep-"));
  const prepared = await prepareChartDocument({ documentPath: "exp/snap.md", stagingDir: staging });
  await fsp.writeFile(path.join(DATA_DIR, "exp", "sales.csv"), "quarter,rev\nQ1,99\nQ2,88\n");
  const resolved = prepared.charts[0].snapshot.chart as { data: { series: { values: number[] }[] } };
  assert.deepEqual(resolved.data.series[0].values, [10, 20]);
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.writeFile(path.join(DATA_DIR, "exp", "sales.csv"), CSV);
});

test("export-markdown rejects unknown formats and bad document paths", async () => {
  const svc = makeService();
  await assert.rejects(
    svc.exportMarkdown({ documentPath: "exp/export.md", format: "rtf" } as never),
    /Unsupported export format/,
  );
  await assert.rejects(
    svc.exportMarkdown({ documentPath: "exp/missing.md", format: "html", paperSize: "a4", orientation: "auto" } as never),
    /not found|Not found/i,
  );
});

// ── presentation fidelity ──────────────────────────────────────────────────

const FIDELITY_SPEC_1 =
  '{"version":1,"type":"bar","title":"T1","caption":"Cap One","altText":"Alt One","description":"Desc One","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}';
const FIDELITY_SPEC_2 =
  '{"version":1,"type":"bar","title":"T2","caption":"Cap Two","altText":"Alt Two","description":"Desc Two","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}';

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

async function writeFidelityDoc(): Promise<void> {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "fidelity.md"), [
    "# F",
    "",
    "![p][pic]",
    "",
    "```echarts",
    FIDELITY_SPEC_1,
    "```",
    "",
    `![d](data:image/png;base64,${TINY_PNG})`,
    "",
    "![p][pic]",
    "",
    "```echarts",
    FIDELITY_SPEC_2,
    "```",
    "",
    "[pic]: pic.png",
  ].join("\n"));
}

test("DOCX export uses altText/caption (never description), logical width and ordered chart media", async () => {
  await writeFidelityDoc();
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/fidelity.md",
    format: "docx",
    paperSize: "a4",
    orientation: "portrait",
    includeChartDataTables: true,
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));

  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file("word/document.xml")!.async("string");

  const first = xml.indexOf('descr="Alt One"');
  const second = xml.indexOf('descr="Alt Two"');
  assert.ok(first > 0 && second > first, "both chart alts in source order");
  assert.match(xml, /title="Cap One"/);
  assert.match(xml, /title="Cap Two"/);
  assert.doesNotMatch(xml, /descr="(T1|Desc One)"/, "title/description must not be used as alt");

  // Physical extent must be the logical figure width, not the 3x raster width.
  const drawings = xml.match(/<w:drawing>[\s\S]*?<\/w:drawing>/g) ?? [];
  const chartDrawing = drawings.find((d) => d.includes('descr="Alt One"'));
  assert.ok(chartDrawing, "expected the first chart drawing");
  const extent = /<wp:extent\s+cx="(\d+)"\s+cy="(\d+)"\s*\/>/.exec(chartDrawing!);
  assert.ok(extent, "expected a drawing extent");
  const widthPx = Math.floor(((11906 - 2880) / 1440) * 96);
  const expectedEmu = Math.round((widthPx / 96) * 914400);
  assert.ok(
    Math.abs(Number(extent![1]) - expectedEmu) <= expectedEmu * 0.05,
    `extent ${extent![1]} should be ≈${expectedEmu} EMU (logical width, not raster)`,
  );
  assert.ok(
    Number(extent![2]) < expectedEmu,
    "chart height should be proportional, not the raster height",
  );

  // Optional data table: both chart tables land as w:tbl with escaped cells.
  const tables = xml.match(/<w:tbl>/g) ?? [];
  assert.ok(tables.length >= 2, `expected chart data tables, got ${tables.length}`);
  assert.match(xml, /<w:t[^>]*>category<\/w:t>/);
  assert.match(xml, /<w:t[^>]*>s<\/w:t>/);

  // Ordinary repeated images keep their own (empty) docPr — chart alt never
  // migrates onto the image drawings.
  const docPrAlts = (xml.match(/descr="[^"]+"/g) ?? []).filter((d) => d !== 'descr=""');
  assert.deepEqual(docPrAlts.sort(), ['descr="Alt One"', 'descr="Alt Two"'].sort());

  // Embedded media must contain the exact original bytes — upstream pads the
  // buffer, and patchDocx replaces media parts with bounded exact content.
  const relsXml = await zip.file("word/_rels/document.xml.rels")!.async("string");
  const relTargets = new Map(
    [...relsXml.matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)]
      .map((m) => [m[1]!, m[2]!] as const),
  );
  const picBytes = await fsp.readFile(path.join(DATA_DIR, "exp", "pic.png"));
  const tinyBytes = Buffer.from(TINY_PNG, "base64");
  const checked: string[] = [];
  for (const drawing of drawings) {
    const rid = /r:embed="([^"]+)"/.exec(drawing)?.[1];
    const target = rid ? relTargets.get(rid) : undefined;
    const part = target ? zip.file(`word/${target}`) : null;
    if (!part) continue;
    const media = await part.async("nodebuffer");
    if (/descr="Alt One"|descr="Alt Two"/.test(drawing)) {
      const { renderChartPng } = await import("../server/documents/charts/png");
      const chartXml = drawing.includes('descr="Alt One"') ? FIDELITY_SPEC_1 : FIDELITY_SPEC_2;
      const widthPx = Math.floor(((11906 - 2880) / 1440) * 96);
      const expected = await renderChartPng(JSON.parse(chartXml), {
        width: widthPx,
        height: Math.round(widthPx * 0.55),
        theme: "light",
      });
      assert.deepEqual(
        [...media],
        [...expected],
        "chart media must be the exact rendered PNG, not padded backing bytes",
      );
      checked.push("chart");
    } else if (media.equals(picBytes)) {
      checked.push("pic");
    } else if (media.equals(tinyBytes)) {
      checked.push("dataurl");
    } else {
      assert.fail(`unclassified media part (${media.length} bytes) in a body drawing`);
    }
  }
  assert.equal(checked.filter((c) => c === "chart").length, 2);
  assert.equal(checked.filter((c) => c === "pic").length, 2);
  assert.equal(checked.filter((c) => c === "dataurl").length, 1);
});

test("export-markdown html uses caption/alt/description distinctly and omits runtime without charts", async () => {
  await writeFidelityDoc();
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/fidelity.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
    includeChartDataTables: true,
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const html = bytes.toString("utf8");
  assert.match(html, /<figcaption>Cap One<\/figcaption>/);
  assert.match(html, /alt="Alt One"/);
  assert.match(html, /cabinet-chart-desc-0">Desc One</);
  assert.match(html, /cabinet-chart-data/);
  assert.match(html, /<td>A<\/td>/);

  const plain = await runExport(svc, broker, {
    documentPath: "exp/plain.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(plain.job.status, "done", JSON.stringify(plain.job.error));
  const plainHtml = plain.bytes.toString("utf8");
  assert.doesNotMatch(plainHtml, /<script/, "chart-free export must carry no script");
  assert.match(plainHtml, /script-src 'none'/);
});

test("export-markdown escapes malicious chart metadata in html output", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "evil.md"), [
    "# E",
    "",
    "```echarts",
    '{"version":1,"type":"bar","title":"X","caption":"<img src=x onerror=alert(1)>","altText":"<b onmouseover=alert(1)>","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}',
    "```",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/evil.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const html = bytes.toString("utf8");
  assert.doesNotMatch(html, /<img src=x onerror/);
  assert.doesNotMatch(html, /alt="<b /);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("MyST export treats chart metadata and table cells as literal text", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "literal.md"), [
    "# L",
    "",
    "```echarts",
    JSON.stringify({
      version: 1,
      type: "bar",
      caption: "Cap ::: with ![x](../../x.png) and $a$",
      data: {
        categories: ["![x](../../x.png)", "a|b"],
        series: [{ name: "<img src=x>", values: [1, 2] }],
      },
    }),
    "```",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/literal.md",
    format: "docx",
    paperSize: "a4",
    orientation: "portrait",
    includeChartDataTables: true,
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file("word/document.xml")!.async("string");
  assert.match(xml, /!\[x\]\(\.\.\/\.\.\/x\.png\)/);
  assert.match(xml, /&lt;img src=x&gt;/);
  assert.match(xml, /a\|b/);
  assert.match(xml, /Cap /);
  const drawings = xml.match(/<w:drawing>/g) ?? [];
  assert.equal(drawings.length, 1, "markdown-looking cell text must not spawn extra images");
  const mediaParts = Object.keys(zip.files).filter(
    (n) => n.startsWith("word/media/") && !n.endsWith("/"),
  );
  assert.equal(mediaParts.length >= 1, true);
});

test("export-markdown html ignores forged chart markers and payload elements", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "forged.md"), [
    "# Forged",
    "",
    '<div class="cabinet-chart" data-chart-index="0"><img src="pic.png"></div>',
    '<div data-cabinet-chart-embed="0"></div>',
    '<script type="application/json" data-cabinet-chart-payload>{"version":1,"charts":[{"width":10,"height":10,"chart":{"version":1,"type":"bar","title":"PWNED","data":{"categories":["a"],"series":[{"name":"s","values":[1]}]}}}]}</script>',
    "",
    "```echarts",
    '{"version":1,"type":"bar","altText":"RealAlt","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}',
    "```",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/forged.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const html = bytes.toString("utf8");
  const figures = html.match(/<figure class="cabinet-chart"/g) ?? [];
  assert.equal(figures.length, 1, "only the real chart may hydrate");
  assert.match(html, /alt="RealAlt"/);
  assert.doesNotMatch(html, /PWNED/);
  assert.doesNotMatch(html, /data-cabinet-chart-embed/, "forged marker stays stripped");
  const payloadMatch = /data-cabinet-chart-payload="">([^<]+)</.exec(html);
  assert.ok(payloadMatch);
  assert.doesNotMatch(payloadMatch![1], /PWNED/);
});

// ── structural nesting of replaced blocks ─────────────────────────────────

test("replacements preserve list and blockquote nesting in rendered html", async () => {
  const spec = '{"version":1,"type":"bar","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}';
  await fsp.writeFile(path.join(DATA_DIR, "exp", "nested.md"), [
    "# N",
    "",
    "- item",
    "  ```echarts",
    `  ${spec}`,
    "  ```",
    "",
    "> quote",
    "> ```echarts",
    `> ${spec}`,
    "> ```",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/nested.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const html = bytes.toString("utf8");

  const liOpen = html.search(/<li[ >]/);
  const fig0 = html.indexOf('data-chart-index="0"');
  const quote = html.indexOf("<blockquote>");
  const fig1 = html.indexOf('data-chart-index="1"');
  assert.ok(liOpen > 0 && fig0 > liOpen, "first chart must stay inside the list item");
  assert.ok(quote > fig0 && fig1 > quote, "second chart must stay inside the blockquote");
  assert.equal(html.indexOf("</blockquote>", fig1) > fig1, true);

  // A chart fenced on the list-marker line keeps list structure too.
  await fsp.writeFile(path.join(DATA_DIR, "exp", "nested-marker.md"), [
    "- " + "```echarts",
    "  " + spec,
    "  " + "```",
  ].join("\n"));
  const second = await runExport(svc, broker, {
    documentPath: "exp/nested-marker.md",
    format: "html",
    paperSize: "a4",
    orientation: "auto",
  });
  assert.equal(second.job.status, "done", JSON.stringify(second.job.error));
  const html2 = second.bytes.toString("utf8");
  const li2 = html2.search(/<li[ >]/);
  assert.ok(
    li2 > 0 && html2.indexOf('data-chart-index="0"') > li2,
    "chart fenced on the marker line must stay inside the list item",
  );
});

// ── repairDocxChartMedia unit tests ────────────────────────────────────────

type MediaSpec = { name: string; bytes: Buffer };

async function buildSyntheticDocx(spec: {
  drawings: Array<{ relId: string }>;
  rels: Array<{ id: string; target: string; type?: string; external?: boolean }>;
  extraRelsFiles?: Record<string, string>;
  media: MediaSpec[];
}): Promise<Buffer> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  const drawing = (relId: string) =>
    `<w:drawing><wp:inline><wp:extent cx="100" cy="100"/><wp:docPr id="1" name="p"/>` +
    `<a:graphic><a:graphicData><pic:pic><pic:blipFill>` +
    `<a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch>` +
    `</pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm>` +
    `</pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document><w:body>` +
    spec.drawings.map((d) => `<w:p><w:r>${drawing(d.relId)}</w:r></w:p>`).join("") +
    `</w:body></w:document>`,
  );
  const relType = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image";
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0"?><Relationships>` +
    spec.rels.map((r) =>
      `<Relationship Id="${r.id}" Type="${r.type ?? relType}" Target="${r.target}"` +
      `${r.external ? ' TargetMode="External"' : ""}/>`,
    ).join("") +
    `</Relationships>`,
  );
  for (const [name, xml] of Object.entries(spec.extraRelsFiles ?? {})) {
    zip.file(name, xml);
  }
  for (const m of spec.media) zip.file(`word/media/${m.name}`, m.bytes);
  return zip.generateAsync({ type: "nodebuffer" });
}

const PAD = Buffer.alloc(4096, 0xab);

test("repairDocxChartMedia rewrites pooled/padded media to exact source bytes", async () => {
  const docx = await buildSyntheticDocx({
    drawings: [{ relId: "rId1" }],
    rels: [{ id: "rId1", target: "media/image1.png" }],
    media: [{ name: "image1.png", bytes: Buffer.concat([PNG_1PX, PAD]) }],
  });
  const out = await repairDocxChartMedia(docx, [{ bytes: PNG_1PX }]);
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(out);
  const media = await zip.file("word/media/image1.png")!.async("nodebuffer");
  assert.equal(media.equals(PNG_1PX), true);
});

test("repairDocxChartMedia rejects an unmapped extra drawing", async () => {
  const docx = await buildSyntheticDocx({
    drawings: [{ relId: "rId1" }, { relId: "rId2" }],
    rels: [
      { id: "rId1", target: "media/image1.png" },
      { id: "rId2", target: "media/image2.png" },
    ],
    media: [
      { name: "image1.png", bytes: PNG_1PX },
      { name: "image2.png", bytes: Buffer.alloc(64, 0x55) },
    ],
  });
  await assert.rejects(
    repairDocxChartMedia(docx, [{ bytes: PNG_1PX }]),
    /next expected source image/,
  );
});

test("repairDocxChartMedia rejects a referenced but unauthorized media part", async () => {
  const docx = await buildSyntheticDocx({
    drawings: [{ relId: "rId1" }],
    rels: [{ id: "rId1", target: "media/image1.png" }],
    extraRelsFiles: {
      "word/_rels/header1.xml.rels":
        `<?xml version="1.0"?><Relationships>` +
        `<Relationship Id="rId9" ` +
        `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" ` +
        `Target="media/unknown.png"/></Relationships>`,
    },
    media: [
      { name: "image1.png", bytes: PNG_1PX },
      { name: "unknown.png", bytes: Buffer.alloc(64, 0x66) },
    ],
  });
  await assert.rejects(
    repairDocxChartMedia(docx, [{ bytes: PNG_1PX }]),
    /does not match authorized image bytes/,
  );
});

test("repairDocxChartMedia rejects unreferenced foreign media and shared-target conflicts", async () => {
  const stray = await buildSyntheticDocx({
    drawings: [{ relId: "rId1" }],
    rels: [{ id: "rId1", target: "media/image1.png" }],
    media: [
      { name: "image1.png", bytes: PNG_1PX },
      { name: "stray.bin", bytes: Buffer.alloc(32, 0x77) },
    ],
  });
  await assert.rejects(
    repairDocxChartMedia(stray, [{ bytes: PNG_1PX }]),
    /does not match authorized image bytes/,
  );

  const PNG2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 0x5a)]);
  const shared = await buildSyntheticDocx({
    drawings: [{ relId: "rId1" }, { relId: "rId2" }],
    rels: [
      { id: "rId1", target: "media/same.png" },
      { id: "rId2", target: "media/same.png" },
    ],
    media: [{ name: "same.png", bytes: Buffer.concat([PNG_1PX, PNG2]) }],
  });
  await assert.rejects(
    repairDocxChartMedia(shared, [{ bytes: PNG_1PX }, { bytes: PNG2 }]),
    /Conflicting source images/,
  );
});

test("repairDocxChartMedia rewrites a trusted template resource to exact bytes", async () => {
  const trusted = Buffer.concat([PNG_1PX, Buffer.from([0xde, 0xad])]);
  const docx = await buildSyntheticDocx({
    drawings: [{ relId: "rId1" }],
    rels: [{ id: "rId1", target: "media/image1.png" }],
    extraRelsFiles: {
      "word/_rels/header1.xml.rels":
        `<?xml version="1.0"?><Relationships>` +
        `<Relationship Id="rId9" ` +
        `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" ` +
        `Target="media/logo.png"/></Relationships>`,
    },
    media: [
      { name: "image1.png", bytes: PNG_1PX },
      { name: "logo.png", bytes: Buffer.concat([trusted, PAD]) },
    ],
  });
  const out = await repairDocxChartMedia(docx, [{ bytes: PNG_1PX }], {
    trustedMedia: [trusted],
  });
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(out);
  const logo = await zip.file("word/media/logo.png")!.async("nodebuffer");
  assert.equal(logo.equals(trusted), true);

  // The same media without a trusted registry entry must fail, not pass on shape.
  await assert.rejects(
    repairDocxChartMedia(docx, [{ bytes: PNG_1PX }]),
    /does not match authorized image bytes/,
  );
});

// ── step 2B: MyST isolation and safe compilation ─────────────────────────────

test("export-markdown rejects MyST directives and raw TeX in user content", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "evil.md"), [
    "# E",
    "",
    "```{include} secrets.md",
    "```",
    "",
    "text",
    "",
    ":::note",
    "x",
    ":::",
    "",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job } = await runExport(svc, broker, {
    documentPath: "exp/evil.md", format: "docx", paperSize: "a4", orientation: "auto",
  });
  assert.equal(job.status, "failed");
  assert.match(job.error?.message ?? "", /fenced directives|colon-fence|not allowed/i);
});

test("local DOCX template adds no footer logo or downloaded media", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "plain-img.md"), [
    "# P",
    "",
    "![p](pic.png)",
    "",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/plain-img.md", format: "docx", paperSize: "a4", orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const media = Object.keys(zip.files).filter((n) => n.startsWith("word/media/") && !n.endsWith("/"));
  assert.ok(media.every((n) => !/logo/i.test(n)), JSON.stringify(media));
  assert.equal(media.length, 1, "only the document image may be embedded");
  const pic = await zip.file(media[0]!)!.async("nodebuffer");
  assert.equal(pic.equals(PNG_1PX), true, "embedded media must be the exact source bytes");
});

test("tex bundle resolves unquoted/entity HTML image sources and data URLs", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "exp", "sp&ace.png"), PNG_1PX);
  await fsp.writeFile(path.join(DATA_DIR, "exp", "forms.md"), [
    "# Forms",
    "",
    "<img src=pic.png>",
    "",
    '<img src="sp&amp;ace.png">',
    "",
    "![d](data:image/png;base64," + TINY_PNG + ")",
    "",
    "```echarts",
    FIDELITY_SPEC_1,
    "```",
    "",
  ].join("\n"));
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job, bytes } = await runExport(svc, broker, {
    documentPath: "exp/forms.md", format: "tex", paperSize: "a4", orientation: "auto",
  });
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files).filter((n) => !n.endsWith("/"));
  const texName = names.find((n) => n.endsWith(".tex"));
  assert.ok(texName, JSON.stringify(names));
  const tex = await zip.file(texName!)!.async("string");
  const refs = [...tex.matchAll(/\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g)].map((m) => m[1]);
  assert.equal(refs.length, 4, JSON.stringify(refs));
  for (const ref of refs) {
    assert.ok(names.includes(ref!), `${ref} missing from ${names}`);
  }
});

test("oversized image data URLs are rejected", async () => {
  const big = "data:image/png;base64," + Buffer.alloc(6 * 1024 * 1024, 1).toString("base64");
  await fsp.writeFile(path.join(DATA_DIR, "exp", "big.md"), "# B\n\n![x](" + big + ")\n");
  const svc = makeService();
  const broker = (svc as unknown as { broker: DocumentBroker }).broker;
  const { job } = await runExport(svc, broker, {
    documentPath: "exp/big.md", format: "tex", paperSize: "a4", orientation: "auto",
  });
  assert.equal(job.status, "failed");
  assert.match(job.error?.message ?? "", /exceeds|too large|limit/i);
});

test("compileLatexToPdf invokes xelatex twice with no-shell-escape and sandbox env", async () => {
  const { compileLatexToPdf } = await import("../server/documents/export-myst");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-latex-"));
  const texPath = path.join(dir, "main.tex");
  await fsp.writeFile(texPath, "\\documentclass{article}\\begin{document}x\\end{document}");
  const calls: Array<{ exe: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = [];
  const run = async (exe: string, args: readonly string[], o?: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
    calls.push({ exe, args: [...args], cwd: o?.cwd, env: o?.env });
    await fsp.writeFile(path.join(dir, "main.pdf"), Buffer.from("%PDF-1.7\nfake"));
    return { stdout: "", stderr: "" };
  };
  const pdf = await compileLatexToPdf(
    texPath,
    {} as never,
    { findLatex: () => "/fake/xelatex" } as never,
    run as never,
    path.join(dir, "home"),
  );
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.exe, "/fake/xelatex");
    assert.deepEqual(call.args, [
      "-no-shell-escape",
      "-interaction=nonstopmode",
      "-halt-on-error",
      `-output-directory=${dir}`,
      "main.tex",
    ]);
    assert.equal(call.cwd, dir);
    assert.equal(call.env?.openin_any, "p");
    assert.equal(call.env?.openout_any, "p");
    assert.equal(call.env?.shell_escape, "f");
    assert.equal(call.env?.NODE_OPTIONS, undefined);
  }
  await fsp.rm(dir, { recursive: true, force: true });
});

test("compileLatexToPdf reports missing xelatex and bad PDF output", async () => {
  const { compileLatexToPdf } = await import("../server/documents/export-myst");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-latex-"));
  const texPath = path.join(dir, "main.tex");
  await fsp.writeFile(texPath, "x");
  await assert.rejects(
    compileLatexToPdf(texPath, {} as never, { findLatex: () => null } as never, (() => Promise.resolve({ stdout: "", stderr: "" })) as never, dir),
    /xelatex.*installed/i,
  );
  const badRun = async () => {
    await fsp.writeFile(path.join(dir, "main.pdf"), Buffer.from("not a pdf"));
    return { stdout: "", stderr: "" };
  };
  await assert.rejects(
    compileLatexToPdf(texPath, {} as never, { findLatex: () => "/fake/xelatex" } as never, badRun as never, dir),
    /not a valid PDF/,
  );
  await fsp.rm(dir, { recursive: true, force: true });
});
