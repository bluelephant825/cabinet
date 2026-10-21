import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import type { ChartInput } from "@/lib/charts/types";
import { createChartSpec } from "@/lib/charts/templates";
import { parseChartSource, resolvedInlineChart } from "@/lib/charts/parse";
import { serializeChartMdx, findChartMdx, chartMdxToHtml } from "@/lib/charts/mdx";
import { markdownToHtml } from "@/lib/markdown/to-html";
import { htmlToMarkdown } from "@/lib/markdown/to-markdown";
import { toEChartsOption } from "@/lib/charts/options";
import { validateChart } from "@/lib/charts/schema";
import type { ChartRenderContext, ChartType } from "@/lib/charts/types";
import type { Editor } from "@tiptap/core";

const CHART_TYPES: ChartType[] = [
  "bar", "line", "area", "pie", "donut",
  "scatter", "radar", "heatmap", "treemap", "map",
];

const CONTEXT: ChartRenderContext = {
  width: 640,
  height: 360,
  theme: "light",
  locale: "en-US",
  fontFamily: "Liberation Sans",
  mode: "static",
};

test("chart node views subscribe to Cabinet's theme provider", async () => {
  for (const name of ["chart-codeblock.tsx", "chart-mdx.tsx"]) {
    const source = await readFile(new URL(`../src/components/editor/extensions/${name}`, import.meta.url), "utf8");
    assert.match(source, /import \{ useTheme \} from "@\/components\/theme-provider"/);
    assert.doesNotMatch(source, /from "next-themes"/);
  }
});

test("createChartSpec produces a valid spec for all 10 chart types", () => {
  for (const type of CHART_TYPES) {
    const spec = createChartSpec(type);
    const result = validateChart(spec);
    assert.ok(result.ok, `template for ${type} must validate: ${JSON.stringify(!result.ok && result.errors)}`);
    assert.equal(spec.type, type);
    assert.equal(spec.version, 1);
  }
});

test("every template resolves inline and generates ECharts options", () => {
  for (const type of CHART_TYPES) {
    const spec = createChartSpec(type);
    const resolved = resolvedInlineChart(spec);
    assert.ok(resolved, `template for ${type} must resolve inline`);
    const option = toEChartsOption(resolved, CONTEXT);
    assert.ok(option && typeof option === "object", `option for ${type}`);
  }
});

test("parseChartSource accepts valid JSON specs", () => {
  const spec = createChartSpec("bar");
  const result = parseChartSource(JSON.stringify(spec));
  assert.ok(result.ok);
});

test("parseChartSource reports malformed JSON as a validation error", () => {
  const result = parseChartSource("{ not json");
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.errors[0].code, "json");
});

test("parseChartSource rejects structurally invalid charts", () => {
  const result = parseChartSource('{"version":1,"type":"nope","data":{}}');
  assert.equal(result.ok, false);
});

test("resolvedInlineChart returns null for refs and dataSource specs", () => {
  assert.equal(resolvedInlineChart({ version: 1, src: "a.chart.json" }), null);
  const spec = {
    version: 1 as const,
    type: "bar" as const,
    dataSource: {
      kind: "csv" as const,
      path: "data/x.csv",
      bindings: { categories: "month", "s.y": "value" },
    },
  };
  const validated = validateChart(spec);
  assert.ok(validated.ok, `dataSource fixture should validate: ${JSON.stringify(!validated.ok && validated.errors)}`);
  if (validated.ok) assert.equal(resolvedInlineChart(validated.value), null);
});

test("serialized chart MDX for every template round-trips intact", () => {
  for (const type of CHART_TYPES) {
    const spec = createChartSpec(type);
    const md = serializeChartMdx(spec);
    const [match] = findChartMdx(md);
    assert.equal(match.error, undefined, `template ${type} serialization must re-parse`);
    assert.deepEqual(match.input, spec);
  }
});

test("```jsx live fences degrade to ordinary code and never execute", async () => {
  const md = "```jsx live\nconst x = <div>{1+1}</div>;\n```";
  const html = await markdownToHtml(md);
  assert.ok(!html.includes("data-live-code"), "no live-code marker survives");
  assert.ok(!html.includes("data-cabinet-chart"), "no chart marker appears");
  assert.match(html, /<code[^>]*>/, "renders as an ordinary code block");
  const md2 = htmlToMarkdown(html);
  assert.match(md2, /```jsx\nconst x = <div>\{1\+1\}<\/div>;\n```/, "degrades to a plain jsx fence");
});

test("echarts fences round-trip as echarts code blocks", async () => {
  const spec = JSON.stringify(createChartSpec("bar"), null, 2);
  const md = `\`\`\`echarts\n${spec}\n\`\`\``;
  const html = await markdownToHtml(md);
  const md2 = htmlToMarkdown(html);
  assert.ok(md2.includes("```echarts"), md2);
  assert.ok(md2.includes('"type": "bar"'), md2);
});

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
};

