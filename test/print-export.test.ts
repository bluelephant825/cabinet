import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import type { ChartInput } from "../src/lib/charts/types";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};

const CHART: ChartInput = {
  version: 1,
  type: "bar",
  title: "Print chart",
  caption: "print caption",
  data: { categories: ["A", "B"], series: [{ name: "s", values: [1, 2] }] },
};

const SNAPSHOT = {
  version: 1,
  input: CHART,
  chart: CHART,
  sources: [],
  id: "c".repeat(64),
  createdAt: "2026-01-01T00:00:00.000Z",
  engine: { id: "echarts", version: "6.1.0" },
  converterVersion: 1,
};

const ARTIFACT_KEY = "a".repeat(64);
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect width="100" height="50"/></svg>');

interface Setup {
  window: Window & typeof globalThis;
  calls: string[];
  revokeCount(): number;
  cleanup(): void;
}

function setupDom(fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>): Setup {
  const { window } = new JSDOM(
    "<div id='host' class='tiptap'></div>",
    { url: "http://localhost" },
  );
  const calls: string[] = [];
  let revocations = 0;
  const createUrl = (() => {
    let n = 0;
    return () => `blob:chart-${++n}`;
  })();

  const defaultFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    calls.push(`${init?.method ?? "GET"} ${u}`);
    if (u === "/api/documents/charts/resolve-batch") {
      const body = JSON.parse(String(init?.body)) as { inputs: ChartInput[] };
      return Response.json({
        snapshots: body.inputs.map((input) => ({ ...SNAPSHOT, input, chart: input })),
      });
    }
    if (u === "/api/documents/charts/resolve") {
      const body = JSON.parse(String(init?.body)) as { input: ChartInput };
      return Response.json({ ...SNAPSHOT, input: body.input, chart: body.input });
    }
    if (u === "/api/documents/charts/render") {
      return Response.json({ jobId: "job-1" });
    }
    if (u === "/api/documents/jobs/job-1") {
      return Response.json({
        jobId: "job-1",
        kind: "chart-render",
        status: "done",
        result: { chartArtifactKey: ARTIFACT_KEY, snapshotId: "c".repeat(64) },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
    if (u === `/api/documents/charts/artifacts/${ARTIFACT_KEY}`) {
      return new Response(SVG_BYTES, { headers: { "content-type": "image/svg+xml" } });
    }
    return Response.json({ error: "not found", code: "not-found" }, { status: 404 });
  };

  const globals: Record<string, unknown> = {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    DOMParser: window.DOMParser,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    fetch: fetchImpl ?? defaultFetch,
  };
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const savedCreate = URL.createObjectURL;
  const savedRevoke = URL.revokeObjectURL;
  URL.createObjectURL = createUrl as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => { revocations += 1; }) as typeof URL.revokeObjectURL;

  return {
    window,
    calls,
    revokeCount: () => revocations,
    cleanup() {
      URL.createObjectURL = savedCreate;
      URL.revokeObjectURL = savedRevoke;
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

const SETTINGS = { paperSize: "a4", orientation: "portrait" } as never;

test("print export replaces chart node views with static svg images", async () => {
  const env = setupDom();
  try {
    const editor = env.window.document.getElementById("host") as HTMLElement;
    editor.innerHTML = `<div data-cabinet-chart-source='${JSON.stringify(CHART).replace(/'/g, "&#39;")}' data-cabinet-chart-format="fence"><button>toolbar</button><div class="preview">live</div></div><p>tail</p>`;
    const { preparePrintExport } = await import("../src/lib/markdown/print-export");
    const prepared = await preparePrintExport(editor, SETTINGS, { documentPath: "docs/a.md", documentContent: "x" });
    const root = env.window.document.getElementById("cabinet-pdf-print-root")!;
    const host = root.querySelector("[data-cabinet-chart-source]") as HTMLElement;
    assert.ok(host, "chart host must keep its source attribute");
    assert.equal(host.getAttribute("data-cabinet-chart-source"), JSON.stringify(CHART));
    const img = host.querySelector("img");
    assert.ok(img, "expected an img with the rendered svg blob");
    assert.match(img!.src, /^blob:chart-/);
    assert.equal(img!.alt, "Print chart");
    const caption = host.querySelector("figcaption");
    assert.equal(caption?.textContent, "print caption");
    assert.equal(root.textContent?.includes("toolbar"), false, "interactive controls must not print");
    assert.ok(env.calls.some((c) => c === "POST /api/documents/charts/resolve-batch"));
    assert.ok(env.calls.some((c) => c === "POST /api/documents/charts/render"));
    assert.ok(env.calls.some((c) => c === `GET /api/documents/charts/artifacts/${ARTIFACT_KEY}`));
    prepared.cleanup();
    assert.equal(env.revokeCount(), 1, "cleanup must revoke the blob url");
    assert.equal(env.window.document.getElementById("cabinet-pdf-print-root"), null);
  } finally {
    env.cleanup();
  }
});

test("print export keeps the data table when the source node rendered one", async () => {
  const env = setupDom();
  try {
    const editor = env.window.document.getElementById("host") as HTMLElement;
    editor.innerHTML = `<div data-cabinet-chart-source='${JSON.stringify(CHART).replace(/'/g, "&#39;")}' data-cabinet-chart-format="fence"><table><tr><td>x</td></tr></table></div>`;
    const { preparePrintExport } = await import("../src/lib/markdown/print-export");
    const prepared = await preparePrintExport(editor, SETTINGS, { documentPath: "docs/a.md" });
    const root = env.window.document.getElementById("cabinet-pdf-print-root")!;
    const table = root.querySelector("[data-cabinet-chart-source] table");
    assert.ok(table, "data table expected");
    assert.ok(table!.textContent!.includes("category"));
    assert.ok(table!.textContent!.includes("s"));
    prepared.cleanup();
  } finally {
    env.cleanup();
  }
});

test("print export renders mdx chart blocks", async () => {
  const env = setupDom();
  try {
    const editor = env.window.document.getElementById("host") as HTMLElement;
    const { serializeChartMdx } = await import("../src/lib/charts/mdx");
    const src = serializeChartMdx(CHART, 240);
    editor.innerHTML = `<div data-cabinet-chart-source="${src.replace(/"/g, "&quot;")}" data-cabinet-chart-format="mdx"><div>preview</div></div>`;
    const { preparePrintExport } = await import("../src/lib/markdown/print-export");
    const prepared = await preparePrintExport(editor, SETTINGS, { documentPath: "docs/a.md" });
    const root = env.window.document.getElementById("cabinet-pdf-print-root")!;
    assert.ok(root.querySelector("[data-cabinet-chart-source] img"), "mdx chart should render to an img");
    prepared.cleanup();
  } finally {
    env.cleanup();
  }
});

test("invalid chart sources fail the export visibly", async () => {
  const env = setupDom();
  try {
    const editor = env.window.document.getElementById("host") as HTMLElement;
    editor.innerHTML = `<div data-cabinet-chart-source="not json" data-cabinet-chart-format="fence"><div>preview</div></div>`;
    const { preparePrintExport } = await import("../src/lib/markdown/print-export");
    await assert.rejects(
      () => preparePrintExport(editor, SETTINGS, { documentPath: "docs/a.md" }),
      /invalid/i,
    );
    assert.equal(env.window.document.getElementById("cabinet-pdf-print-root"), null, "failure must clean the print root");
  } finally {
    env.cleanup();
  }
});

test("service errors surface and clean up", async () => {
  const env = setupDom(async (url) => {
    const u = String(url);
    if (u === "/api/documents/charts/resolve-batch") {
      return Response.json({ error: "source exploded", code: "invalid" }, { status: 422 });
    }
    return Response.json({ error: "nope", code: "not-found" }, { status: 404 });
  });
  try {
    const editor = env.window.document.getElementById("host") as HTMLElement;
    editor.innerHTML = `<div data-cabinet-chart-source='${JSON.stringify(CHART).replace(/'/g, "&#39;")}' data-cabinet-chart-format="fence"></div>`;
    const { preparePrintExport } = await import("../src/lib/markdown/print-export");
    await assert.rejects(
      () => preparePrintExport(editor, SETTINGS, { documentPath: "docs/a.md" }),
      /source exploded/,
    );
  } finally {
    env.cleanup();
  }
});

test("export without charts works without a document context", async () => {
  const env = setupDom();
  try {
    const editor = env.window.document.getElementById("host") as HTMLElement;
    editor.innerHTML = "<p>plain</p>";
    const { preparePrintExport } = await import("../src/lib/markdown/print-export");
    const prepared = await preparePrintExport(editor, SETTINGS);
    assert.equal(prepared.orientation, "portrait");
    prepared.cleanup();
  } finally {
    env.cleanup();
  }
});
