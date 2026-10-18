import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { renderMermaid } from "./render-mermaid";

test("empty diagram source clears the rendered SVG", async () => {
  assert.equal(await renderMermaid(" \n ", { idPrefix: "empty" }), "");
});

test("invalid diagrams report a text error with source context", async () => {
  await assert.rejects(
    renderMermaid("flowchart LR\n  A[", { idPrefix: "invalid" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Parse error on line \d+/);
      assert.match(error.message, /\^/);
      assert.ok(error.cause instanceof Error);
      return true;
    },
  );
});

test("concurrent diagrams use distinct accessibility IDs", async () => {
  const source = "flowchart LR\n  accTitle: Example\n  A --> B";
  const [first, second] = await Promise.all([
    renderMermaid(source, { idPrefix: "first-diagram", fontFamily: "Inter" }),
    renderMermaid(source, { idPrefix: "second-diagram", fontFamily: "Inter" }),
  ]);
  assert.match(first, /id="first-diagram/);
  assert.match(second, /id="second-diagram/);
  assert.doesNotMatch(second, /id="first-diagram/);
});

test("existing sequence and state architecture diagrams render with Pele", async () => {
  const markdown = await readFile("docs/TASKS_CONVERSATIONS_PRD.md", "utf8");
  const diagrams = [...markdown.matchAll(/```mermaid\n([\s\S]*?)```/g)];
  assert.equal(diagrams.length, 4);
  for (const index of [1, 3]) {
    const diagram = diagrams[index];
    const svg = await renderMermaid(diagram[1], { idPrefix: `architecture-${index}` });
    assert.match(svg, /<svg\b/);
  }
});

test("Pele's source size limit remains enforced", async () => {
  await assert.rejects(
    renderMermaid(`flowchart LR\n  A["${"a".repeat(50_000)}"]`, { idPrefix: "large" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /limit|exceed|too (?:large|long)/i);
      return true;
    },
  );
});