async function createEditor(content = "<p>before</p>") {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals: Record<string, unknown> = {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    DocumentFragment: window.DocumentFragment,
    DOMParser: window.DOMParser,
    XMLSerializer: window.XMLSerializer,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  };
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const { Editor } = await import("@tiptap/core");
  const StarterKit = (await import("@tiptap/starter-kit")).default;
  const { ChartMdx } = await import("@/components/editor/extensions/chart-mdx");

  const BareChartMdx = ChartMdx.extend({
    addNodeView() {
      return undefined as never;
    },
  });

  const editor = new Editor({
    element: window.document.createElement("div"),
    extensions: [StarterKit, BareChartMdx],
    content,
  });

  return {
    editor,
    cleanup() {
      editor.destroy();
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

function insertChart(editor: Editor, source: string) {
  return editor.commands.insertContent({
    type: "chartMdx",
    attrs: { source },
  });
}

test("chartMdx parses marker HTML and re-serializes the source", async () => {
  const { editor, cleanup } = await createEditor("<p>doc</p>");
  try {
    const src = serializeChartMdx(createChartSpec("bar"));
    const escaped = src.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    editor.commands.setContent(
      `<p>lead</p><div data-cabinet-chart="true" data-chart-source="${escaped}"></div>`,
    );
    const json = editor.getJSON() as { content: { type: string; attrs?: { source?: string } }[] };
    const chartNode = json.content.find((n) => n.type === "chartMdx");
    assert.ok(chartNode, "marker parses to a chartMdx node");
    assert.equal(chartNode?.attrs?.source, src);
    const html = editor.getHTML();
    assert.ok(html.includes("data-cabinet-chart"), html);
    const md = htmlToMarkdown(html);
    assert.ok(md.includes(src), md);
  } finally {
    cleanup();
  }
});

test("chart Apply is a single undo unit", async () => {
  const src = serializeChartMdx(createChartSpec("bar"));
  const escaped = src.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const { editor, cleanup } = await createEditor(
    `<p>before</p><div data-cabinet-chart="true" data-chart-source="${escaped}">chart</div>`,
  );
  try {
    const edited = { ...createChartSpec("bar"), title: "Edited title" };
    const newSource = serializeChartMdx(edited);
    let applied = false;
    editor
      .chain()
      .command(({ tr, state }) => {
        state.doc.descendants((node, pos) => {
          if (applied || node.type.name !== "chartMdx") return true;
          tr.setNodeMarkup(pos, undefined, { ...node.attrs, source: newSource });
          applied = true;
          return false;
        });
        return applied;
      })
      .run();
    assert.ok(applied);

    const afterApply = editor.getJSON() as {
      content: { type: string; attrs?: { source?: string } }[];
    };
    const appliedNode = afterApply.content.find((n) => n.type === "chartMdx");
    assert.equal(appliedNode?.attrs?.source, newSource);

    editor.commands.undo();
    const reverted = editor.getJSON() as {
      content: { type: string; attrs?: { source?: string } }[];
    };
    const revertedNode = reverted.content.find((n) => n.type === "chartMdx");
    assert.equal(
      revertedNode?.attrs?.source,
      src,
      "one undo restores the original chart source",
    );
    assert.equal(editor.can().undo(), false, "apply produced exactly one undo step");
  } finally {
    cleanup();
  }
});

test("user edits after a chart state update are preserved", async () => {
  const { editor, cleanup } = await createEditor("<p>first</p>");
  try {
    const src = serializeChartMdx(createChartSpec("line"));
    insertChart(editor, src);

    const edited = { ...createChartSpec("line"), title: "New title" };
    const newSource = serializeChartMdx(edited);
    editor
      .chain()
      .command(({ tr, state }) => {
        let done = false;
        state.doc.descendants((node, pos) => {
          if (!done && node.type.name === "chartMdx") {
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, source: newSource });
            done = true;
          }
          return !done;
        });
        return done;
      })
      .insertContent("<p>typed after</p>")
      .run();

    const json = editor.getJSON() as {
      content: { type: string; attrs?: { source?: string }; content?: { text?: string }[] }[];
    };
    const chartNode = json.content.find((n) => n.type === "chartMdx");
    assert.equal(chartNode?.attrs?.source, newSource);
    const texts = JSON.stringify(json);
    assert.ok(texts.includes("typed after"));
    assert.ok(texts.includes("first"));
  } finally {
    cleanup();
  }
});

test("invalid chart source round-trips without losing text", async () => {
  const { editor, cleanup } = await createEditor("<p>doc</p>");
  try {
    const bad = `<Chart spec={{version:1,type:'bogus'}} />`;
    const escaped = bad.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    editor.commands.setContent(
      `<div data-cabinet-chart="true" data-chart-source="${escaped}"></div>`,
    );
    const html = editor.getHTML();
    const md = htmlToMarkdown(html);
    assert.ok(md.includes(bad), `invalid source must survive serialization: ${md}`);

    const matches = findChartMdx(md);
    assert.equal(matches.length, 1);
    assert.ok(matches[0].error, "bad spec reports an error at parse time");
    assert.match(chartMdxToHtml(md), /data-cabinet-chart="true"/, "still-invalid source re-converts to a marker");
  } finally {
    cleanup();
  }
});

test("markdown to tiptap to markdown round-trip preserves invalid chart tags", async () => {
  const { editor, cleanup } = await createEditor("<p>doc</p>");
  try {
    const cases = [
      `<Chart spec={{"version":1,"type":"bogus","data":{"categories":["a"],"series":[{"name":"s","values":[1]}]}}} />`,
      `<Chart spec={{"version":1,"type":"bar","data":{"categories":["a"],"series":[{"name":"s","values":[1]}]}}} unknown="x" />`,
      `<Chart spec={buildSpec()} />`,
      `<Chart spec={{"version":1,"type":"bar","data":{"categories":["a"],"series":[{"name":"s","values":[1]}]}}}></Chart>`,
    ];
    for (const tag of cases) {
      const html = await markdownToHtml(`lead ${tag} tail`, "page");
      assert.match(html, /data-cabinet-chart="true"/, `marker for ${tag.slice(0, 40)}`);
      editor.commands.setContent(html);
      const html2 = editor.getHTML();
      const md2 = htmlToMarkdown(html2);
      assert.ok(md2.includes(tag), `source must survive: got ${md2}`);

      const html3 = await markdownToHtml(md2, "page");
      editor.commands.setContent(html3);
      const md3 = htmlToMarkdown(editor.getHTML());
      assert.ok(md3.includes(tag), `source must survive a second cycle: got ${md3}`);
    }
  } finally {
    cleanup();
  }
});

function setupJsdomGlobals(window: Window & typeof globalThis) {
  const globals: Record<string, unknown> = {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLSelectElement: window.HTMLSelectElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    MutationObserver: window.MutationObserver,
    DocumentFragment: window.DocumentFragment,
    DOMParser: window.DOMParser,
    XMLSerializer: window.XMLSerializer,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver = RO;
  globals.ResizeObserver = RO;
  (window as unknown as { confirm: () => boolean }).confirm = () => true;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return () => {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
}

async function mountChartEditor(value: ChartInput) {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const restore = setupJsdomGlobals(window);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ChartEditor } = await import("@/components/charts/chart-editor");
  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  const applied: ChartInput[] = [];
  let cancelled = 0;
  await React.act(async () => {
    root.render(React.createElement(ChartEditor, {
      value,
      onApply: (v: ChartInput) => applied.push(v),
      onCancel: () => { cancelled += 1; },
    }));
  });
  return {
    window,
    container,
    applied,
    React,
    isCancelled: () => cancelled,
    async unmount() {
      await React.act(async () => root.unmount());
    },
    restore,
  };
}

function setFieldValue(window: Window & typeof globalThis, el: Element, value: string) {
  const proto =
    el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype
    : el instanceof window.HTMLSelectElement ? window.HTMLSelectElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new window.Event(el instanceof window.HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

function clickEl(window: Window & typeof globalThis, el: Element) {
  el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
  assert.ok(btn, `button "${text}" not found`);
  return btn as HTMLButtonElement;
}

function findLabeledField(container: HTMLElement, labelText: string): HTMLElement {
  const label = [...container.querySelectorAll("label")].find((l) => l.textContent?.trim().startsWith(labelText));
  assert.ok(label, `label "${labelText}" not found`);
  const field = label.querySelector("input,textarea,select");
  assert.ok(field, `field inside "${labelText}" label not found`);
  return field as HTMLElement;
}

test("mounted: blank title applies without the title field", async () => {
  const m = await mountChartEditor(createChartSpec("bar"));
  try {
    const titleInput = findLabeledField(m.container, "Title") as HTMLInputElement;
    assert.ok(titleInput.value.length > 0);
    await m.React.act(async () => { setFieldValue(m.window, titleInput, ""); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    const out = m.applied[0] as { title?: string };
    assert.equal(out.title, undefined, "cleared title is omitted, not undefined-valued");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: switching bar to scatter applies a valid scatter spec", async () => {
  const m = await mountChartEditor(createChartSpec("bar"));
  try {
    const typeSelect = findLabeledField(m.container, "Chart type") as HTMLSelectElement;
    await m.React.act(async () => { setFieldValue(m.window, typeSelect, "scatter"); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    const out = m.applied[0];
    assert.ok("type" in out && out.type === "scatter");
    const check = validateChart(out);
    assert.ok(check.ok, `applied spec must validate: ${JSON.stringify(!check.ok && check.errors)}`);
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: dataSource mode applies with no inline data", async () => {
  const dsSpec = {
    version: 1 as const,
    type: "bar" as const,
    title: "DS chart",
    dataSource: { kind: "csv" as const, path: "data/m.csv", bindings: { categories: "month", "s.v": "value" } },
  };
  const m = await mountChartEditor(dsSpec);
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    const out = m.applied[0] as { data?: unknown; dataSource?: unknown; title?: string };
    assert.ok(out.dataSource, "dataSource is applied");
    assert.equal(out.data, undefined);
    assert.equal(out.title, "DS chart", "spec metadata survives the template seed");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: ref mode applies a file reference", async () => {
  const m = await mountChartEditor({ version: 1, src: "charts/revenue.chart.json" });
  try {
    const pathInput = findLabeledField(m.container, "Chart file path") as HTMLInputElement;
    assert.equal(pathInput.value, "charts/revenue.chart.json");
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    assert.deepEqual(m.applied[0], { version: 1, src: "charts/revenue.chart.json" });
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: JSON tab edits survive switching to Design", async () => {
  const spec = createChartSpec("bar");
  const m = await mountChartEditor(spec);
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "JSON")); });
    const jsonArea = m.container.querySelector("textarea");
    assert.ok(jsonArea, "JSON textarea visible");
    const edited = { ...spec, title: "Via JSON" };
    await m.React.act(async () => { setFieldValue(m.window, jsonArea, JSON.stringify(edited, null, 2)); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Design")); });
    const titleInput = findLabeledField(m.container, "Title") as HTMLInputElement;
    assert.equal(titleInput.value, "Via JSON");
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    assert.equal((m.applied[0] as { title?: string }).title, "Via JSON");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: invalid JSON cannot apply the old spec", async () => {
  const m = await mountChartEditor(createChartSpec("bar"));
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "JSON")); });
    const jsonArea = m.container.querySelector("textarea")!;
    await m.React.act(async () => { setFieldValue(m.window, jsonArea, "{ not json"); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 0, "invalid JSON must not apply");
    assert.ok(m.container.querySelector('[role="alert"]'), "error feedback shown");

    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Design")); });
    assert.ok(m.container.querySelector("textarea"), "invalid JSON keeps the JSON tab active");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: Cancel invokes onCancel and never applies", async () => {
  const m = await mountChartEditor(createChartSpec("bar"));
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Cancel")); });
    assert.equal(m.isCancelled(), 1);
    assert.equal(m.applied.length, 0);
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: invalid geometry JSON blocks Apply", async () => {
  const m = await mountChartEditor(createChartSpec("map"));
  try {
    const geoArea = findLabeledField(m.container, "Geometry") as HTMLTextAreaElement;
    await m.React.act(async () => { setFieldValue(m.window, geoArea, "{ broken"); });
    const applyBtn = findButton(m.container, "Apply");
    assert.ok(applyBtn.disabled, "Apply is disabled while a sub-draft is invalid");
    await m.React.act(async () => { clickEl(m.window, applyBtn); });
    assert.equal(m.applied.length, 0);
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: clearing a required numeric field never becomes zero", async () => {
  const m = await mountChartEditor(createChartSpec("scatter"));
  try {
    const cells = [...m.container.querySelectorAll("input")].filter((i) => i.className.includes("w-16"));
    const pointX = cells[1] as HTMLInputElement;
    assert.equal(pointX.value, "10");
    await m.React.act(async () => { setFieldValue(m.window, pointX, ""); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 0, "cleared required value blocks apply rather than becoming 0");
    assert.ok(m.container.querySelector('[role="alert"]'), "validation errors surface");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: two editors get independent radio groups", async () => {
  const first = await mountChartEditor(createChartSpec("bar"));
  let second: Awaited<ReturnType<typeof mountChartEditor>> | undefined;
  try {
    second = await mountChartEditor(createChartSpec("line"));
    const name1 = first.container.querySelector('input[type="radio"]')?.getAttribute("name");
    const name2 = second.container.querySelector('input[type="radio"]')?.getAttribute("name");
    assert.ok(name1 && name2);
    assert.notEqual(name1, name2);
  } finally {
    if (second) {
      await second.unmount();
      second.restore();
    }
    await first.unmount();
    first.restore();
  }
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function chartSnapshot(id: string) {
  return {
    version: 1,
    input: { version: 1, src: "charts/x.chart.json" },
    chart: {
      version: 1,
      type: "bar",
      data: { categories: ["X"], series: [{ name: "s", values: [1] }] },
    },
    sources: [],
    id,
    createdAt: new Date(0).toISOString(),
    engine: { id: "echarts", version: "6.1.0" },
    converterVersion: 1,
  };
}

interface FetchCall { url: string; signal: AbortSignal; result: ReturnType<typeof deferred<Response>> }

async function mountResolvedView(props: {
  input: ChartInput;
  documentPath?: string;
  documentContent?: string;
  resolveDeadlineMs?: number;
  resolveDebounceMs?: number;
}) {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const restore = setupJsdomGlobals(window);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ResolvedChartView } = await import("@/components/charts/resolved-chart");
  const calls: FetchCall[] = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = ((url: unknown, init?: RequestInit) => {
    const result = deferred<Response>();
    calls.push({ url: String(url), signal: init!.signal!, result });
    return result.promise;
  }) as typeof fetch;
  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  const renderProps = {
    input: props.input,
    documentPath: props.documentPath ?? "report.mdx",
    documentContent: props.documentContent,
    resolveDeadlineMs: props.resolveDeadlineMs,
    resolveDebounceMs: props.resolveDebounceMs,
  };
  await React.act(async () => {
    root.render(React.createElement(ResolvedChartView, renderProps));
  });
  return {
    window,
    container,
    calls,
    React,
    root,
    ResolvedChartView,
    async rerender(next: Partial<typeof renderProps>) {
      await React.act(async () => {
        root.render(React.createElement(ResolvedChartView, { ...renderProps, ...next }));
      });
    },
    async wait(ms: number) {
      await React.act(async () => { await new Promise((r) => setTimeout(r, ms)); });
    },
    async unmount() {
      await React.act(async () => root.unmount());
    },
    restoreAll() {
      globalThis.fetch = savedFetch;
      restore();
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("resolved view: inline input never fetches", async () => {
  const m = await mountResolvedView({ input: createChartSpec("bar") });
  try {
    await m.wait(400);
    assert.equal(m.calls.length, 0);
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("resolved view: ref input posts to the resolve route after debounce", async () => {
  const m = await mountResolvedView({ input: { version: 1, src: "charts/x.chart.json" } });
  try {
    await m.wait(400);
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0]!.url, "/api/documents/charts/resolve");
    const snap = chartSnapshot("a".repeat(64));
    await m.React.act(async () => {
      m.calls[0]!.result.resolve(new Response(JSON.stringify(snap), { status: 200 }));
      await sleep(0);
    });
    assert.equal(
      m.container.querySelector("[data-chart-snapshot]")?.getAttribute("data-chart-snapshot"),
      snap.id,
    );
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("resolved view: stale responses never overwrite the newest resolution", async () => {
  const m = await mountResolvedView({
    input: { version: 1, src: "charts/x.chart.json" },
    documentContent: "v1",
  });
  try {
    await m.wait(400);
    assert.equal(m.calls.length, 1);
    assert.ok(m.calls[0]!.signal.aborted === false);
    await m.rerender({ documentContent: "v2" });
    await m.wait(400);
    assert.equal(m.calls.length, 2);
    assert.ok(m.calls[0]!.signal.aborted, "previous request aborted on input change");
    const idA = "a".repeat(64);
    const idB = "b".repeat(64);
    await m.React.act(async () => {
      m.calls[1]!.result.resolve(new Response(JSON.stringify(chartSnapshot(idB)), { status: 200 }));
      await sleep(0);
    });
    const marker = () =>
      m.container.querySelector("[data-chart-snapshot]")?.getAttribute("data-chart-snapshot");
    assert.equal(marker(), idB);
    await m.React.act(async () => {
      m.calls[0]!.result.resolve(new Response(JSON.stringify(chartSnapshot(idA)), { status: 200 }));
      await sleep(0);
    });
    assert.equal(marker(), idB, "late stale response must not win");
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("resolved view: same spec under a different documentPath refetches and hides the old result", async () => {
  const m = await mountResolvedView({
    input: { version: 1, src: "charts/x.chart.json" },
    documentPath: "a.mdx",
  });
  try {
    await m.wait(400);
    assert.equal(m.calls.length, 1);
    const idA = "a".repeat(64);
    const idB = "b".repeat(64);
    await m.React.act(async () => {
      m.calls[0]!.result.resolve(new Response(JSON.stringify(chartSnapshot(idA)), { status: 200 }));
      await sleep(0);
    });
    const marker = () =>
      m.container.querySelector("[data-chart-snapshot]")?.getAttribute("data-chart-snapshot");
    assert.equal(marker(), idA);
    await m.rerender({ documentPath: "b.mdx" });
    assert.equal(marker(), "", "previous result must be hidden while the new request is in flight");
    await m.wait(400);
    assert.equal(m.calls.length, 2);
    await m.React.act(async () => {
      m.calls[1]!.result.resolve(new Response(JSON.stringify(chartSnapshot(idB)), { status: 200 }));
      await sleep(0);
    });
    assert.equal(marker(), idB);
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("resolved view: ref to inline input renders locally and aborts the pending request", async () => {
  const m = await mountResolvedView({ input: { version: 1, src: "charts/x.chart.json" } });
  try {
    await m.wait(400);
    assert.equal(m.calls.length, 1);
    await m.rerender({ input: createChartSpec("bar") });
    assert.equal(m.container.querySelector("[data-chart-snapshot]"), null);
    assert.equal(m.calls.length, 1, "inline input must not fetch");
    assert.ok(m.calls[0]!.signal.aborted, "pending request aborted on input change");
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("resolved view: deadline publishes a timeout even when fetch ignores abort", async () => {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const restore = setupJsdomGlobals(window);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ResolvedChartView } = await import("@/components/charts/resolved-chart");
  const calls: { signal: AbortSignal }[] = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
    calls.push({ signal: init!.signal! });
    return new Promise<Response>(() => {});
  }) as typeof fetch;
  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await React.act(async () => {
      root.render(
        React.createElement(ResolvedChartView, {
          input: { version: 1, src: "charts/x.chart.json" },
          documentPath: "report.mdx",
          resolveDeadlineMs: 60,
          resolveDebounceMs: 10,
        }),
      );
    });
    await React.act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.signal.aborted);
    assert.ok(
      container.querySelector('[role="alert"]')?.textContent?.includes("timed out"),
      "timeout error must be published",
    );
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = savedFetch;
    restore();
  }
});

test("resolved view: error state + Refresh refetches; unmount aborts", async () => {
  const m = await mountResolvedView({ input: { version: 1, src: "charts/x.chart.json" } });
  try {
    await m.wait(400);
    await m.React.act(async () => {
      m.calls[0]!.result.resolve(
        new Response(JSON.stringify({ error: "Source not found: x.csv" }), { status: 404 }),
      );
      await sleep(0);
    });
    const alert = m.container.querySelector('[role="alert"]');
    assert.ok(alert?.textContent?.includes("Source not found"));
    const refresh = findButton(m.container, "Refresh");
    await m.React.act(async () => { clickEl(m.window, refresh); });
    await m.wait(400);
    assert.equal(m.calls.length, 2);
    await m.unmount();
    assert.ok(m.calls[1]!.signal.aborted, "in-flight request aborted on unmount");
  } finally {
    try { await m.unmount(); } catch { /* already unmounted */ }
    m.restoreAll();
  }
});

// ── reusable asset actions ──────────────────────────────────────────────

interface ApiCall {
  url: string;
  body: unknown;
  respond: (body: unknown, status?: number) => void;
}

async function mountEditorWithApi(
  value: ChartInput,
  opts: { documentPath?: string; assetActions?: boolean } = {},
) {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const restore = setupJsdomGlobals(window);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ChartEditor } = await import("@/components/charts/chart-editor");
  const calls: ApiCall[] = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = ((url: unknown, init?: RequestInit) => {
    let resolveFn!: (res: Response) => void;
    const promise = new Promise<Response>((res) => { resolveFn = res; });
    calls.push({
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      respond: (body, status = 200) =>
        resolveFn(new Response(JSON.stringify(body), { status })),
    });
    return promise;
  }) as typeof fetch;
  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  const applied: ChartInput[] = [];
  let cancelled = 0;
  await React.act(async () => {
    root.render(React.createElement(ChartEditor, {
      value,
      documentPath: opts.documentPath,
      assetActions: opts.assetActions,
      onApply: (v: ChartInput) => applied.push(v),
      onCancel: () => { cancelled += 1; },
    }));
  });
  const settle = async () => {
    await React.act(async () => { await sleep(0); });
    await React.act(async () => { await sleep(0); });
  };
  return {
    window,
    container,
    calls,
    applied,
    React,
    isCancelled: () => cancelled,
    settle,
    async unmount() {
      await React.act(async () => root.unmount());
    },
    restoreAll() {
      globalThis.fetch = savedFetch;
      restore();
    },
  };
}

const assetNameInput = (container: HTMLElement) => {
  const input = [...container.querySelectorAll("input")]
    .find((i) => i.getAttribute("placeholder") === "name.chart.json");
  assert.ok(input, "asset name input not found");
  return input as HTMLInputElement;
};

const firstButton = (container: HTMLElement, text: string): HTMLButtonElement => {
  const matches = [...container.querySelectorAll("button")].filter((b) => b.textContent === text);
  assert.ok(matches.length > 0, `button "${text}" not found`);
  return matches[0] as HTMLButtonElement;
};

test("asset save: invalid JSON draft and bad file name never reach the API", async () => {
  const m = await mountEditorWithApi(createChartSpec("bar"), { documentPath: "docs/dir/page.md" });
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "JSON")); });
    const jsonArea = m.container.querySelector("textarea")!;
    await m.React.act(async () => { setFieldValue(m.window, jsonArea, "{ not json"); });
    await m.React.act(async () => {
      setFieldValue(m.window, assetNameInput(m.container), "rev.chart.json");
    });
    await m.React.act(async () => {
      clickEl(m.window, findButton(m.container, "Save as reusable asset"));
    });
    assert.equal(m.calls.length, 0, "invalid draft must not call the API");
    assert.ok(m.container.querySelector('[role="alert"]'), "validation errors surface");

    await m.React.act(async () => {
      setFieldValue(m.window, assetNameInput(m.container), "../escape.chart.json");
    });
    await m.React.act(async () => {
      clickEl(m.window, findButton(m.container, "Save as reusable asset"));
    });
    assert.equal(m.calls.length, 0, "invalid asset name must not call the API");
    assert.ok(m.container.textContent?.includes(".chart.json"), "name hint shown");
    assert.equal(m.applied.length, 0);
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("asset save: creates a sibling asset under the canonical document path and applies ./name", async () => {
  const m = await mountEditorWithApi(createChartSpec("bar"), { documentPath: "docs/alias" });
  try {
    await m.React.act(async () => {
      setFieldValue(m.window, assetNameInput(m.container), "rev.chart.json");
    });
    await m.React.act(async () => {
      clickEl(m.window, findButton(m.container, "Save as reusable asset"));
    });
    await m.settle();
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0]!.url, "/api/documents/charts/inspect");
    assert.equal((m.calls[0]!.body as { virtualPath: string }).virtualPath, "docs/alias");
    m.calls[0]!.respond({ virtualPath: "docs/dir/page.md", revision: "sha256:a", format: "md" });
    await m.settle();
    assert.equal(m.calls.length, 2);
    assert.equal(m.calls[1]!.url, "/api/documents/charts/create");
    assert.equal(
      (m.calls[1]!.body as { virtualPath: string }).virtualPath,
      "docs/dir/rev.chart.json",
      "asset path must derive from the inspected canonical path, not the alias",
    );
    m.calls[1]!.respond({ virtualPath: "docs/dir/rev.chart.json", revision: "sha256:b", size: 10 });
    await m.settle();
    assert.equal(m.applied.length, 1);
    assert.deepEqual(m.applied[0], { version: 1, src: "./rev.chart.json" });
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("asset save: create conflict surfaces an error and preserves the draft", async () => {
  const m = await mountEditorWithApi(createChartSpec("bar"), { documentPath: "docs/dir/page.md" });
  try {
    await m.React.act(async () => {
      setFieldValue(m.window, assetNameInput(m.container), "rev.chart.json");
    });
    await m.React.act(async () => {
      clickEl(m.window, findButton(m.container, "Save as reusable asset"));
    });
    await m.settle();
    m.calls[0]!.respond({ virtualPath: "docs/dir/page.md", revision: "sha256:a", format: "md" });
    await m.settle();
    m.calls[1]!.respond({ error: "Chart file already exists", code: "conflict" }, 409);
    await m.settle();
    assert.ok(m.container.textContent?.includes("Chart file already exists"));
    assert.equal(m.applied.length, 0, "a failed save must not apply a reference");
    assert.equal(assetNameInput(m.container).value, "rev.chart.json", "draft name preserved");
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("edit referenced asset: nested editor, conflict keeps draft, reload, cancel makes no change", async () => {
  const assetSpec = { ...createChartSpec("line"), title: "Asset title" };
  const m = await mountEditorWithApi(
    { version: 1, src: "rev.chart.json" },
    { documentPath: "docs/dir/page.md" },
  );
  try {
    await m.React.act(async () => {
      clickEl(m.window, findButton(m.container, "Edit referenced asset"));
    });
    await m.settle();
    assert.equal(m.calls.length, 1);
    m.calls[0]!.respond({ virtualPath: "docs/dir/page.md", revision: "sha256:a", format: "md" });
    await m.settle();
    assert.equal(m.calls.length, 2);
    const assetInspect = m.calls[1]!.body as { virtualPath: string; documentPath?: string };
    assert.equal(assetInspect.virtualPath, "docs/dir/rev.chart.json");
    assert.equal(assetInspect.documentPath, "docs/dir/page.md");
    m.calls[1]!.respond({
      virtualPath: "docs/dir/rev.chart.json",
      revision: "rev-1",
      format: "chart",
      spec: assetSpec,
    });
    await m.settle();

    const titleInput = findLabeledField(m.container, "Title") as HTMLInputElement;
    assert.equal(titleInput.value, "Asset title");
    await m.React.act(async () => { setFieldValue(m.window, titleInput, "Drafted edit"); });
    await m.React.act(async () => { clickEl(m.window, firstButton(m.container, "Apply")); });
    await m.settle();
    assert.equal(m.calls.length, 3);
    assert.equal(m.calls[2]!.url, "/api/documents/charts/update");
    const updateBody = m.calls[2]!.body as { virtualPath: string; baseRevision: string; spec: { title?: string } };
    assert.equal(updateBody.virtualPath, "docs/dir/rev.chart.json");
    assert.equal(updateBody.baseRevision, "rev-1");
    assert.equal(updateBody.spec.title, "Drafted edit");

    m.calls[2]!.respond({ error: "Document changed since the supplied revision", code: "conflict" }, 409);
    await m.settle();
    assert.ok(m.container.textContent?.includes("The asset changed since it was opened"));
    assert.ok(findButton(m.container, "Reload asset"));
    const titleAfterConflict = findLabeledField(m.container, "Title") as HTMLInputElement;
    assert.equal(titleAfterConflict.value, "Drafted edit", "conflict must keep the nested draft intact");
    assert.equal(m.applied.length, 0);

    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Reload asset")); });
    await m.settle();
    assert.equal(m.calls.length, 4);
    const reloaded = { ...assetSpec, title: "Upstream title" };
    m.calls[3]!.respond({
      virtualPath: "docs/dir/rev.chart.json",
      revision: "rev-2",
      format: "chart",
      spec: reloaded,
    });
    await m.settle();
    const titleAfterReload = findLabeledField(m.container, "Title") as HTMLInputElement;
    assert.equal(titleAfterReload.value, "Upstream title", "reload replaces the stale draft");

    await m.React.act(async () => { clickEl(m.window, firstButton(m.container, "Cancel")); });
    await m.settle();
    assert.equal(m.calls.length, 4, "cancel must not call the API");
    assert.equal(m.applied.length, 0);
    assert.throws(() => findLabeledField(m.container, "Title"), /label "Title" not found/);
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("edit referenced asset: saving refreshes the reference preview without rewriting the parent", async () => {
  const assetSpec = { ...createChartSpec("line"), title: "Asset title" };
  const m = await mountEditorWithApi(
    { version: 1, src: "rev.chart.json" },
    { documentPath: "docs/dir/page.md" },
  );
  try {
    await m.React.act(async () => {
      clickEl(m.window, findButton(m.container, "Preview source"));
    });
    await m.React.act(async () => { await sleep(500); });
    const resolveCalls = () => m.calls.filter((c) => c.url === "/api/documents/charts/resolve");
    assert.equal(resolveCalls().length, 1);
    resolveCalls()[0]!.respond(chartSnapshot("a".repeat(64)));
    await m.settle();

    await m.React.act(async () => {
      clickEl(m.window, findButton(m.container, "Edit referenced asset"));
    });
    await m.settle();
    m.calls[1]!.respond({ virtualPath: "docs/dir/page.md", revision: "sha256:a", format: "md" });
    await m.settle();
    m.calls[2]!.respond({
      virtualPath: "docs/dir/rev.chart.json",
      revision: "rev-1",
      format: "chart",
      spec: assetSpec,
    });
    await m.settle();

    await m.React.act(async () => { clickEl(m.window, firstButton(m.container, "Apply")); });
    await m.settle();
    const updateCall = m.calls[m.calls.length - 1]!;
    assert.equal(updateCall.url, "/api/documents/charts/update");
    updateCall.respond({ virtualPath: "docs/dir/rev.chart.json", revision: "rev-2", size: 10 });
    await m.React.act(async () => { await sleep(500); });
    assert.equal(resolveCalls().length, 2, "reference preview must refresh after the save");
    assert.equal(m.applied.length, 0, "editing an asset must not apply changes to the parent document");
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});

test("assetActions=false hides the reusable asset section", async () => {
  const m = await mountEditorWithApi(createChartSpec("bar"), {
    documentPath: "docs/dir/page.md",
    assetActions: false,
  });
  try {
    assert.throws(() => assetNameInput(m.container), /asset name input not found/);
    assert.ok(!m.container.textContent?.includes("Save as reusable asset"));
  } finally {
    await m.unmount();
    m.restoreAll();
  }
});
