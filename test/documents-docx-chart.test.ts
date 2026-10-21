import test from "node:test";
import assert from "node:assert/strict";

import { getSchema } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";

import { editorExtensions } from "../src/vendor/genoffice/apps/docs/src/renderer/editor/extensions";
import {
  chartDataTablePmNodes,
  imageBlockJson,
} from "../src/components/editor/documents/docx-toolbar-commands";
import {
  DocxChartInsertError,
  docxChartAttemptKey,
  docxChartAvailableWidth,
  nextDocxChartAttempt,
  prepareDocxChartInsert,
  runDocxChartInsert,
  type DocxChartAttempt,
  type DocxChartSection,
} from "../src/components/editor/documents/docx-chart-insert";
import { chartPresentation } from "../src/lib/charts/presentation";
import { chartTableRows } from "../src/lib/charts/table";
import type { ChartInput, ChartSnapshot } from "../src/lib/charts/types";

const schema = getSchema(editorExtensions);

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_DATA_URL.split(",")[1], "base64");
const ARTIFACT_KEY = "b".repeat(64);

const CHART: ChartInput = {
  version: 1,
  type: "bar",
  title: "Revenue",
  caption: "Visible caption",
  altText: "Accessible alt",
  description: "Long description",
  data: { categories: ["A", "B"], series: [{ name: "s", values: [1, null] }] },
};

function snapshotFor(input: ChartInput): ChartSnapshot {
  return {
    version: 1,
    input,
    chart: {
      version: 1,
      type: "bar",
      title: "Revenue",
      caption: "Visible caption",
      altText: "Accessible alt",
      description: "Long description",
      data: { categories: ["A", "B"], series: [{ name: "s", values: [1, null] }] },
    },
    sources: [],
    id: "d".repeat(64),
    createdAt: "2026-01-01T00:00:00.000Z",
    engine: { id: "echarts", version: "6.1.0" },
    converterVersion: 1,
  };
}

interface FetchLog {
  url: string;
  method: string;
  body?: Record<string, unknown>;
}

function mockFetch(log: FetchLog[], options?: { failRender?: boolean; failRenderOnce?: boolean }) {
  const saved = globalThis.fetch;
  let renderFailures = options?.failRenderOnce ? 1 : options?.failRender ? Infinity : 0;
  globalThis.fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    log.push({ url: u, method: init?.method ?? "GET", body });
    if (u === "/api/documents/charts/resolve") {
      return Response.json(snapshotFor(body?.input as ChartInput));
    }
    if (u === "/api/documents/charts/create") {
      return Response.json({ virtualPath: body?.virtualPath, revision: "r1", size: 1 });
    }
    if (u === "/api/documents/charts/render") {
      if (renderFailures-- > 0) {
        return Response.json({ error: "worker exploded", code: "worker-failed" }, { status: 500 });
      }
      return Response.json({ jobId: "job-9" });
    }
    if (u === "/api/documents/jobs/job-9") {
      return Response.json({
        jobId: "job-9",
        kind: "chart-render",
        status: "done",
        result: { chartArtifactKey: ARTIFACT_KEY, snapshotId: "d".repeat(64) },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
    if (u === `/api/documents/charts/artifacts/${ARTIFACT_KEY}`) {
      return new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });
    }
    return Response.json({ error: "not found", code: "not-found" }, { status: 404 });
  };
  return () => {
    globalThis.fetch = saved;
  };
}

test("imageBlockJson emits a docProtected image with alt text", () => {
  const node = imageBlockJson(PNG_DATA_URL, { widthPx: 624, heightPx: 340 }, "Revenue");
  assert.ok(node);
  assert.equal(node.type, "docProtected");
  const attrs = node.attrs as Record<string, unknown>;
  assert.equal(attrs.blockType, "image");
  assert.equal(attrs.imageWidthPx, 624);
  const gen = attrs.genImage as { mime: string; altText?: string };
  assert.equal(gen.mime, "image/png");
  assert.equal(gen.altText, "Revenue");
  // Valid in the vendored schema.
  const parsed = schema.nodeFromJSON(node);
  parsed.check();
});

