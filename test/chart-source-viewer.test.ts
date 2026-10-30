import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import * as React from "react";
import ts from "typescript";
import { CHART_TYPES } from "../src/lib/charts/catalog";
import { createChartSpec } from "../src/lib/charts/templates";
import { parseChartSource } from "../src/lib/charts/parse";
import { isGlType } from "../src/lib/charts/gallery-types";
import { toEChartsOption } from "../src/lib/charts/options";
import { renderChartSvg } from "../server/documents/charts/svg";

const requireActual = createRequire(import.meta.url);
const { JSDOM } = requireActual("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};
const script = ts.transpileModule(
  readFileSync(new URL("../src/components/editor/source-viewer.tsx", import.meta.url), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } },
).outputText;

const candlestick = {
  version: 1, type: "candlestick", title: "test",
  data: {
    categories: ["Mon", "Tue", "Wed"],
    series: [{
      name: "Price",
      values: [
        { open: 20, close: 34, low: 10, high: 38 },
        { open: 34, close: 30, low: 24, high: 40 },
        { open: 30, close: 45, low: 28, high: 48 },
      ],
    }],
  },
};

interface EditorProps {
  value: string;
  onChange?: (value: string) => void;
  options: { readOnly?: boolean };
}

async function mountViewer(source: string, path = "Charts/test.chart.json") {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const { window } = dom;
  const globals: Record<string, unknown> = {
    window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    MutationObserver: window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globals.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === "PUT") return new Response(null, { status: 200 });
    if (url === "/api/documents/charts/resolve") {
      return Response.json({ chart: createChartSpec("bar"), id: "test-snapshot" });
    }
    return new Response(source);
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let editorProps: EditorProps | undefined;
  const Monaco = (props: EditorProps) => {
    editorProps = props;
    return React.createElement("textarea", {
      "data-monaco": true, value: props.value, readOnly: props.options.readOnly,
      onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => props.onChange?.(event.currentTarget.value),
    });
  };
  const modules: Record<string, unknown> = {
    "@monaco-editor/react": { __esModule: true, default: Monaco, loader: { config() {} } },
    "@/components/ui/button": {
      Button: ({ children, onClick, disabled, title }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
        React.createElement("button", { onClick, disabled, title }, children),
    },
    "@/components/layout/viewer-toolbar": {
      ViewerToolbar: ({ children, badge }: { children: React.ReactNode; badge: string }) =>
        React.createElement("header", null, badge, children),
    },
    "@/components/theme-provider": { useTheme: () => ({ resolvedTheme: "dark" }) },
    "@/hooks/use-editor-settings": { useEditorSettings: () => ({ theme: "app" }) },
    "./html-highlighter": { HtmlHighlighter: ({ children }: { children: React.ReactNode }) => children },
    "./editor-toolbar": { SplitScreenIcon: () => null },
    "@/hooks/use-split-resize": { useSplitResize: () => ({ leftPct: 50 }) },
    "./split-ruler": { SplitRuler: () => null },
    "@/components/charts/resolved-chart": requireActual("../src/components/charts/resolved-chart.tsx"),
    "@/lib/charts/parse": requireActual("../src/lib/charts/parse.ts"),
    "@/i18n/use-locale": requireActual("../src/i18n/use-locale.ts"),
  };
  const exports: { SourceViewer?: React.ComponentType<{ path: string; title: string }> } = {};
  vm.runInNewContext(script, {
    exports, window, document: window.document, setTimeout,
    fetch: globals.fetch,
    require: (name: string) => modules[name] ?? requireActual(name),
  });
  const { createRoot } = await import("react-dom/client");
  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(exports.SourceViewer!, { path, title: "Test" }));
  });
  const button = (label: string) => {
    const found = [...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
    assert.ok(found, `${label} button exists`);
    return found;
  };
  return {
    container, calls,
    async click(label: string) {
      await React.act(async () => { button(label).click(); });
    },
    async edit(text: string) {
      await React.act(async () => { editorProps!.onChange!(text); });
    },
    editor: () => editorProps!,
    async cleanup() {
      await React.act(async () => root.unmount());
      window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

test("standalone candlestick Preview renders the shared chart instead of read-only JSON", async () => {
  const m = await mountViewer(JSON.stringify(candlestick), "My Room/Charts/test.CHART.JSON");
  try {
    assert.equal(m.editor().options.readOnly, undefined);
    await m.click("Preview");
    assert.ok(m.container.querySelector('figure[data-chart-type="candlestick"]'));
    assert.equal(m.container.querySelector("[data-monaco]"), null);
    assert.equal(m.calls[0].url, "/api/assets/My%20Room/Charts/test.CHART.JSON");
    assert.equal(m.calls.length, 1, "inline previews neither save nor call the daemon");
  } finally { await m.cleanup(); }
});

test("all 46 standalone chart starters enter the shared SVG/WebGL preview", async () => {
  for (const type of CHART_TYPES) {
    const m = await mountViewer(JSON.stringify(createChartSpec(type)));
    try {
      await m.click("Preview");
      assert.ok(m.container.querySelector(`figure[data-chart-type="${type}"]`), type);
      assert.equal(m.container.querySelector('[role="alert"]'), null, type);
    } finally { await m.cleanup(); }
  }
});

test("Preview uses unsaved chart edits and returning to Edit preserves them", async () => {
  const m = await mountViewer(JSON.stringify(candlestick));
  try {
    const edited = JSON.stringify({ ...createChartSpec("radar"), title: "Unsaved radar" });
    await m.edit(edited);
    await m.click("Preview");
    assert.ok(m.container.querySelector('figure[data-chart-type="radar"] [aria-label="Unsaved radar"]'));
    await m.click("Edit");
    assert.equal(m.editor().value, edited);
    assert.equal(m.calls.length, 1);
    await m.click("Save");
    assert.equal(m.calls.at(-1)!.init?.method, "PUT");
    assert.equal(m.calls.at(-1)!.init?.body, edited);
    assert.ok(m.container.querySelector('figure[data-chart-type="radar"]'));
  } finally { await m.cleanup(); }
});

test("malformed JSON and invalid chart data show errors without losing the editable draft", async () => {
  const m = await mountViewer(JSON.stringify(candlestick));
  try {
    for (const invalid of ["{broken", JSON.stringify({ ...candlestick, data: {} })]) {
      await m.edit(invalid);
      await m.click("Preview");
      assert.ok(m.container.querySelector('[role="alert"]'));
      assert.equal(m.container.querySelector("figure"), null);
      await m.click("Edit");
      assert.equal(m.editor().value, invalid);
    }
    await m.edit(JSON.stringify(candlestick));
    await m.click("Preview");
    assert.ok(m.container.querySelector('figure[data-chart-type="candlestick"]'));
  } finally { await m.cleanup(); }
});

test("standalone file-backed chart previews resolve with the chart asset's document path", async () => {
  const spec = {
    version: 1, type: "bar",
    dataSource: { kind: "csv", path: "data.csv", bindings: { categories: "month", "s.v": "value" } },
  };
  const m = await mountViewer(JSON.stringify(spec), "Charts/sourced.chart.json");
  try {
    await m.click("Preview");
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    const request = m.calls.find((call) => call.url === "/api/documents/charts/resolve");
    assert.ok(request);
    assert.deepEqual(JSON.parse(request.init!.body as string), {
      input: spec, documentPath: "Charts/sourced.chart.json",
    });
    assert.ok(m.container.querySelector('figure[data-chart-type="bar"]'));
  } finally { await m.cleanup(); }
});

test("ordinary JSON files retain the source viewer instead of being treated as charts", async () => {
  const m = await mountViewer(JSON.stringify(candlestick), "settings.json");
  try {
    await m.click("Preview");
    assert.equal(m.container.querySelector("figure"), null);
    assert.equal(m.editor().options.readOnly, true);
  } finally { await m.cleanup(); }
});

test("the reported candlestick converts OHLC correctly and renders SVG; every non-GL starter renders", async () => {
  const parsed = parseChartSource(JSON.stringify(candlestick));
  assert.ok(parsed.ok && "data" in parsed.value);
  const context = { width: 640, height: 360, theme: "light", locale: "en", fontFamily: "Liberation Sans", mode: "static" } as const;
  const chart = createChartSpec("candlestick");
  assert.deepEqual(chart.data, candlestick.data);
  const option = toEChartsOption(chart, context) as { series: Array<{ data: number[][] }> };
  assert.deepEqual(option.series[0].data, [[20, 34, 10, 38], [34, 30, 24, 40], [30, 45, 28, 48]]);
  for (const type of CHART_TYPES.filter((type) => !isGlType(type))) {
    const svg = await renderChartSvg(createChartSpec(type), context);
    assert.match(svg, /<svg/, type);
    assert.match(svg, /<(path|rect|circle|polygon)/, type);
  }
});
