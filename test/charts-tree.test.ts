import { cleanupIsolatedDocumentData } from "./support/isolated-document-data";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { DATA_DIR } from "../src/lib/storage/path-utils";
import { buildTree } from "../src/lib/storage/tree-builder";
import { readPage } from "../src/lib/storage/page-io";
import { markdownToHtml } from "../src/lib/markdown/to-html";

test.after(cleanupIsolatedDocumentData);
test.before(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.copyFile(
    new URL("./support/fixtures/e2e-cabinet/.cabinet", import.meta.url),
    path.join(DATA_DIR, ".cabinet"),
  );
});

test("MDX chart files open as Markdown pages rather than source-code viewers", async () => {
  await fs.writeFile(path.join(DATA_DIR, "chart.mdx"), [
    "---", "title: MDX Chart", "---", "",
    '<Chart spec={{version:1,type:"bar",data:{categories:["A"],series:[{name:"s",values:[0]}]}}} />',
  ].join("\n"));
  const roots = await buildTree(false, true);
  assert.equal(roots[0].type, "cabinet");
  const nodes = roots[0].children ?? [];
  const node = nodes.find((item) => item.name === "chart.mdx");
  assert.ok(node);
  assert.equal(node.type, "file");
  assert.equal(node.path, "chart");
  assert.equal(node.frontmatter?.title, "MDX Chart");
  const page = await readPage(node.path);
  assert.ok(page);
  assert.match(await markdownToHtml(page.content), /data-cabinet-chart="true"/);
});

test("MDX companion folders merge into a single editable page node", async () => {
  await fs.mkdir(path.join(DATA_DIR, "companion"));
  await fs.writeFile(path.join(DATA_DIR, "companion.mdx"), "---\ntitle: Companion\n---\n\n# Parent\n");
  await fs.writeFile(path.join(DATA_DIR, "companion", "child.md"), "# Child\n");
  const nodes = (await buildTree(false, true))[0].children ?? [];
  const matches = nodes.filter((node) => node.path === "companion");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].type, "directory");
  assert.equal(matches[0].frontmatter?.hasSiblingPage, true);
  assert.equal(matches[0].children?.[0].path, "companion/child");
});