test("chart image + caption paragraph is a schema-valid insert plan", () => {
  const node = imageBlockJson(PNG_DATA_URL, { widthPx: 624, heightPx: 340 }, "Chart");
  assert.ok(node);
  const plan = [
    node,
    { type: "docParagraph", content: [{ type: "text", text: "Caption text" }] },
    { type: "docParagraph" },
  ];
  const doc = schema.nodeFromJSON({ type: "doc", content: plan });
  doc.check();
  assert.equal(doc.childCount, 3);
  assert.equal(doc.child(1).type.name, "docParagraph");
  assert.equal(doc.child(1).textContent, "Caption text");
});

test("chart image + caption insert lands as one transaction at the block boundary", () => {
  const doc = schema.nodeFromJSON({
    type: "doc",
    content: [
      { type: "docParagraph", content: [{ type: "text", text: "before" }] },
      { type: "docParagraph", content: [{ type: "text", text: "after" }] },
    ],
  });
  const state = EditorState.create({ schema, doc });
  const sel = TextSelection.atStart(doc);
  const at = sel.$from.depth >= 1 ? sel.$from.after(1) : doc.content.size;

  const node = imageBlockJson(PNG_DATA_URL, { widthPx: 624, heightPx: 340 }, "Revenue");
  assert.ok(node);
  const image = schema.nodeFromJSON(node);
  const caption = schema.nodeFromJSON({
    type: "docParagraph",
    content: [{ type: "text", text: "Quarterly revenue" }],
  });
  const trailing = schema.nodeFromJSON({ type: "docParagraph" });
  const tr = state.tr.insert(at, [image, caption, trailing]);
  const next = state.apply(tr);
  next.doc.check();
  assert.equal(next.doc.child(1).type.name, "docProtected");
  assert.equal(next.doc.child(2).textContent, "Quarterly revenue");
  assert.equal(next.doc.child(0).textContent, "before");
  assert.equal(next.doc.child(4).textContent, "after");
});

// ── prepareDocxChartInsert ─────────────────────────────────────────────────

test("inline input resolves once, creates a sibling asset and renders the captured chart", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log);
  try {
    const prepared = await prepareDocxChartInsert(
      CHART,
      "reports/test.docx",
      624,
      new AbortController().signal,
    );
    const resolves = log.filter((c) => c.url === "/api/documents/charts/resolve");
    assert.equal(resolves.length, 1, "exactly one resolve call");
    assert.equal(resolves[0].body?.documentPath, "reports/test.docx");
    const creates = log.filter((c) => c.url === "/api/documents/charts/create");
    assert.equal(creates.length, 1);
    assert.match(String(creates[0].body?.virtualPath), /^reports\/revenue\.chart\.json$/);
    const renders = log.filter((c) => c.url === "/api/documents/charts/render");
    assert.equal(renders.length, 1);
    const renderInput = renders[0].body?.input as Record<string, unknown>;
    assert.deepEqual(renderInput, prepared.snapshot.chart as unknown as Record<string, unknown>);
    assert.ok(!("src" in renderInput), "render must use the captured chart, never a src ref");
    assert.equal(renders[0].body?.documentPath, "reports/test.docx");
    assert.equal(prepared.createdPath, "reports/revenue.chart.json");
    assert.equal(prepared.assetPath, "reports/revenue.chart.json");
    assert.equal(prepared.width, 624);
    assert.deepEqual([...prepared.bytes], [...PNG_BYTES]);
  } finally {
    restore();
  }
});

test("src input reuses the referenced canonical asset without a nested ref", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log);
  try {
    const prepared = await prepareDocxChartInsert(
      { version: 1, src: "revenue.chart.json" },
      "reports/test.docx",
      624,
      new AbortController().signal,
    );
    assert.equal(log.filter((c) => c.url === "/api/documents/charts/create").length, 0);
    assert.equal(prepared.assetPath, "reports/revenue.chart.json");
    assert.equal(prepared.createdPath, undefined);
    const renderInput = log.filter((c) => c.url === "/api/documents/charts/render")[0]
      ?.body?.input as Record<string, unknown>;
    assert.ok(!("src" in renderInput));
  } finally {
    restore();
  }
});

