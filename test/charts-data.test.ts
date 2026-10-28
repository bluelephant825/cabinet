import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const dataParent = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-charts-data-"));
fs.cpSync(path.join("test", "support", "fixtures", "seed-cabinet"), dataParent, { recursive: true });
process.env.CABINET_DATA_DIR = dataParent;
process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";

let DATA_DIR: typeof import("../src/lib/storage/path-utils").DATA_DIR;
let resolveChart: typeof import("../server/documents/charts/resolve").resolveChart;
let resolveChartDocumentPath: typeof import("../server/documents/charts/resolve").resolveChartDocumentPath;
let CHART_SOURCE_MAX_BYTES: typeof import("../server/documents/charts/resolve").CHART_SOURCE_MAX_BYTES;
let DocumentError: typeof import("../src/lib/documents/errors").DocumentError;
let addKnowledgeSource: typeof import("../src/lib/knowledge-sources/store").addKnowledgeSource;
let removeKnowledgeSource: typeof import("../src/lib/knowledge-sources/store").removeKnowledgeSource;
let validateChart: typeof import("../src/lib/charts/schema").validateChart;
type ChartInput = import("../src/lib/charts/types").ChartInput;
type DocumentError = import("../src/lib/documents/errors").DocumentError;

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function write(rel: string, content: string | Buffer): Promise<string> {
  const abs = path.join(DATA_DIR, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content);
  return abs;
}

const ROOM_MANIFEST = "schemaVersion: 1\nid: room\nname: Room\nkind: room\n";

const CSV = "quarter,rev\nQ1,10\nQ2,20\nQ3,15\n";
const MD_TABLE = "# Report\n\n| Month | Revenue |\n| --- | --- |\n| Jan | 10 |\n| Feb | 20 |\n";
const BAR_SOURCE_SPEC: ChartInput = {
  version: 1,
  type: "bar",
  dataSource: {
    kind: "csv",
    path: "data/sales.csv",
    bindings: { category: "quarter", value: "rev" },
  },
};
const INLINE_SPEC: ChartInput = {
  version: 1,
  type: "bar",
  data: { categories: ["A", "B"], series: [{ name: "s", values: [1, 2] }] },
};

async function expectDocError(promise: Promise<unknown>, codes: string[]): Promise<InstanceType<typeof DocumentError>> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof DocumentError, `expected DocumentError, got ${String(err)}`);
    assert.ok(codes.includes(err.code), `expected code in ${codes}, got ${err.code}: ${err.message}`);
    return err;
  }
  throw new Error("expected rejection");
}

test.before(async () => {
  ({ DATA_DIR } = await import("../src/lib/storage/path-utils"));
  ({ resolveChart, resolveChartDocumentPath, CHART_SOURCE_MAX_BYTES } = await import("../server/documents/charts/resolve"));
  ({ DocumentError } = await import("../src/lib/documents/errors"));
  ({ addKnowledgeSource, removeKnowledgeSource } = await import("../src/lib/knowledge-sources/store"));
  ({ validateChart } = await import("../src/lib/charts/schema"));
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await write("data/sales.csv", CSV);
  await write("data/records.json", JSON.stringify([{ name: "A", v: 1 }, { name: "B", v: 2 }]));
  await write("report.mdx", MD_TABLE);
  await write("report.md", MD_TABLE);
  await write("guide/index.md", MD_TABLE);
  await write("guide/local.csv", CSV);
  await write(
    "charts/base.chart.json",
    JSON.stringify({
      version: 1,
      type: "bar",
      title: "Base",
      dataSource: { kind: "csv", path: "../data/sales.csv", bindings: { category: "quarter", value: "rev" } },
    }),
  );
  await write("charts/outer.chart.json", JSON.stringify({ version: 1, src: "base.chart.json" }));
  await write("roomA/.cabinet", ROOM_MANIFEST);
  await write("roomA/doc.md", MD_TABLE);
  await write("roomA/data/x.csv", CSV);
  await write("roomB/.cabinet", ROOM_MANIFEST);
  await write("roomB/doc.md", MD_TABLE);
  await write("roomB/data/y.csv", CSV);
});

test.after(async () => {
  await fsp.rm(dataParent, { recursive: true, force: true });
});

test("inline spec snapshots with no sources and a deterministic id", async () => {
  const snap = await resolveChart({ input: INLINE_SPEC, documentPath: "report.mdx" });
  assert.equal(snap.version, 1);
  assert.deepEqual(snap.sources, []);
  assert.deepEqual(snap.chart.data, INLINE_SPEC.data);
  assert.equal(snap.engine.version, "6.1.0");
  const again = await resolveChart({ input: INLINE_SPEC, documentPath: "report.md" });
  assert.equal(again.id, snap.id);
});

