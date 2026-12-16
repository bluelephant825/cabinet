import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { useAppStore } from "../src/stores/app-store";

function parseFile(name: string) {
  const text = fs.readFileSync(new URL(`../src/components/sidebar/${name}.tsx`, import.meta.url), "utf8");
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function findNode(source: ts.SourceFile, predicate: (node: ts.Node) => boolean) {
  let result: ts.Node | undefined;
  const visit = (node: ts.Node) => {
    if (predicate(node)) result = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(result, "the requested sidebar handler must exist");
  return result.getText(source);
}

function evaluate(source: string, globals: Record<string, unknown>) {
  const script = ts.transpileModule(`(${source})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return vm.runInNewContext(script, globals);
}

for (const component of ["tree-node", "tree-view", "new-item-menu"]) {
  test(`${component}: New File switches to Cabinet mode before opening the dialog`, () => {
    const source = parseFile(component);
    const handler = findNode(source, (node) =>
      ts.isJsxAttribute(node) &&
      node.name.getText(source) === "onClick" &&
      !!node.initializer?.getText(source).includes("setNewFileOpen(true)"),
    );
    // Extract the JSX attribute's callback, not its surrounding braces.
    const callback = handler.slice(handler.indexOf("{") + 1, -1);
    const previous = useAppStore.getState();
    try {
      for (const mode of ["browse", "canvas", "edit"] as const) {
        for (const taskPanelOpen of [false, true]) {
          useAppStore.getState().setAppMode("browse", "https://example.com");
          useAppStore.setState({ appMode: mode, taskPanelOpen });
          let opened = false;
          evaluate(callback, {
            setAppMode: useAppStore.getState().setAppMode,
            setNewFileOpen: (open: boolean) => {
              assert.equal(useAppStore.getState().appMode, "edit");
              assert.equal(useAppStore.getState().browseNavigationRequest, null);
              opened = open;
            },
          })();
          assert.equal(opened, true);
          assert.equal(useAppStore.getState().taskPanelOpen, taskPanelOpen);
          assert.equal(useAppStore.getState().browseUrl, "https://example.com");
        }
      }
    } finally {
      useAppStore.setState(previous);
    }
  });
}

const dialogSource = parseFile("new-file-dialog");
const createHandler = findNode(dialogSource, (node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === "handleCreate",
);

function createHarness(type: string, isPage: boolean, succeeds = true) {
  const events: string[] = [];
  const loaded: string[] = [];
  const selected: string[] = [];
  const errors: string[] = [];
  const creating: boolean[] = [];
  const sections: unknown[] = [];
  const expanded: string[] = [];
  let closed = false;
  const extByType: Record<string, string> = {
    markdown: "md",
    mdx: "mdx",
    latex: "tex",
    typst: "typ",
    chart: "chart.json",
  };
  const path = isPage
    ? "My Study/Notes/new"
    : `My Study/Notes/new.${extByType[type] ?? type}`;
  const requests: Array<Record<string, unknown>> = [];
  const run = evaluate(createHandler, {
    name: "new",
    selected: type,
    selectedDef: { google: type === "gdoc" },
    ext: ".ts",
    googleUrl: "",
    pdfTemplate: "blank",
    chartType: "surface",
    parentPath: "My Study/Notes",
    contextCabinetPath: "My Study",
    setCreating: (value: boolean) => creating.push(value),
    setError: (value: string) => errors.push(value),
    fetch: async (url: string, init: { body: string }) => {
      assert.equal(url, "/api/system/create-file");
      requests.push(JSON.parse(init.body));
      return {
        ok: succeeds,
        json: async () => succeeds ? { path, isPage } : { error: "Creation failed" },
      };
    },
    expandPath: (value: string) => expanded.push(value),
    loadTree: async () => {
      // Simulate switching back to Browse while the tree refresh is in flight.
      useAppStore.getState().setAppMode("browse", "https://example.com");
    },
    setAppMode: useAppStore.getState().setAppMode,
    selectPage: (value: string) => {
      assert.equal(useAppStore.getState().appMode, "edit");
      assert.equal(useAppStore.getState().browseNavigationRequest, null);
      selected.push(value);
    },
    loadPage: (value: string) => loaded.push(value),
    setSection: (section: unknown) => sections.push(JSON.parse(JSON.stringify(section))),
    onOpenChange: (open: boolean) => { closed = !open; },
    window: { dispatchEvent: (event: { type: string }) => events.push(event.type) },
    CustomEvent: class { constructor(public type: string) {} },
    t: (key: string) => key,
  }) as () => Promise<void>;
  return { run, path, requests, events, loaded, selected, errors, creating, sections, expanded, closed: () => closed };
}

for (const [type, isPage] of [
  ["mermaid", false],
  ["markdown", true],
  ["mdx", true],
  ["latex", false],
  ["typst", false],
  ["code", false],
  ["docx", false],
  ["gdoc", true],
  ["chart", false],
] as const) {
  test(`creating ${type} opens the file in Cabinet mode without forcing AI chat`, async () => {
    const previous = useAppStore.getState();
    try {
      useAppStore.getState().setAppMode("browse", "https://example.com");
      useAppStore.setState({ taskPanelOpen: false });
      const harness = createHarness(type, isPage);
      await harness.run();
      assert.equal(useAppStore.getState().appMode, "edit");
      assert.equal(useAppStore.getState().taskPanelOpen, false);
      assert.deepEqual(harness.events, []);
      assert.deepEqual(harness.selected, [harness.path]);
      assert.deepEqual(harness.loaded, isPage ? [harness.path] : []);
      assert.deepEqual(harness.sections, [{ type: "page", cabinetPath: "My Study" }]);
      assert.deepEqual(harness.expanded, ["My Study/Notes"]);
      assert.deepEqual(harness.creating, [true, false]);
      assert.equal(harness.closed(), true);
      if (type === "chart") {
        assert.equal(harness.requests[0].type, "chart");
        assert.equal(harness.requests[0].chartType, "surface");
        assert.equal(harness.requests[0].parentPath, "My Study/Notes");
      }
    } finally {
      useAppStore.setState(previous);
    }
  });
}

test("failed creation keeps the dialog open without navigating or opening chat", async () => {
  const previous = useAppStore.getState();
  try {
    const harness = createHarness("mermaid", false, false);
    await harness.run();
    assert.deepEqual(harness.errors, ["", "Creation failed"]);
    assert.deepEqual(harness.creating, [true, false]);
    assert.deepEqual(harness.selected, []);
    assert.deepEqual(harness.sections, []);
    assert.deepEqual(harness.events, []);
    assert.equal(harness.closed(), false);
  } finally {
    useAppStore.setState(previous);
  }
});

test("New File offers a native chart asset with the compound .chart.json suffix", () => {
  const definition = findNode(dialogSource, (node) =>
    ts.isObjectLiteralExpression(node) &&
    node.properties.some((property) =>
      ts.isPropertyAssignment(property) &&
      property.name.getText(dialogSource) === "id" &&
      property.initializer.getText(dialogSource) === '"chart"',
    ),
  );
  const chart = evaluate(definition, { BarChart3: "chart-icon" });
  assert.equal(chart.group, "native");
  assert.equal(chart.ext, ".chart.json");
  assert.equal(chart.icon, "chart-icon");
});

test("New File offers native MDX, LaTeX, and Typst document types", () => {
  const expected = [
    { id: "mdx", ext: ".mdx", iconGlobal: "FileCode" },
    { id: "latex", ext: ".tex", iconGlobal: "Sigma" },
    { id: "typst", ext: ".typ", iconGlobal: "FileType" },
  ] as const;

  for (const item of expected) {
    const definition = findNode(dialogSource, (node) =>
      ts.isObjectLiteralExpression(node) &&
      node.properties.some((property) =>
        ts.isPropertyAssignment(property) &&
        property.name.getText(dialogSource) === "id" &&
        property.initializer.getText(dialogSource) === `"${item.id}"`,
      ),
    );
    const evaluated = evaluate(definition, { [item.iconGlobal]: `${item.id}-icon` });
    assert.equal(evaluated.group, "native");
    assert.equal(evaluated.ext, item.ext);
    assert.equal(evaluated.icon, `${item.id}-icon`);
  }
});

test("Sidebar bottom-left plus menu shows New File and renders NewFileDialog", () => {
  const menuSource = parseFile("new-item-menu");
  const text = menuSource.getFullText();
  assert.ok(text.includes('t("dialogs:newFile.trigger")'), "NewItemMenu should render New File label");
  assert.ok(text.includes("<NewFileDialog"), "NewItemMenu should mount NewFileDialog");
  assert.ok(!text.includes("<NewPageDialog"), "NewItemMenu should no longer mount NewPageDialog");
});