test("preparation timeout aborts a late resolution before it can create an asset", async () => {
  const savedFetch = globalThis.fetch;
  let finishResolve!: (response: Response) => void;
  let calls = 0;
  let requestSignal: AbortSignal | null | undefined;
  globalThis.fetch = async (_url, init) => {
    calls++;
    requestSignal = init?.signal;
    return new Promise<Response>((resolve) => { finishResolve = resolve; });
  };
  try {
    await assert.rejects(
      prepareDocxChartInsert(CHART, "reports/test.docx", 624, new AbortController().signal, undefined, {
        deadlineMs: 10,
      }),
      /timed out/,
    );
    assert.equal(requestSignal?.aborted, true);
    finishResolve(Response.json(snapshotFor(CHART)));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, "late resolution must not create an asset after timing out");
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("preparation removes its caller abort listener after success", async () => {
  const restore = mockFetch([]);
  const signal = new AbortController().signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  let added = 0;
  let removed = 0;
  signal.addEventListener = (...args: Parameters<AbortSignal["addEventListener"]>) => {
    added++;
    return add(...args);
  };
  signal.removeEventListener = (...args: Parameters<AbortSignal["removeEventListener"]>) => {
    removed++;
    return remove(...args);
  };
  try {
    await prepareDocxChartInsert(CHART, "reports/test.docx", 624, signal);
    assert.equal(added, removed);
  } finally {
    restore();
  }
});

test("src input normalizes parent segments relative to the document", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log);
  try {
    const prepared = await prepareDocxChartInsert(
      { version: 1, src: "../shared/revenue.chart.json" },
      "reports/test.docx",
      624,
      new AbortController().signal,
    );
    assert.equal(prepared.assetPath, "shared/revenue.chart.json");
    assert.equal(prepared.createdPath, undefined);
  } finally {
    restore();
  }
});

test("render failure reports the created asset path", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log, { failRender: true });
  try {
    const err = await prepareDocxChartInsert(
      CHART,
      "reports/test.docx",
      624,
      new AbortController().signal,
    ).then(() => null).catch((e: unknown) => e as DocxChartInsertError);
    assert.ok(err instanceof DocxChartInsertError);
    assert.equal(err.createdPath, "reports/revenue.chart.json");
    assert.equal(err.assetPath, "reports/revenue.chart.json");
    assert.match(err.message, /worker exploded/);
  } finally {
    restore();
  }
});

test("retry reuses the created sidecar without a duplicate create", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log);
  try {
    const prepared = await prepareDocxChartInsert(
      CHART,
      "reports/test.docx",
      624,
      new AbortController().signal,
      "reports/revenue.chart.json",
    );
    assert.equal(log.filter((c) => c.url === "/api/documents/charts/create").length, 0);
    assert.equal(prepared.assetPath, "reports/revenue.chart.json");
    assert.equal(prepared.createdPath, "reports/revenue.chart.json", "retained for reporting");
  } finally {
    restore();
  }
});

test("late source edits cannot leak into the inserted metadata", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log);
  try {
    const prepared = await prepareDocxChartInsert(
      CHART,
      "reports/test.docx",
      624,
      new AbortController().signal,
    );
    // The render request goes through once with the captured snapshot chart;
    // a later edit to the document's source cannot alter it.
    const render = log.filter((c) => c.url === "/api/documents/charts/render")[0];
    assert.deepEqual(render.body?.input, prepared.snapshot.chart);
    const presentation = chartPresentation(prepared.snapshot.chart);
    assert.equal(presentation.altText, "Accessible alt");
    assert.equal(presentation.caption, "Visible caption");
    assert.equal(presentation.description, "Long description");
    assert.notEqual(presentation.caption, presentation.description);
    assert.notEqual(presentation.altText, "Revenue");
  } finally {
    restore();
  }
});