test(".mdx, .md and index.md containing documents resolve csv sources", async () => {
  for (const doc of ["report.mdx", "report.md"]) {
    const snap = await resolveChart({ input: BAR_SOURCE_SPEC, documentPath: doc });
    assert.deepEqual(snap.chart.data, {
      categories: ["Q1", "Q2", "Q3"],
      series: [{ name: "rev", values: [10, 20, 15] }],
    });
    assert.deepEqual(snap.sources.map((s) => s.path), ["data/sales.csv"]);
    assert.equal(snap.sources[0]!.sha256, sha(Buffer.from(CSV)));
    assert.ok(!("dataSource" in snap.chart));
  }
  const bare = await resolveChart({
    input: {
      version: 1,
      type: "bar",
      dataSource: { kind: "csv", path: "local.csv", bindings: { category: "quarter", value: "rev" } },
    },
    documentPath: "guide",
  });
  assert.deepEqual(bare.sources.map((s) => s.path), ["guide/local.csv"]);
});

test("same-document markdown table uses supplied documentContent over disk", async () => {
  const input: ChartInput = {
    version: 1,
    type: "bar",
    dataSource: {
      kind: "markdown-table",
      path: "report.mdx",
      bindings: { category: "Month", value: "Revenue" },
    },
  };
  const fromDisk = await resolveChart({ input, documentPath: "report.mdx" });
  assert.deepEqual(fromDisk.chart.data, {
    categories: ["Jan", "Feb"],
    series: [{ name: "Revenue", values: [10, 20] }],
  });
  assert.deepEqual(fromDisk.sources.map((s) => s.path), ["report.mdx"]);
  assert.equal(fromDisk.sources[0]!.sha256, sha(Buffer.from(MD_TABLE)));

  const unsaved = "# Report\n\n| Month | Revenue |\n| --- | --- |\n| Mar | 99 |\n";
  const live = await resolveChart({ input, documentPath: "report.mdx", documentContent: unsaved });
  assert.deepEqual(live.chart.data, {
    categories: ["Mar"],
    series: [{ name: "Revenue", values: [99] }],
  });
  assert.equal(live.sources[0]!.sha256, sha(Buffer.from(unsaved, "utf8")));
  assert.notEqual(live.id, fromDisk.id);
});

test("markdown-table sources can target other documents", async () => {
  const snap = await resolveChart({
    input: {
      version: 1,
      type: "bar",
      dataSource: {
        kind: "markdown-table",
        path: "../report.md",
        bindings: { category: "Month", value: "Revenue" },
      },
    },
    documentPath: "guide/index.md",
  });
  assert.deepEqual(snap.chart.data, {
    categories: ["Jan", "Feb"],
    series: [{ name: "Revenue", values: [10, 20] }],
  });
});

test("json source resolves records through tableFromJson", async () => {
  const snap = await resolveChart({
    input: {
      version: 1,
      type: "bar",
      dataSource: {
        kind: "json",
        path: "data/records.json",
        bindings: { category: "name", value: "v" },
      },
    },
    documentPath: "report.mdx",
  });
  assert.deepEqual(snap.chart.data, {
    categories: ["A", "B"],
    series: [{ name: "v", values: [1, 2] }],
  });
});

test("source query applies exactly once (select+sort+limit)", async () => {
  const snap = await resolveChart({
    input: {
      version: 1,
      type: "bar",
      dataSource: {
        kind: "csv",
        path: "data/sales.csv",
        bindings: { category: "quarter", value: "rev" },
        query: {
          sort: [{ column: "rev", direction: "desc", as: "number" }],
          limit: 2,
        },
      },
    },
    documentPath: "report.mdx",
  });
  assert.deepEqual(snap.chart.data, {
    categories: ["Q2", "Q3"],
    series: [{ name: "rev", values: [20, 15] }],
  });
});

test("chart file ref resolves dataSource relative to the chart file", async () => {
  const snap = await resolveChart({
    input: { version: 1, src: "charts/base.chart.json" },
    documentPath: "report.mdx",
  });
  assert.equal(snap.chart.title, "Base");
  assert.deepEqual(snap.chart.data, {
    categories: ["Q1", "Q2", "Q3"],
    series: [{ name: "rev", values: [10, 20, 15] }],
  });
  assert.deepEqual(
    snap.sources.map((s) => s.path).sort(),
    ["charts/base.chart.json", "data/sales.csv"].sort(),
  );
});

test("nested chart references are rejected", async () => {
  await expectDocError(
    resolveChart({ input: { version: 1, src: "charts/outer.chart.json" }, documentPath: "report.mdx" }),
    ["unsupported"],
  );
});

