import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataParent = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-charts-ins-"));
fs.cpSync(path.join("test", "support", "fixtures", "seed-cabinet"), dataParent, { recursive: true });
process.env.CABINET_DATA_DIR = dataParent;
process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
process.env.CABINET_DOC_TEST_OPS = "1";
const resourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-chart-res-"));
for (const entry of fs.readdirSync("resources/documents")) {
  fs.symlinkSync(path.resolve("resources/documents", entry), path.join(resourceRoot, entry));
}
process.env.CABINET_DOC_RESOURCES_DIR = resourceRoot;

import { DocumentError } from "../src/lib/documents/errors";
import { serializeChartBlock } from "../src/lib/charts/insertion";
import { extractDocumentCharts } from "../src/lib/charts/document";

let DATA_DIR: typeof import("../src/lib/storage/path-utils").DATA_DIR;
let ROOT_CABINET_PATH: typeof import("../src/lib/cabinets/paths").ROOT_CABINET_PATH;
let addKnowledgeSource: typeof import("../src/lib/knowledge-sources/store").addKnowledgeSource;
let removeKnowledgeSource: typeof import("../src/lib/knowledge-sources/store").removeKnowledgeSource;
let newComposition: typeof import("../src/lib/documents/pdf-composition").newComposition;
let validateComposition: typeof import("../src/lib/documents/pdf-composition").validateComposition;
let DocumentService: typeof import("../server/documents/service").DocumentService;
let DocumentBroker: typeof import("../server/documents/broker").DocumentBroker;
let parseDocx: typeof import("../src/vendor/genoffice/packages/docx-engine/src/index").parseDocx;
let saveDocx: typeof import("../src/vendor/genoffice/packages/docx-engine/src/index").saveDocx;
let buildBlankDocx: typeof import("../src/vendor/genoffice/packages/docx-engine/src/blank").buildBlankDocx;
let JSZip: typeof import("jszip");
type DocumentBroker = import("../server/documents/broker").DocumentBroker;
type DocumentService = import("../server/documents/service").DocumentService;
type SaveBlock = import("../src/vendor/genoffice/packages/docx-engine/src/patch").SaveBlock;
type ChartInput = import("../src/lib/charts/types").ChartInput;

const SPEC = {
  version: 1,
  type: "line",
  title: "Revenue",
  caption: "Quarterly revenue",
  altText: "Line chart of quarterly revenue",
  data: { categories: ["Q1", "Q2"], series: [{ name: "Revenue", values: [10, 20] }] },
} as unknown as ChartInput;

const brokers: DocumentBroker[] = [];
const services: DocumentService[] = [];
function makeService(): DocumentService {
  const broker = new DocumentBroker({ concurrency: 1 });
  brokers.push(broker);
  const service = new DocumentService(broker);
  services.push(service);
  return service;
}

async function docxBytesFor(texts: string[]): Promise<Uint8Array> {
  const blank = await buildBlankDocx();
  const doc = await parseDocx(blank);
  const blocks = texts.map((text, i) => ({
    kind: "generated" as const,
    block: i === 0
      ? { type: "heading" as const, level: 1, runs: [{ text }] }
      : { type: "paragraph" as const, runs: [{ text }] },
  })) as unknown as SaveBlock[];
  return saveDocx(doc, blocks);
}

async function writeDoc(rel: string, content: string | Uint8Array): Promise<void> {
  await fsp.mkdir(path.join(DATA_DIR, path.dirname(rel)), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, rel), content);
}

test.before(async () => {
  ({ DATA_DIR } = await import("../src/lib/storage/path-utils"));
  ({ ROOT_CABINET_PATH } = await import("../src/lib/cabinets/paths"));
  ({ addKnowledgeSource, removeKnowledgeSource } = await import("../src/lib/knowledge-sources/store"));
  ({ newComposition, validateComposition } = await import("../src/lib/documents/pdf-composition"));
  ({ DocumentService } = await import("../server/documents/service"));
  ({ DocumentBroker } = await import("../server/documents/broker"));
  ({ parseDocx, saveDocx } = await import("../src/vendor/genoffice/packages/docx-engine/src/index"));
  ({ buildBlankDocx } = await import("../src/vendor/genoffice/packages/docx-engine/src/blank"));
  const { default: JSZipModule } = await import("jszip");
  JSZip = JSZipModule as typeof import("jszip");

  await writeDoc("ins/page.md", "# Report\n\nIntro paragraph.\n\n## Financial Summary\n\nBody.\n");
  await writeDoc(
    "ins/page.mdx",
    "---\ntitle: Report\n---\n\n# Report\n\nIntro paragraph.\n\n## Financial Summary\n\nBody.\n",
  );
  await writeDoc("ins/data.csv", "quarter,rev\nQ1,10\nQ2,20\n");
});