// ── runDocxChartInsert seam ────────────────────────────────────────────────

function attemptFor(input: ChartInput, docPath: string, width: number): DocxChartAttempt {
  return { key: docxChartAttemptKey(input, docPath, width) };
}

const NOOP_NODES = () => [{ type: "docParagraph" }];

test("runDocxChartInsert retry after render failure creates the asset only once", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log, { failRenderOnce: true });
  try {
    const attempt = attemptFor(CHART, "reports/test.docx", 624);
    let applied = 0;
    await assert.rejects(
      runDocxChartInsert({
        input: CHART,
        documentPath: "reports/test.docx",
        availableWidth: 624,
        signal: new AbortController().signal,
        attempt,
        isCurrent: () => true,
        buildNodes: NOOP_NODES,
        apply: () => { applied += 1; },
      }),
      /worker exploded/,
    );
    assert.equal(attempt.assetPath, "reports/revenue.chart.json", "failed render retains the asset");
    assert.equal(applied, 0);

    await runDocxChartInsert({
      input: CHART,
      documentPath: "reports/test.docx",
      availableWidth: 624,
      signal: new AbortController().signal,
      attempt,
      isCurrent: () => true,
      buildNodes: NOOP_NODES,
      apply: () => { applied += 1; },
    });
    assert.equal(log.filter((c) => c.url === "/api/documents/charts/create").length, 1);
    assert.equal(applied, 1);
  } finally {
    restore();
  }
});

test("runDocxChartInsert never applies when the document changed or aborted mid-flight", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log);
  try {
    const attempt = attemptFor(CHART, "reports/test.docx", 624);
    let applied = 0;
    const err = await runDocxChartInsert({
      input: CHART,
      documentPath: "reports/test.docx",
      availableWidth: 624,
      signal: new AbortController().signal,
      attempt,
      isCurrent: () => false,
      buildNodes: NOOP_NODES,
      apply: () => { applied += 1; },
    }).then(() => null).catch((e: unknown) => e);
    assert.ok(err instanceof DocxChartInsertError);
    assert.equal(err.assetPath, "reports/revenue.chart.json", "stale error reports the saved path");
    assert.equal(applied, 0, "no insertion on a stale document");
  } finally {
    restore();
  }
});

test("nextDocxChartAttempt drops the prior asset when document or draft changes", async () => {
  const log: FetchLog[] = [];
  const restore = mockFetch(log);
  try {
    const a = attemptFor(CHART, "reports/test.docx", 624);
    await runDocxChartInsert({
      input: CHART,
      documentPath: "reports/test.docx",
      availableWidth: 624,
      signal: new AbortController().signal,
      attempt: a,
      isCurrent: () => true,
      buildNodes: NOOP_NODES,
      apply: () => {},
    });
    assert.equal(a.prepared?.assetPath, "reports/revenue.chart.json");

    const b = nextDocxChartAttempt(a, CHART, "other/test.docx", 624);
    assert.notEqual(b, a, "different document must not reuse the prior attempt");
    await runDocxChartInsert({
      input: CHART,
      documentPath: "other/test.docx",
      availableWidth: 624,
      signal: new AbortController().signal,
      attempt: b,
      isCurrent: () => true,
      buildNodes: NOOP_NODES,
      apply: () => {},
    });
    assert.equal(b.prepared?.assetPath, "other/revenue.chart.json");
    const creates = log.filter((c) => c.url === "/api/documents/charts/create");
    assert.equal(creates.length, 2);
    assert.equal(creates[1].body?.virtualPath, "other/revenue.chart.json");
    assert.equal(
      log.filter((c) => c.url === "/api/documents/charts/resolve").length,
      2,
      "a new draft re-resolves rather than reusing a foreign snapshot",
    );
  } finally {
    restore();
  }
});