test("snapshot id is stable across time; source edits produce a new id", async () => {
  const first = await resolveChart({ input: BAR_SOURCE_SPEC, documentPath: "report.mdx" });
  await new Promise((r) => setTimeout(r, 30));
  const second = await resolveChart({ input: BAR_SOURCE_SPEC, documentPath: "report.mdx" });
  assert.equal(second.id, first.id);
  await fsp.writeFile(path.join(DATA_DIR, "data/sales.csv"), "quarter,rev\nQ1,11\nQ2,20\nQ3,15\n");
  try {
    const third = await resolveChart({ input: BAR_SOURCE_SPEC, documentPath: "report.mdx" });
    assert.notEqual(third.id, first.id);
    assert.deepEqual(first.chart.data, {
      categories: ["Q1", "Q2", "Q3"],
      series: [{ name: "rev", values: [10, 20, 15] }],
    });
  } finally {
    await fsp.writeFile(path.join(DATA_DIR, "data/sales.csv"), CSV);
  }
});

test("traversal, absolute and cross-room references are rejected", async () => {
  const specFor = (p: string): ChartInput => ({
    version: 1,
    type: "bar",
    dataSource: { kind: "csv", path: p, bindings: { category: "quarter", value: "rev" } },
  });
  await expectDocError(
    resolveChart({ input: specFor("../roomB/data/y.csv"), documentPath: "roomA/doc.md" }),
    ["unauthorized"],
  );
  await expectDocError(
    resolveChart({ input: specFor("roomB/data/y.csv"), documentPath: "roomA/doc.md" }),
    ["not-found"],
  );
  await expectDocError(
    resolveChart({ input: specFor("roomA/data/x.csv"), documentPath: "report.mdx" }),
    ["unauthorized"],
  );
  const v = validateChart(specFor("/etc/passwd"));
  assert.equal(v.ok, false);
});

test("in-root symlink into a named room is rejected for root documents", async () => {
  await fsp.symlink(
    path.join(DATA_DIR, "roomA", "data", "x.csv"),
    path.join(DATA_DIR, "link-room.csv"),
  );
  await expectDocError(
    resolveChart({
      input: {
        version: 1,
        type: "bar",
        dataSource: { kind: "csv", path: "link-room.csv", bindings: { category: "quarter", value: "rev" } },
      },
      documentPath: "report.mdx",
    }),
    ["unauthorized"],
  );
});

test("unregistered outside symlink is rejected; registered read-only mount reads but rejects writes", async () => {
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "cabinet-chart-out-"));
  try {
    await fsp.writeFile(path.join(outside, "mounted.csv"), CSV);
    await fsp.symlink(path.join(outside, "mounted.csv"), path.join(DATA_DIR, "link-out.csv"));
    await expectDocError(
      resolveChart({
        input: {
          version: 1,
          type: "bar",
          dataSource: { kind: "csv", path: "link-out.csv", bindings: { category: "quarter", value: "rev" } },
        },
        documentPath: "report.mdx",
      }),
      ["unauthorized", "read-only"],
    );
    const src = await addKnowledgeSource("roomA", {
      provider: "local",
      absPath: outside,
      name: "ext",
      policy: "read-only",
      surface: "inline",
      treePath: "roomA/ext",
    });
    await fsp.symlink(outside, path.join(DATA_DIR, "roomA", "ext"));
    try {
      const snap = await resolveChart({
        input: {
          version: 1,
          type: "bar",
          dataSource: { kind: "csv", path: "ext/mounted.csv", bindings: { category: "quarter", value: "rev" } },
        },
        documentPath: "roomA/doc.md",
      });
      assert.deepEqual(snap.chart.data, {
        categories: ["Q1", "Q2", "Q3"],
        series: [{ name: "rev", values: [10, 20, 15] }],
      });
      const { authorizeCompositionPath } = await import("../src/lib/documents/policy");
      await expectDocError(
        authorizeCompositionPath("roomA/ext/x.chart.json", { write: true, cabinetPath: "roomA" }),
        ["read-only", "unauthorized"],
      );
    } finally {
      await removeKnowledgeSource("roomA", src.id);
      await fsp.rm(path.join(DATA_DIR, "roomA", "ext"), { force: true });
    }
  } finally {
    await fsp.rm(outside, { recursive: true, force: true });
    await fsp.rm(path.join(DATA_DIR, "link-out.csv"), { force: true });
  }
});