test.after(async () => {
  for (const s of services) await s.shutdown().catch(() => {});
  for (const b of brokers) {
    for (const job of b.jobs.values()) {
      if (job.status === "queued" || job.status === "running") b.cancelJob(job.jobId);
    }
    await b.shutdown().catch(() => {});
  }
  await fsp.rm(dataParent, { recursive: true, force: true });
  await fsp.rm(resourceRoot, { recursive: true, force: true });
});

// ── markdown insertion ─────────────────────────────────────────────────────

test("insert: saved page aliases resolve to the actual Markdown file", async () => {
  const svc = makeService();
  await writeDoc("ins/alias/index.md", "# Alias\n\nBody.\n");
  const inspected = await svc.chartInspect({ virtualPath: "ins/alias" });
  assert.equal(inspected.virtualPath, "ins/alias/index.md");
  const result = await svc.chartInsert({
    virtualPath: "ins/alias",
    input: SPEC,
    baseRevision: inspected.revision,
    placement: { kind: "end" },
  });
  assert.equal(result.virtualPath, "ins/alias/index.md");
  const saved = await fsp.readFile(path.join(DATA_DIR, result.virtualPath), "utf8");
  assert.equal(extractDocumentCharts(saved).length, 1);
});

test("insert: new chart lines preserve CRLF and nested before/after containers", async () => {
  const svc = makeService();
  for (const action of ["before", "after"] as const) {
    const vp = `ins/nested-${action}.md`;
    const existing = serializeChartBlock(SPEC, "md").replace(/\n/g, "\r\n");
    const source = `> quote\r\n>\r\n> ${existing.replace(/\r\n/g, "\r\n> ")}\r\n`;
    await writeDoc(vp, source);
    const inspected = await svc.chartInspect({ virtualPath: vp });
    await svc.chartInsert({
      virtualPath: vp,
      input: { ...SPEC, title: action },
      baseRevision: inspected.revision,
      placement: { kind: "chart", index: 0, action },
    });
    const saved = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
    assert.equal(/(?<!\r)\n/.test(saved), false);
    assert.equal(extractDocumentCharts(saved).length, 2);
    const fenceLines = saved.split("\r\n").filter((line) => line.includes("```"));
    assert.ok(fenceLines.every((line) => line.startsWith("> ")));
  }
});

test("inspect: rejects oversized chart files before parsing", async () => {
  const svc = makeService();
  await writeDoc("ins/oversized.chart.json", " ".repeat(1024 * 1024 + 1));
  await assert.rejects(
    svc.chartInspect({ virtualPath: "ins/oversized.chart.json" }),
    (err) => err instanceof DocumentError && err.code === "too-large",
  );
});

test("insert: heading placement inserts immediately after the heading", async () => {
  const svc = makeService();
  const vp = "ins/h.md";
  await writeDoc(vp, "# Report\n\n## Financial Summary\n\nBody line.\n\n## Other\n\nTail.\n");
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as { revision: string };
  const result = (await svc.chartInsert({
    virtualPath: vp,
    input: SPEC,
    baseRevision: inspected.revision,
    placement: { kind: "heading", slug: "financial-summary" },
  })) as { revision: string; createdPaths: string[] };
  const text = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
  const at = text.indexOf("## Financial Summary\n\n");
  assert.ok(at >= 0);
  const after = text.slice(at + "## Financial Summary\n\n".length);
  assert.ok(after.startsWith("```echarts"), after.slice(0, 80));
  assert.ok(text.endsWith("## Other\n\nTail.\n"));
  assert.deepEqual(result.createdPaths, [vp]);
});