// ── docxChartAvailableWidth ────────────────────────────────────────────────

function section(overrides: Partial<DocxChartSection["settings"]>): DocxChartSection {
  return {
    firstBlockIndex: 0,
    lastBlockIndex: 50,
    settings: {
      pageWidth: 12240,
      marginLeft: 1440,
      marginRight: 1440,
      columns: 1,
      ...overrides,
    },
  };
}

test("docxChartAvailableWidth derives column width from section geometry", () => {
  const one = docxChartAvailableWidth([section({})], 3);
  assert.equal(one, Math.floor((12240 - 2880) / 15));

  const equalCols = docxChartAvailableWidth([section({ columns: 2 })], 3);
  assert.equal(equalCols, Math.floor(((12240 - 2880) - 720) / 2 / 15));

  const customGap = docxChartAvailableWidth([section({ columns: 2, colSpace: 1440 })], 3);
  assert.equal(customGap, Math.floor(((12240 - 2880) - 1440) / 2 / 15));

  const unequal = docxChartAvailableWidth(
    [section({ columns: 2, colWidths: [3000, 5660] })],
    3,
  );
  assert.equal(unequal, Math.floor(3000 / 15), "smallest positive column wins");
});

test("docxChartAvailableWidth falls back to the final/nearest section then 624", () => {
  const sections = [
    section({}),
    { ...section({ pageWidth: 16838 }), firstBlockIndex: 100, lastBlockIndex: 200 },
  ];
  assert.equal(
    docxChartAvailableWidth(sections, 500),
    Math.floor((16838 - 2880) / 15),
    "beyond-range index uses the prior section",
  );
  assert.equal(docxChartAvailableWidth([], 3), 624);
  assert.equal(docxChartAvailableWidth([section({ pageWidth: 0, marginLeft: 0, marginRight: 0 })], 3), 624);
});

// ── chartDataTablePmNodes ──────────────────────────────────────────────────

test("chart data tables keep zero/null cells and stay schema-valid", () => {
  const rows = chartTableRows({
    version: 1,
    type: "bar",
    data: { categories: ["A", "B"], series: [{ name: "s", values: [1, null] }] },
  });
  assert.deepEqual(rows.body[1], ["B", ""], "null stays an empty cell, not a dropped row");
  const nodes = chartDataTablePmNodes(rows);
  const doc = schema.nodeFromJSON({ type: "doc", content: nodes });
  doc.check();
  const table = doc.child(0);
  assert.equal(table.type.name, "docTable");
});

test("chart data tables split past 199 body rows and repeat the header", () => {
  const body = Array.from({ length: 250 }, (_, i) => [`r${i}`, String(i)]);
  const nodes = chartDataTablePmNodes({ header: ["name", "v"], body });
  const tables = nodes.filter((n) => n.type === "docTable");
  assert.equal(tables.length, 2);
  const doc = schema.nodeFromJSON({ type: "doc", content: nodes });
  doc.check();
  assert.equal(doc.child(0).child(0).child(0).textContent, "name");
  const secondTable = nodes.findIndex((n, i) => n.type === "docTable" && i > 0);
  assert.equal(doc.child(secondTable).child(0).child(0).textContent, "name", "header repeated");
  const firstRows = doc.child(0).childCount;
  const secondRows = doc.child(secondTable).childCount;
  assert.equal(firstRows + secondRows - 2, 250, "no row dropped or duplicated");
});

test("presentation keeps caption, alt and description distinct", () => {
  const p = chartPresentation({
    version: 1,
    type: "bar",
    title: "T",
    caption: "C",
    altText: "A",
    description: "D",
    data: { categories: [], series: [] },
  });
  assert.equal(p.altText, "A");
  assert.equal(p.caption, "C");
  assert.equal(p.description, "D");
  const minimal = chartPresentation({
    version: 1,
    type: "bar",
    data: { categories: [], series: [] },
  });
  assert.equal(minimal.altText, "bar chart");
  assert.equal(minimal.caption, "");
});
