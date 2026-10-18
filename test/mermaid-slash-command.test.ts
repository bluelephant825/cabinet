import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

function parseSource(path: string) {
  const source = fs.readFileSync(new URL(path, import.meta.url), "utf8");
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function evaluate(source: string, globals: Record<string, unknown>) {
  const script = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
  return vm.runInNewContext(script, globals);
}

test("/mermaid offers a focused, empty Mermaid code block", () => {
  const source = parseSource("../src/components/editor/slash-commands.tsx");
  const declaration = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((node) => node.name.getText(source) === "commands");
  assert.ok(declaration?.initializer && ts.isArrayLiteralExpression(declaration.initializer));
  const item = declaration.initializer.elements.find((node) =>
    ts.isObjectLiteralExpression(node) && node.properties.some((property) =>
      ts.isPropertyAssignment(property) &&
      property.name.getText(source) === "label" &&
      /mermaid/i.test(property.initializer.getText(source)),
    ),
  );
  assert.ok(item, "the slash menu must contain a Mermaid diagram command");
  const command = evaluate(`(${item.getText(source)})`, { Workflow: () => null });
  assert.match(command.label, /mermaid/i);
  assert.equal(command.action.type, "direct");
  const calls: string[] = [];
  const chain = {
    focus() { calls.push("focus"); return this; },
    setCodeBlock(attrs: { language: string }) {
      calls.push(`codeBlock:${attrs.language}`);
      return this;
    },
    run() { calls.push("run"); return true; },
  };
  command.action.run({ chain: () => chain });
  assert.deepEqual(calls, ["focus", "codeBlock:mermaid", "run"]);
});

function createMermaidView() {
  const source = parseSource("../src/components/editor/extensions/mermaid-codeblock.tsx");
  const declaration = source.statements.find((node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === "MermaidCodeBlockView",
  );
  assert.ok(declaration);
  const states: unknown[] = [];
  let cursor = 0;
  const view = evaluate(`${declaration.getText(source)}\nMermaidCodeBlockView`, {
    React,
    PRE_CLASS: "rounded-md bg-muted p-4 font-mono text-sm",
    useState: (initial: unknown) => {
      const index = cursor++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], (next: unknown) => { states[index] = next; }];
    },
    useRef: (current: unknown) => ({ current }),
    useId: () => "diagram-test",
    useCallback: (callback: unknown) => callback,
    useEffect: () => {},
    NodeViewWrapper: ({ as: tag = "div", ...props }: { as?: string }) => React.createElement(tag, props),
    NodeViewContent: () => React.createElement("code", { "data-node-view-content": "" }),
    Code: () => null,
    Eye: () => null,
    ZoomIn: () => null,
    ZoomOut: () => null,
    Maximize: () => null,
  });
  return (textContent: string) => {
    cursor = 0;
    return renderToStaticMarkup(view({
      node: { attrs: { language: "mermaid" }, textContent },
      selected: false,
    }));
  };
}

test("a new empty Mermaid scaffold starts in Code view and stays editable while typing", () => {
  const render = createMermaidView();
  for (const source of ["", "flowchart LR\n  A --> B"]) {
    const html = render(source);
    assert.match(html, /<pre class="[^"]*bg-muted[^"]*"><code data-node-view-content/);
    assert.doesNotMatch(html, /<pre class="hidden"/);
  }
});

test("existing non-empty Mermaid blocks still open in Diagram view", () => {
  assert.match(createMermaidView()("flowchart LR\n  A --> B"), /<pre class="hidden"/);
});