test("insert: chart index before/after/replace and end placement", async () => {
  const svc = makeService();
  const vp = "ins/idx.md";
  const existing = serializeChartBlock(SPEC, "md");
  await writeDoc(vp, `# T\n\n${existing}\n\nTail.\n`);
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as {
    revision: string;
    charts: Array<{ index: number }>;
  };
  assert.equal(inspected.charts.length, 1);

  // before
  let result = (await svc.chartInsert({
    virtualPath: vp,
    input: SPEC,
    baseRevision: inspected.revision,
    placement: { kind: "chart", index: 0, action: "before" },
  })) as { revision: string };
  let text = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
  assert.equal((text.match(/```echarts/g) ?? []).length, 2);

  // after
  result = (await svc.chartInsert({
    virtualPath: vp,
    input: SPEC,
    baseRevision: result.revision,
    placement: { kind: "chart", index: 1, action: "after" },
  })) as { revision: string };
  text = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
  assert.equal((text.match(/```echarts/g) ?? []).length, 3);

  // replace
  result = (await svc.chartInsert({
    virtualPath: vp,
    input: { ...SPEC, title: "Replaced" },
    baseRevision: result.revision,
    placement: { kind: "chart", index: 0, action: "replace" },
  })) as { revision: string };
  text = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
  assert.equal((text.match(/```echarts/g) ?? []).length, 3);
  assert.ok(text.includes('"title":"Replaced"') || text.includes('"title": "Replaced"'));

  // end
  await svc.chartInsert({
    virtualPath: vp,
    input: SPEC,
    baseRevision: result.revision,
    placement: { kind: "end" },
  });
  text = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
  assert.ok(text.trimEnd().endsWith("```"));
  assert.equal((text.match(/```echarts/g) ?? []).length, 4);
});

test("insert: duplicate and missing headings fail with no document change", async () => {
  const svc = makeService();
  const vp = "ins/dup.md";
  const original = "# T\n\n## Same\n\nA.\n\n## Same\n\nB.\n";
  await writeDoc(vp, original);
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as {
    revision: string;
    headings: Array<{ slug: string; ambiguous: boolean }>;
  };
  assert.equal(inspected.headings.filter((h) => h.slug === "same" && h.ambiguous).length, 2);
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "heading", slug: "same" },
    }),
    (e) => e instanceof DocumentError && e.code === "invalid",
  );
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "heading", slug: "nope" },
    }),
    (e) => e instanceof DocumentError && e.code === "invalid",
  );
  assert.equal(await fsp.readFile(path.join(DATA_DIR, vp), "utf8"), original);
});

test("insert: CRLF and frontmatter preserved", async () => {
  const svc = makeService();
  const vp = "ins/crlf.mdx";
  await writeDoc(vp, "---\r\ntitle: T\r\n---\r\n\r\n# Head\r\n\r\nBody.\r\n");
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as { revision: string };
  await svc.chartInsert({
    virtualPath: vp,
    input: SPEC,
    baseRevision: inspected.revision,
    placement: { kind: "heading", slug: "head" },
  });
  const text = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
  assert.ok(text.startsWith("---\r\ntitle: T\r\n---\r\n"));
  assert.ok(text.includes("<Chart spec="));
  assert.equal((text.match(/\n/g) ?? []).length, (text.match(/\r\n/g) ?? []).length, "bare LF introduced");
});

test("insert: mdx serializes <Chart/> reference and validates", async () => {
  const svc = makeService();
  const vp = "ins/page2.mdx";
  await writeDoc(vp, "# T\n\nEnd.\n");
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as { revision: string };
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: { version: 1, src: "ref.chart.json" },
      baseRevision: inspected.revision,
      placement: { kind: "end" },
    }),
    (e) => e instanceof DocumentError,
  );
  const chartPath = "ins/ref.chart.json";
  await writeDoc(chartPath, JSON.stringify(SPEC, null, 2));
  await svc.chartInsert({
    virtualPath: vp,
    input: { version: 1, src: "ref.chart.json" },
    baseRevision: inspected.revision,
    placement: { kind: "end" },
  });
  const text = await fsp.readFile(path.join(DATA_DIR, vp), "utf8");
  assert.ok(text.includes('<Chart src={"ref.chart.json"} />'));
});

test("insert: strict request validation rejects unknown fields and bad placement", async () => {
  const svc = makeService();
  const vp = "ins/page.md";
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as { revision: string };
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "end" },
      bogus: true,
    }),
    (e) => e instanceof DocumentError && e.code === "invalid",
  );
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "magic" },
    }),
    (e) => e instanceof DocumentError && e.code === "invalid",
  );
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "docx-block", id: "p1", side: "after" },
    }),
    (e) => e instanceof DocumentError && e.code === "unsupported",
  );
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: "not-a-revision",
      placement: { kind: "end" },
    }),
    (e) => e instanceof DocumentError && e.code === "invalid",
  );
});

test("insert: stale revision and concurrent inserts — only one succeeds", async () => {
  const svc = makeService();
  const vp = "ins/race.md";
  await writeDoc(vp, "# T\n\nBody.\n");
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as { revision: string };
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: "sha256:" + "0".repeat(64),
      placement: { kind: "end" },
    }),
    (e) => e instanceof DocumentError && e.code === "conflict",
  );
  const results = await Promise.allSettled([
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "end" },
    }),
    svc.chartInsert({
      virtualPath: vp,
      input: { ...SPEC, title: "Second" },
      baseRevision: inspected.revision,
      placement: { kind: "end" },
    }),
  ]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const failed = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal((failed[0] as PromiseRejectedResult).reason.code, "conflict");
});

test("insert: read-only mount, cross-room, and symlink targets denied before write", async () => {
  const svc = makeService();
  // cross-room: doc in the root cabinet references a chart in a named room
  await fsp.mkdir(path.join(DATA_DIR, "roomB"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "roomB", ".cabinet"), "name: RoomB\n");
  await writeDoc("roomB/chart.chart.json", JSON.stringify(SPEC));
  await writeDoc("ins/xroom.md", "# T\n\nBody.\n");
  const inspected = (await svc.chartInspect({ virtualPath: "ins/xroom.md" })) as { revision: string };
  await assert.rejects(
    svc.chartInsert({
      virtualPath: "ins/xroom.md",
      input: { version: 1, src: "../roomB/chart.chart.json" },
      baseRevision: inspected.revision,
      placement: { kind: "end" },
    }),
    (e) => e instanceof DocumentError && (e.code === "unauthorized" || e.code === "invalid"),
  );

  // symlink escape
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "cab-ins-out-"));
  await fsp.writeFile(path.join(outside, "evil.md"), "# E\n");
  await fsp.symlink(path.join(outside, "evil.md"), path.join(DATA_DIR, "evil-ins.md"));
  await assert.rejects(
    svc.chartInspect({ virtualPath: "evil-ins.md" }),
    (e) => e instanceof DocumentError && e.code === "unauthorized",
  );

  // read-only inline mount
  const roOutside = await fsp.mkdtemp(path.join(os.tmpdir(), "cab-ins-ro-"));
  await fsp.writeFile(path.join(roOutside, "ro.md"), "# RO\n");
  const linkDir = path.join(DATA_DIR, "ins-ro");
  await fsp.symlink(roOutside, linkDir);
  const src = await addKnowledgeSource(ROOT_CABINET_PATH, {
    provider: "local",
    absPath: roOutside,
    name: "ins-ro",
    policy: "read-only",
    surface: "inline",
    treePath: "ins-ro",
  });
  const roInspected = (await svc.chartInspect({ virtualPath: "ins-ro/ro.md" })) as { revision: string };
  await assert.rejects(
    svc.chartInsert({
      virtualPath: "ins-ro/ro.md",
      input: SPEC,
      baseRevision: roInspected.revision,
      placement: { kind: "end" },
    }),
    (e) => e instanceof DocumentError && (e.code === "read-only" || e.code === "unauthorized"),
  );
  await removeKnowledgeSource(ROOT_CABINET_PATH, src.id);
  await fsp.rm(linkDir, { force: true, recursive: true });
});

test("insert: includeDataTable on markdown is unsupported", async () => {
  const svc = makeService();
  const vp = "ins/page.md";
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as { revision: string };
  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "end" },
      includeDataTable: true,
    }),
    (e) => e instanceof DocumentError && e.code === "unsupported",
  );
});

// ── docx ───────────────────────────────────────────────────────────────────

test("insert: docx block insert embeds png, caption, table and snapshot", { timeout: 120_000 }, async () => {
  const svc = makeService();
  const vp = "ins/doc.docx";
  await writeDoc(vp, await docxBytesFor(["Financial Summary", "Intro text.", "Tail text."]));
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as {
    revision: string;
    format: string;
    blocks: Array<{ id: string; text: string; kind: string }>;
  };
  assert.equal(inspected.format, "docx");
  const anchor = inspected.blocks.find((b) => b.text === "Intro text.");
  assert.ok(anchor, "anchor paragraph missing");
  const result = (await svc.chartInsert({
    virtualPath: vp,
    input: SPEC,
    baseRevision: inspected.revision,
    placement: { kind: "docx-block", id: anchor.id, side: "after" },
    includeDataTable: true,
  })) as { revision: string; snapshotId: string };
  const out = await parseDocx(new Uint8Array(await fsp.readFile(path.join(DATA_DIR, vp))));
  const texts = out.blocks.filter((b) => !b.hidden).map((b) => b.type);
  assert.ok(texts.includes("image"), "chart image missing");
  assert.ok(texts.includes("table"), "data table missing");
  const paraText = out.blocks
    .filter((b) => !b.hidden && (b.type === "paragraph" || b.type === "heading"))
    .map((b) => (b as { runs?: { text?: string }[] }).runs?.map((r) => r.text ?? "").join("") ?? "");
  assert.ok(paraText.includes("Quarterly revenue"), "caption missing");
  assert.ok(paraText.includes("Tail text."), "trailing paragraph lost");

  const zip = await JSZip.loadAsync(await fsp.readFile(path.join(DATA_DIR, vp)));
  const part = zip.file("customXml/cabinetCharts.json");
  assert.ok(part, "snapshot customXml part missing");
  const pkg = JSON.parse(await part.async("string")) as { snapshots: Record<string, { id: string }> };
  assert.ok(pkg.snapshots[result.snapshotId], "snapshot id not stored");
});

test("insert: docx source edits after capture stay frozen", { timeout: 120_000 }, async () => {
  const svc = makeService();
  const vp = "ins/frozen.docx";
  await writeDoc(vp, await docxBytesFor(["Head", "Anchor here."]));
  const chartVp = "ins/frozen.chart.json";
  await writeDoc(chartVp, JSON.stringify({
    version: 1,
    type: "bar",
    dataSource: { kind: "csv", path: "data.csv", bindings: { category: "quarter", value: "rev" } },
  }));
  const inspected = (await svc.chartInspect({ virtualPath: vp })) as {
    revision: string;
    blocks: Array<{ id: string; text: string }>;
  };
  const anchor = inspected.blocks.find((b) => b.text === "Anchor here.")!;
  await svc.chartInsert({
    virtualPath: vp,
    input: { version: 1, src: "frozen.chart.json" },
    baseRevision: inspected.revision,
    placement: { kind: "docx-block", id: anchor.id, side: "after" },
  });
  // Mutating the CSV after the fact must not change the embedded snapshot.
  await writeDoc("ins/data.csv", "quarter,rev\nQ1,999\nQ2,888\n");
  const zip = await JSZip.loadAsync(await fsp.readFile(path.join(DATA_DIR, vp)));
  const pkg = JSON.parse(
    await zip.file("customXml/cabinetCharts.json")!.async("string"),
  ) as { snapshots: Record<string, { chart: { data?: { series?: { values: number[] }[] } } }> };
  const frozen = Object.values(pkg.snapshots)[0]!.chart.data!.series![0]!.values;
  assert.deepEqual(frozen, [10, 20]);
  await writeDoc("ins/data.csv", "quarter,rev\nQ1,10\nQ2,20\n");
});

// ── composition ────────────────────────────────────────────────────────────

test("insert: composition placement validates and round-trips", async () => {
  const svc = makeService();
  const vp = "ins/comp.pdf.source.json";
  const comp = newComposition({ documentId: "comp-1" });
  comp.body.push({ id: "text-1", type: "text", props: { text: "before" } });
  await writeDoc(vp, JSON.stringify(comp, null, 2));

  const inspected = (await svc.chartInspect({ virtualPath: vp })) as {
    revision: string;
    format: string;
    nodes: Array<{ id: string; type: string; region: string }>;
  };
  assert.equal(inspected.format, "composition");
  assert.ok(inspected.nodes.some((n) => n.id === "text-1" && n.region === "body"));

  const result = (await svc.chartInsert({
    virtualPath: vp,
    input: SPEC,
    baseRevision: inspected.revision,
    placement: { kind: "composition", region: "body", index: 1 },
    includeDataTable: true,
  })) as { nodeId?: string };
  assert.ok(result.nodeId);

  const saved = JSON.parse(await fsp.readFile(path.join(DATA_DIR, vp), "utf8"));
  const validated = validateComposition(saved);
  assert.ok(validated.ok, JSON.stringify(validated.ok ? "" : validated.errors));
  if (validated.ok) {
    const chart = (validated.value as typeof comp).body[1];
    assert.equal(chart?.type, "chart");
    assert.equal(chart?.id, result.nodeId);
    assert.equal((chart?.props as { showDataTable?: boolean })?.showDataTable, true);
  }

  await assert.rejects(
    svc.chartInsert({
      virtualPath: vp,
      input: SPEC,
      baseRevision: inspected.revision,
      placement: { kind: "composition", region: "body", index: 99 },
    }),
    (e) => e instanceof DocumentError && (e.code === "invalid" || e.code === "conflict"),
  );
});
