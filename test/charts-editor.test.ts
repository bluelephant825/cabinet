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
import { CHART_CATALOG, CHART_GROUPS, CHART_TYPES } from "@/lib/charts/catalog";
import { applyChartPreset, changeChartType, CHART_PRESETS, filterChartTypes } from "@/lib/charts/editor-model";
import type { ChartRenderContext } from "@/lib/charts/types";
import type { Editor } from "@tiptap/core";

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

test("createChartSpec produces a valid spec for every catalog type", () => {
  for (const type of CHART_TYPES) {
    const spec = createChartSpec(type);
    const result = validateChart(spec);
    assert.ok(result.ok, `template for ${type} must validate: ${JSON.stringify(!result.ok && result.errors)}`);
    assert.equal(spec.type, type);
    assert.equal(spec.version, 1);
  }
});

test("grouped chart search covers the catalog once and matches labels and data shapes", () => {
  const grouped = CHART_GROUPS.flatMap((group) => group.types);
  assert.deepEqual([...grouped].sort(), [...CHART_TYPES].sort());
  assert.equal(new Set(grouped).size, grouped.length);
  assert.deepEqual(filterChartTypes("  CANDLE "), ["candlestick"]);
  assert.ok(filterChartTypes("graph").includes("sankey"));
  assert.deepEqual(filterChartTypes("does-not-exist"), []);
  assert.deepEqual(filterChartTypes(""), CHART_TYPES);
});

test("type switches preserve compatible data and require replacement for incompatible graph semantics", () => {
  const pie = createChartSpec("pie");
  pie.options = { rose: "radius", palette: ["#123456"] };
  pie.caption = "Keep this caption";
  const donut = changeChartType(pie, "donut");
  assert.equal(donut.replacesData, false);
  assert.deepEqual(donut.value.data, pie.data);
  assert.equal(donut.value.caption, pie.caption);
  const bar = changeChartType(pie, "bar");
  assert.equal(bar.replacesData, false);
  assert.equal(bar.value.options?.rose, undefined);
  assert.deepEqual(bar.value.options?.palette, ["#123456"]);

  const graph = createChartSpec("graph");
  graph.title = "My graph";
  graph.options = { layout: "circular" };
  const sankey = changeChartType(graph, "sankey");
  assert.equal(sankey.replacesData, true, "cyclic graph must not be silently adopted as a Sankey DAG");
  assert.equal(sankey.value.title, graph.title);
  assert.equal(sankey.value.options?.layout, undefined);
  assert.ok(validateChart(sankey.value).ok);
  assert.equal(graph.type, "graph");
  assert.equal(graph.options.layout, "circular");
});

test("catalog presets preserve data, metadata and unrelated options without incompatible line settings", () => {
  for (const preset of CHART_PRESETS) {
    const chart = createChartSpec(preset.type);
    chart.caption = "Preserve me";
    chart.options = { ...chart.options, currency: "CHF" };
    const before = JSON.stringify(chart);
    const changed = applyChartPreset(chart, preset.id);
    assert.ok(validateChart(changed).ok, preset.id);
    assert.deepEqual(changed.data, chart.data);
    assert.equal(changed.caption, "Preserve me");
    assert.equal(changed.options?.currency, "CHF");
    assert.equal(JSON.stringify(chart), before);
  }
  const line = createChartSpec("line");
  line.options = { smooth: true };
  const stepped = applyChartPreset(line, "stepLine");
  assert.equal(stepped.options?.smooth, undefined);
  assert.equal(stepped.options?.step, "end");
  assert.equal(applyChartPreset(stepped, "smoothLine").options?.step, undefined);
  assert.throws(() => applyChartPreset(line, "rosePie"), /does not match/);
  assert.throws(() => applyChartPreset(line, "not-a-preset"), /does not match/);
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

async function mountChartNode(format: "fence" | "mdx") {
  const { window } = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const restore = setupJsdomGlobals(window);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { Editor } = await import("@tiptap/core");
  const { EditorContent, ReactNodeViewRenderer } = await import("@tiptap/react");
  const StarterKit = (await import("@tiptap/starter-kit")).default;
  const CodeBlock = (await import("@tiptap/extension-code-block")).default;
  const { ChartCodeBlockView } = await import("@/components/editor/extensions/chart-codeblock");
  const { ChartMdx } = await import("@/components/editor/extensions/chart-mdx");
  const source = format === "fence"
    ? JSON.stringify({ version: 1, src: "charts/revenue.chart.json" })
    : serializeChartMdx({ version: 1, src: "charts/revenue.chart.json" });
  const editor = new Editor({
    editorProps: { handleScrollToSelection: () => true },
    extensions: [
      StarterKit.configure({ codeBlock: false }),
      CodeBlock.extend({
        addNodeView() { return ReactNodeViewRenderer(ChartCodeBlockView); },
      }),
      ChartMdx,
    ],
    content: {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "before" }] },
        format === "fence"
          ? { type: "codeBlock", attrs: { language: "echarts" }, content: [{ type: "text", text: source }] }
          : { type: "chartMdx", attrs: { source } },
        { type: "paragraph", content: [{ type: "text", text: "after" }] },
      ],
    },
  });
  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(EditorContent, { editor }));
  });
  return {
    window, React, container, editor,
    async cleanup() {
      await React.act(async () => { root.unmount(); editor.destroy(); });
      window.close();
      restore();
    },
  };
}

