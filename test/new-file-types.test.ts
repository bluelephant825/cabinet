import { cleanupIsolatedDocumentData } from "./support/isolated-document-data";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/system/create-file/route";
import { DATA_DIR } from "../src/lib/storage/path-utils";
import { ORDER_SIDECAR } from "../src/lib/storage/order-store";
import { readPage } from "../src/lib/storage/page-io";
import { buildTree } from "../src/lib/storage/tree-builder";
import { addKnowledgeSource, removeKnowledgeSource } from "../src/lib/knowledge-sources/store";
import { flushPendingCommits } from "../src/lib/history/engine";

test.before(async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.copyFile(
    new URL("./support/fixtures/e2e-cabinet/.cabinet", import.meta.url),
    path.join(DATA_DIR, ".cabinet"),
  );
});

test.after(async () => {
  await flushPendingCommits();
  await cleanupIsolatedDocumentData();
});

import type { TreeNode } from "../src/types";

function findNodeByPath(nodes: TreeNode[], target: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.path === target) return node;
    if (node.children) {
      const found = findNodeByPath(node.children, target);
      if (found) return found;
    }
  }
  return undefined;
}

function createFile(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/system/create-file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

test("creating a LaTeX document writes a .tex starter, assigns order, and classifies as latex in tree", async () => {
  const res = await createFile({
    parentPath: "Guides",
    type: "latex",
    name: "Latex Guide",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    path: "Guides/Latex Guide.tex",
    isPage: false,
  });

  const content = await fs.readFile(path.join(DATA_DIR, "Guides/Latex Guide.tex"), "utf8");
  assert.match(content, /\\documentclass\{article\}/);
  assert.match(content, /\\title\{Latex Guide\}/);
  assert.match(
    await fs.readFile(path.join(DATA_DIR, "Guides", ORDER_SIDECAR), "utf8"),
    /Latex Guide\.tex/,
  );

  const tree = await buildTree(false, true);
  const node = findNodeByPath(tree, "Guides/Latex Guide.tex");
  assert.equal(node?.type, "latex");
});

test("creating a Typst document writes a .typ starter, assigns order, and classifies as typst in tree", async () => {
  const res = await createFile({
    parentPath: "Guides",
    type: "typst",
    name: "Paper Draft.typ",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    path: "Guides/Paper Draft.typ",
    isPage: false,
  });

  const content = await fs.readFile(path.join(DATA_DIR, "Guides/Paper Draft.typ"), "utf8");
  assert.match(content, /^= Paper Draft\n/);

  const tree = await buildTree(false, true);
  const node = findNodeByPath(tree, "Guides/Paper Draft.typ");
  assert.equal(node?.type, "typst");
});

test("creating an MDX page writes a .mdx page with starter Callout and prevents duplicate page slugs", async () => {
  const res = await createFile({
    parentPath: "Guides",
    type: "mdx",
    name: "Interactive Notes",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    path: "Guides/Interactive-Notes",
    isPage: true,
  });

  const diskMdx = path.join(DATA_DIR, "Guides/Interactive-Notes.mdx");
  const raw = await fs.readFile(diskMdx, "utf8");
  assert.match(raw, /<Callout type="info">/);

  const page = await readPage("Guides/Interactive-Notes");
  assert.equal(page.frontmatter.title, "Interactive Notes");
  assert.match(page.content, /<Callout type="info">/);

  const dup = await createFile({
    parentPath: "Guides",
    type: "markdown",
    name: "Interactive Notes",
  });
  assert.equal(dup.status, 409);
});

test("read-only inline knowledge mounts reject latex/typst/mdx creation with 403", async () => {
  const source = await addKnowledgeSource(".", {
    provider: "local",
    absPath: DATA_DIR,
    name: "Mounted Archive",
    policy: "read-only",
    surface: "inline",
    treePath: "Mounted",
  });
  try {
    for (const type of ["latex", "typst", "mdx"] as const) {
      const res = await createFile({
        parentPath: "Mounted/Sub",
        type,
        name: "Blocked",
      });
      assert.equal(res.status, 403);
    }
    await assert.rejects(fs.access(path.join(DATA_DIR, "Mounted")));
  } finally {
    await removeKnowledgeSource(".", source.id);
  }
});
