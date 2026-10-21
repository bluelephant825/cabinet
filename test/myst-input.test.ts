import test from "node:test";
import assert from "node:assert/strict";

import { assertMystExportCompatible } from "../server/documents/charts/myst-input";

const SPEC =
  '{"version":1,"type":"bar","data":{"categories":["A"],"series":[{"name":"s","values":[1]}]}}';

function rejects(markdown: string, pattern: RegExp) {
  assert.throws(() => assertMystExportCompatible(markdown), pattern);
}

test("rejects fenced MyST directives", () => {
  rejects("before\n\n```{include} secrets.md\n```\n", /fenced directives/);
  rejects("```{literalinclude} /etc/passwd\n```", /fenced directives/);
  rejects("```{eval-rst}\n.. danger::\n```", /fenced directives/);
  rejects("```{code-cell} python\n```", /fenced directives/);
});

test("rejects colon-fence directives in prose", () => {
  rejects("intro\n\n:::note\nbody\n:::\n", /colon-fence/);
  rejects("text\n\n::: {warning} careful\n:::\n", /colon-fence/);
  rejects("> quoted\n> :::figure img.png\n", /colon-fence/);
  rejects("- item\n\n  :::note\n  nested\n  :::\n", /colon-fence/);
});

test("rejects MyST roles in prose", () => {
  rejects("See {doc}`other-page` for details.\n", /roles/);
  rejects("Use {download}`payload.zip` here.\n", /roles/);
});

test("rejects raw HTML elements that can load resources or execute", () => {
  rejects("<script src=\"x.js\"></script>\n", /script/);
  rejects("<iframe src=\"https://evil.test\"></iframe>\n", /iframe/);
  rejects('<img src="x.png" onerror="alert(1)">\n', /onerror/);
  rejects('<object data="x.swf"></object>\n', /object/);
  rejects('<svg><a xlink:href="x">y</a></svg>\n', /svg/);
});

test("rejects dangerous TeX commands in math but keeps safe math", () => {
  rejects("inline $\\input{/etc/passwd}$ math\n", /\\input/);
  rejects("$$\\def\\x{1}$$\n", /\\def/);
  rejects("$\\csname section\\endcsname$\n", /\\csname/);
  rejects("sum $a^^41b$ done\n", /character escapes/);
  rejects("$x \\write18{rm -rf} y$\n", /\\write/);
  assertMystExportCompatible("$\\frac{a}{b} + \\sqrt{x} + \\sum_i y_i$ is fine\n");
  assertMystExportCompatible("```math\n\\frac{1}{2}\n```\n");
});

test("comments cannot smuggle banned TeX commands", () => {
  rejects("$\\input{/x}% harmless comment\n$\n", /\\input/);
  rejects("```math\n\\def\\evil{1}% looks like a comment\n```\n", /\\def/);
});

test("literal code and chart fences are preserved untouched", () => {
  assertMystExportCompatible("```\n:::note\n{doc}`x`\n\\input{x}\n```\n");
  assertMystExportCompatible("`{doc}`x` inline and :::note inside code span\n");
  assertMystExportCompatible(`\`\`\`echarts\n${SPEC}\n\`\`\`\n`);
  assertMystExportCompatible(`<Chart spec={${SPEC}} />\n`);
});

test("ordinary markdown passes", () => {
  assertMystExportCompatible([
    "# Heading",
    "",
    "A paragraph with *emphasis*, **bold**, [a link](https://example.com),",
    "and an image ![alt](pic.png).",
    "",
    "- a",
    "- b",
    "",
    "> a quote",
    "",
    "| h1 | h2 |",
    "| --- | --- |",
    "| a | b |",
    "",
    '<div class="note">allowed html</div>',
    "",
  ].join("\n"));
});
