import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Schema } from "@tiptap/pm/model";
import { EditorState, NodeSelection } from "@tiptap/pm/state";
import { baseKeymap } from "@tiptap/pm/commands";
import type { NodeViewProps } from "@tiptap/react";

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
    useRef: (current: unknown) => {
      const index = cursor++;
      if (!(index in states)) states[index] = { current };
      return states[index];
    },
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
  const tree = (textContent: string, props: Partial<NodeViewProps> = {}) => {
    cursor = 0;
    return view({
      node: { attrs: { language: "mermaid" }, textContent },
      selected: false,
      ...props,
    }) as React.ReactElement;
  };
  return Object.assign((textContent: string) => renderToStaticMarkup(tree(textContent)), { tree });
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

type PreviewProps = {
  children?: React.ReactNode;
  onPointerDown: (event: React.PointerEvent) => void;
  onPointerMove: (event: React.PointerEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onLostPointerCapture: () => void;
  style: { cursor: string };
};

function findPreview(tree: React.ReactElement): PreviewProps {
  const visit = (node: React.ReactNode): PreviewProps | undefined => {
    if (!React.isValidElement<Partial<PreviewProps>>(node)) return;
    if (node.props.onPointerMove) return node.props as PreviewProps;
    return React.Children.toArray(node.props.children).map(visit).find(Boolean);
  };
  const preview = visit(tree);
  assert.ok(preview, "the diagram preview must expose its pointer handlers");
  return preview;
}

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    codeBlock: { group: "block", content: "text*", code: true, attrs: { language: {} } },
    text: { group: "inline" },
  },
});

function selectionHarness(editable = true, detached = false) {
  const source = "flowchart LR\n  A --> B";
  const paragraph = (text: string) => schema.nodes.paragraph.create(null, schema.text(text));
  let state = EditorState.create({
    doc: schema.nodes.doc.create(null, [
      paragraph("before"),
      schema.nodes.codeBlock.create({ language: "mermaid" }, schema.text(source)),
      paragraph("after"),
    ]),
  });
  let focused = false;
  let prevented = false;
  let captured: number | undefined;
  const chain = {
    setNodeSelection(pos: number) {
      state = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, pos)));
      return this;
    },
    focus() { focused = true; return this; },
    run() { return true; },
  };
  const editor = { isEditable: editable, chain: () => chain } as unknown as NodeViewProps["editor"];
  const render = createMermaidView();
  const preview = () => findPreview(render.tree(source, { editor, getPos: () => detached ? undefined : 8 }));
  const event = {
    button: 0, pointerId: 1, clientX: 10, clientY: 20,
    preventDefault: () => { prevented = true; },
    currentTarget: { setPointerCapture: (id: number) => { captured = id; } },
  } as unknown as React.PointerEvent;
  return {
    preview, event,
    state: () => state,
    focused: () => focused,
    prevented: () => prevented,
    captured: () => captured,
    dispatch: (tr: Parameters<typeof state.apply>[0]) => { state = state.apply(tr); },
  };
}

for (const key of ["Backspace", "Delete"]) {
  test(`clicking a rendered Mermaid block selects it for ${key} without deleting adjacent text`, () => {
    const harness = selectionHarness();
    harness.preview().onPointerDown(harness.event);
    assert.equal(harness.prevented(), true, "native caret placement must not override node selection");
    assert.equal(harness.focused(), true, "keyboard deletion must target the editor");
    assert.equal(harness.captured(), 1);
    const { selection } = harness.state();
    assert.ok(selection instanceof NodeSelection);
    assert.equal(selection.node.attrs.language, "mermaid");
    assert.equal(baseKeymap[key](harness.state(), harness.dispatch), true);
    assert.equal(harness.state().doc.childCount, 2);
    assert.equal(harness.state().doc.child(0).textContent, "before");
    assert.equal(harness.state().doc.child(1).textContent, "after");
  });
}

test("diagram selection preserves panning and clears it after release or cancellation", () => {
  for (const finish of ["onPointerUp", "onPointerCancel", "onLostPointerCapture"] as const) {
    const harness = selectionHarness();
    harness.preview().onPointerDown(harness.event);
    assert.equal(harness.preview().style.cursor, "grabbing");
    harness.preview().onPointerMove({ clientX: 40, clientY: 60 } as React.PointerEvent);
    assert.ok(harness.state().selection instanceof NodeSelection);
    harness.preview()[finish]();
    assert.equal(harness.preview().style.cursor, "grab");
  }
});

test("right-click, read-only previews, and detached views do not change editor selection", () => {
  for (const scenario of ["right-click", "read-only", "detached"]) {
    const harness = selectionHarness(scenario !== "read-only", scenario === "detached");
    harness.preview().onPointerDown(scenario === "right-click"
      ? { ...harness.event, button: 2 }
      : harness.event);
    assert.equal(harness.focused(), false);
    assert.ok(!(harness.state().selection instanceof NodeSelection));
  }
});