test("missing document, oversized sources and malformed data surface wire-safe errors", async () => {
  await expectDocError(
    resolveChart({ input: INLINE_SPEC, documentPath: "missing-doc" }),
    ["not-found"],
  );
  await write("data/bad.csv", 'a,b\n"unclosed,2\n');
  await expectDocError(
    resolveChart({
      input: {
        version: 1,
        type: "bar",
        dataSource: { kind: "csv", path: "data/bad.csv", bindings: { category: "a", value: "b" } },
      },
      documentPath: "report.mdx",
    }),
    ["invalid"],
  );
  await write("data/big.csv", Buffer.alloc(CHART_SOURCE_MAX_BYTES + 10, 0x61));
  await expectDocError(
    resolveChart({
      input: {
        version: 1,
        type: "bar",
        dataSource: { kind: "csv", path: "data/big.csv", bindings: { category: "a", value: "b" } },
      },
      documentPath: "report.mdx",
    }),
    ["too-large"],
  );
  await expectDocError(
    resolveChart({
      input: INLINE_SPEC,
      documentPath: "report.mdx",
      documentContent: "x".repeat(6 * 1024 * 1024),
    }),
    ["too-large"],
  );
});

test("resolveChartDocumentPath picks tree candidates and flags ambiguity", async () => {
  const doc = await resolveChartDocumentPath("guide");
  assert.equal(doc.virtualPath, "guide/index.md");
  assert.equal(doc.roomPath, ".");
  const roomDoc = await resolveChartDocumentPath("roomA/doc.md");
  assert.equal(roomDoc.roomPath, "roomA");
  const plain = await resolveChartDocumentPath("report.mdx");
  assert.equal(plain.roomPath, ".");
  await write("amb", "plain file");
  await write("amb.mdx", MD_TABLE);
  await expectDocError(resolveChartDocumentPath("amb"), ["invalid"]);
});

test("request shape is validated before path handling", async () => {
  await expectDocError(
    resolveChart({ input: INLINE_SPEC, documentPath: 42 as unknown as string }),
    ["invalid"],
  );
  await expectDocError(
    resolveChart({ input: INLINE_SPEC, documentPath: "report.mdx", documentContent: 7 as unknown as string }),
    ["invalid"],
  );
});

test("non-UTF-8 sources are rejected without replacement characters", async () => {
  await write("data/notutf8.csv", Buffer.from([0xff, 0xfe, 0x41, 0x2c, 0x31, 0x0a]));
  await expectDocError(
    resolveChart({
      input: {
        version: 1,
        type: "bar",
        dataSource: { kind: "csv", path: "data/notutf8.csv", bindings: { category: "a", value: "b" } },
      },
      documentPath: "report.mdx",
    }),
    ["invalid"],
  );
});

test("a containing document symlinked into a named room is rejected for root callers", async () => {
  await fsp.symlink(
    path.join(DATA_DIR, "roomA", "doc.md"),
    path.join(DATA_DIR, "anchored.md"),
  );
  try {
    await expectDocError(
      resolveChart({ input: INLINE_SPEC, documentPath: "anchored.md" }),
      ["unauthorized"],
    );
  } finally {
    await fsp.rm(path.join(DATA_DIR, "anchored.md"), { force: true });
  }
});

test("json-data resolves natural graph data via pointer", async () => {
  await write("data/network.json", JSON.stringify({
    network: {
      nodes: [{ id: "a", name: "API" }, { id: "b", name: "DB" }],
      links: [{ source: "a", target: "b", value: 4 }],
    },
  }));
  const snap = await resolveChart({
    input: { version: 1, type: "graph", dataSource: { kind: "json-data", path: "data/network.json", pointer: "/network" } },
    documentPath: "report.mdx",
  });
  assert.deepEqual(snap.chart.data, {
    nodes: [{ id: "a", name: "API" }, { id: "b", name: "DB" }],
    links: [{ source: "a", target: "b", value: 4 }],
  });
  assert.deepEqual(snap.sources.map((s) => s.path), ["data/network.json"]);
});

test("json-data rejects missing pointers, invalid data and bindings", async () => {
  await expectDocError(
    resolveChart({
      input: { version: 1, type: "graph", dataSource: { kind: "json-data", path: "data/network.json", pointer: "/missing" } },
      documentPath: "report.mdx",
    }),
    ["invalid"],
  );
  await expectDocError(
    resolveChart({
      input: { version: 1, type: "graph", dataSource: { kind: "json-data", path: "data/records.json" } },
      documentPath: "report.mdx",
    }),
    ["invalid"],
  );
  const v = validateChart({ version: 1, type: "graph", dataSource: { kind: "json-data", path: "a.json", bindings: { a: "b" } } });
  assert.equal(v.ok, false);
});

test("json-data escapes and unsafe pointers are rejected", async () => {
  const bad = (pointer: string) =>
    resolveChart({
      input: { version: 1, type: "graph", dataSource: { kind: "json-data", path: "data/network.json", pointer } },
      documentPath: "report.mdx",
    });
  await expectDocError(bad("/~x"), ["invalid"]);
  await expectDocError(bad("/__proto__"), ["invalid"]);
});