for (const format of ["fence", "mdx"] as const) {
  for (const key of ["Backspace", "Delete"]) {
    test(`chart ${format}: preview selection supports ${key} and undo`, async () => {
      const m = await mountChartNode(format);
      try {
        const original = m.editor.getJSON();
        const preview = m.container.querySelector(`[data-cabinet-chart-format="${format}"] .p-4`)!;
        assert.ok(preview, "preview rendered");
        await m.React.act(async () => {
          preview.dispatchEvent(new m.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        });
        const { NodeSelection } = await import("@tiptap/pm/state");
        assert.ok(m.editor.state.selection instanceof NodeSelection, "preview click selects the chart block");
        assert.equal(m.editor.isFocused, true);
        await m.React.act(async () => {
          m.editor.view.dom.dispatchEvent(new m.window.KeyboardEvent("keydown", {
            key, keyCode: key === "Backspace" ? 8 : 46, bubbles: true, cancelable: true,
          }));
        });
        const remaining: string[] = [];
        m.editor.state.doc.forEach((node) => remaining.push(node.textContent));
        assert.deepEqual(remaining, ["before", "after"]);
        await m.React.act(async () => { m.editor.commands.undo(); });
        assert.deepEqual(m.editor.getJSON(), original, "undo restores the chart source and surrounding text");
      } finally {
        await m.cleanup();
      }
    });
  }

  test(`chart ${format}: explicit selector works and read-only preview does not select`, async () => {
    const m = await mountChartNode(format);
    try {
      const selector = m.container.querySelector('button[aria-label="Select chart"]')!;
      assert.ok(selector);
      await m.React.act(async () => { clickEl(m.window, selector); });
      const { NodeSelection } = await import("@tiptap/pm/state");
      assert.ok(m.editor.state.selection instanceof NodeSelection);
      await m.React.act(async () => { m.editor.commands.setTextSelection(1); });
      const preview = m.container.querySelector(`[data-cabinet-chart-format="${format}"] .p-4`)!;
      await m.React.act(async () => {
        preview.dispatchEvent(new m.window.MouseEvent("mousedown", { button: 2, bubbles: true, cancelable: true }));
      });
      assert.equal(m.editor.state.selection.from, 1, "right click does not move selection");
      await m.React.act(async () => {
        m.editor.setEditable(false);
      });
      await m.React.act(async () => {
        preview.dispatchEvent(new m.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      });
      assert.equal(m.editor.state.selection.from, 1);
    } finally {
      await m.cleanup();
    }
  });
}

test("chart fence: source mode remains text-editable rather than selecting the chart", async () => {
  const m = await mountChartNode("fence");
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Source")); });
    const source = m.container.querySelector("pre")!;
    assert.ok(!source.classList.contains("hidden"));
    await m.React.act(async () => {
      m.editor.commands.setTextSelection(m.editor.state.doc.firstChild!.nodeSize + 1);
      m.editor.commands.insertContent(" ");
    });
    const { TextSelection } = await import("@tiptap/pm/state");
    assert.ok(m.editor.state.selection instanceof TextSelection);
    assert.equal(m.editor.state.doc.child(1).textContent[0], " ");
  } finally {
    await m.cleanup();
  }
});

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
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Use template data")); });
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

test("mounted: every chart type is reachable from the default bar without native confirmation", async () => {
  for (const type of CHART_TYPES) {
    const m = await mountChartEditor(createChartSpec("bar"));
    m.window.confirm = () => { throw new Error("native confirmations are unavailable in the host shell"); };
    try {
      const picker = findLabeledField(m.container, "Chart type") as HTMLSelectElement;
      assert.ok([...picker.options].some((option) => option.value === type), `${type} is listed`);
      await m.React.act(async () => { setFieldValue(m.window, picker, type); });
      const replacesData = changeChartType(createChartSpec("bar"), type).replacesData;
      if (replacesData) {
        assert.equal(picker.value, "bar", "old chart stays intact until confirmation");
        assert.ok(m.container.querySelector('[role="alert"]')?.textContent?.includes(CHART_CATALOG[type].label));
        assert.ok(findButton(m.container, "Apply").disabled);
        await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Use template data")); });
      } else {
        assert.equal(m.container.querySelector('[role="alert"]'), null, "compatible switches need no confirmation");
      }
      assert.equal(picker.value, type);
      await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
      assert.equal(m.applied.length, 1, `${type} can apply`);
      assert.ok("type" in m.applied[0] && m.applied[0].type === type);
      assert.ok(validateChart(m.applied[0]).ok, `${type} applies a valid chart`);
    } finally {
      await m.unmount();
      m.restore();
    }
  }
});

test("mounted: cancelling cross-family replacement preserves edited chart data and metadata", async () => {
  const spec = createChartSpec("bar");
  const m = await mountChartEditor(spec);
  try {
    await m.React.act(async () => {
      setFieldValue(m.window, findLabeledField(m.container, "Title"), "My edited chart");
      setFieldValue(m.window, findLabeledField(m.container, "Chart type"), "scatter");
    });
    const prompt = m.container.querySelector('[role="alert"]')!.parentElement!;
    await m.React.act(async () => { clickEl(m.window, findButton(prompt, "Cancel")); });
    assert.equal(m.isCancelled(), 0, "only cancels the type switch, not the editor");
    assert.equal((findLabeledField(m.container, "Chart type") as HTMLSelectElement).value, "bar");
    assert.equal(m.container.querySelector('[role="alert"]'), null);
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    const applied = m.applied[0];
    assert.ok("type" in applied && applied.type === "bar");
    assert.deepEqual("data" in applied && applied.data, spec.data);
    assert.equal("title" in applied && applied.title, "My edited chart");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: leaving Design dismisses pending type replacement without changing the chart", async () => {
  const m = await mountChartEditor(createChartSpec("bar"));
  try {
    await m.React.act(async () => {
      setFieldValue(m.window, findLabeledField(m.container, "Chart type"), "surface");
    });
    assert.ok(findButton(m.container, "Apply").disabled);
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "JSON")); });
    assert.equal(findButton(m.container, "Apply").disabled, false);
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Design")); });
    assert.equal(m.container.querySelector('[role="alert"]'), null);
    assert.equal((findLabeledField(m.container, "Chart type") as HTMLSelectElement).value, "bar");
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

test("mounted: invalid family data stays editable across attempted tab, mode and type switches", async () => {
  const spec = createChartSpec("graph");
  const m = await mountChartEditor(spec);
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Edit JSON data")); });
    const area = m.container.querySelector("textarea[aria-label]")!;
    assert.ok(area);
    await m.React.act(async () => { setFieldValue(m.window, area, "{ bad data"); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "JSON")); });
    assert.equal(m.container.querySelector("textarea"), area);
    const refRadio = findLabeledField(m.container, "Chart file");
    await m.React.act(async () => { clickEl(m.window, refRadio); });
    assert.equal(m.container.querySelector("textarea"), area);
    await m.React.act(async () => { setFieldValue(m.window, findLabeledField(m.container, "Chart type"), "bar"); });
    assert.equal((area as HTMLTextAreaElement).value, "{ bad data");
    assert.equal((findLabeledField(m.container, "Chart type") as HTMLSelectElement).value, "graph");
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 0);
    await m.React.act(async () => { setFieldValue(m.window, area, JSON.stringify(spec.data)); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1, "correcting the draft releases the guard");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: line family controls and presets never emit smooth plus step", async () => {
  const m = await mountChartEditor(createChartSpec("line"));
  try {
    await m.React.act(async () => { setFieldValue(m.window, findLabeledField(m.container, "Step position"), "middle"); });
    await m.React.act(async () => { clickEl(m.window, findLabeledField(m.container, "Smooth line")); });
    assert.equal((findLabeledField(m.container, "Step position") as HTMLSelectElement).value, "");
    await m.React.act(async () => { setFieldValue(m.window, findLabeledField(m.container, "Preset"), "stepLine"); });
    assert.equal((findLabeledField(m.container, "Smooth line") as HTMLInputElement).checked, false);
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    assert.ok(validateChart(m.applied[0]).ok);
    assert.equal((m.applied[0] as { options: { step: string } }).options.step, "end");
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: searching types retains the selected type and filters grouped alternatives", async () => {
  const m = await mountChartEditor(createChartSpec("bar"));
  try {
    await m.React.act(async () => { setFieldValue(m.window, findLabeledField(m.container, "Search chart types"), "candle"); });
    const picker = findLabeledField(m.container, "Chart type") as HTMLSelectElement;
    assert.deepEqual([...picker.options].map((option) => option.value), ["bar", "candlestick"]);
    await m.React.act(async () => { setFieldValue(m.window, picker, "candlestick"); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Use template data")); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    assert.ok("type" in m.applied[0] && m.applied[0].type === "candlestick");
    assert.ok(validateChart(m.applied[0]).ok);
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: financial table never turns a cleared required number into zero", async () => {
  const spec = createChartSpec("candlestick");
  const m = await mountChartEditor(spec);
  try {
    const open = m.container.querySelector('[aria-label="series.0.values.0.open"]')!;
    assert.ok(open);
    await m.React.act(async () => { setFieldValue(m.window, open, ""); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "JSON")); });
    assert.equal(m.container.querySelector('[aria-label="series.0.values.0.open"]'), open);
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 0);
    assert.ok(m.container.querySelector('[role="alert"]'));
    await m.React.act(async () => { setFieldValue(m.window, open, "25"); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    assert.equal(m.applied.length, 1);
    const result = m.applied[0];
    assert.ok("type" in result && result.type === "candlestick" && result.data);
    assert.equal(result.data.series[0].values[0].open, 25);
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: removing a financial category reindexes outliers without losing their values", async () => {
  const m = await mountChartEditor(createChartSpec("boxplot"));
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Remove row")); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    const result = m.applied[0];
    assert.ok(result && "type" in result && result.type === "boxplot" && result.data);
    assert.deepEqual(result.data.categories, ["West"]);
    assert.deepEqual(result.data.series[0].outliers, [[0, 95]]);
    assert.ok(validateChart(result).ok);
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: adding a financial row extends all series in lockstep", async () => {
  const spec = createChartSpec("candlestick");
  assert.ok(spec.type === "candlestick");
  spec.data.series.push({ name: "Other", values: structuredClone(spec.data.series[0].values) });
  const m = await mountChartEditor(spec);
  try {
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Add row")); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    const result = m.applied[0];
    assert.ok(result && "type" in result && result.type === "candlestick" && result.data);
    assert.equal(result.data.categories.length, 4);
    for (const series of result.data.series) {
      assert.equal(series.values.length, 4);
      assert.deepEqual(series.values[3], { open: 0, close: 0, low: 0, high: 0 });
    }
    assert.ok(validateChart(result).ok);
  } finally {
    await m.unmount();
    m.restore();
  }
});

test("mounted: gauge and river record tables update values without changing their contracts", async () => {
  for (const type of ["gauge", "themeRiver"] as const) {
    const m = await mountChartEditor(createChartSpec(type));
    try {
      const field = m.container.querySelector('[aria-label="values.0.value"]')!;
      assert.ok(field, type);
      await m.React.act(async () => { setFieldValue(m.window, field, "5"); });
      await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
      assert.equal(m.applied.length, 1);
      assert.ok(validateChart(m.applied[0]).ok);
      const result = m.applied[0];
      assert.ok("type" in result && (result.type === "gauge" || result.type === "themeRiver") && result.data);
      assert.equal(result.data.values[0].value, 5);
    } finally {
      await m.unmount();
      m.restore();
    }
  }
});

test("mounted: record pagination bounds the visible inputs and preserves off-page edits", async () => {
  const spec = createChartSpec("themeRiver");
  assert.ok(spec.type === "themeRiver");
  spec.data.values = Array.from({ length: 26 }, (_, index) => ({
    date: `2026-01-${String(index + 1).padStart(2, "0")}`, name: "News", value: index,
  }));
  const m = await mountChartEditor(spec);
  try {
    assert.equal(m.container.querySelectorAll('input[aria-label^="values."]').length, 75);
    assert.equal(m.container.querySelector('[aria-label="values.25.value"]'), null);
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Next")); });
    assert.equal(m.container.querySelectorAll('input[aria-label^="values."]').length, 3);
    const lastValue = m.container.querySelector('[aria-label="values.25.value"]')!;
    await m.React.act(async () => { setFieldValue(m.window, lastValue, "99"); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Previous")); });
    await m.React.act(async () => { clickEl(m.window, findButton(m.container, "Apply")); });
    const result = m.applied[0];
    assert.ok(result && "type" in result && result.type === "themeRiver" && result.data);
    assert.equal(result.data.values.length, 26);
    assert.equal(result.data.values[25].value, 99);
    assert.ok(validateChart(result).ok);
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
