import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { PNG } from "pngjs";
import { PDFDocument } from "pdf-lib";
import { renderComposition } from "../server/documents/pdf-generation";
import { compositionFromBlock, PDF_BLOCKS } from "../src/lib/documents/pdf-block-catalog";
import { PDF_THEME_IDS } from "../src/lib/documents/pdf-theme-catalog";
import { newComposition } from "../src/lib/documents/pdf-composition";
import { buildNode } from "../src/lib/documents/pdf-composer-store";
import { PDF_COMPONENTS } from "../src/lib/documents/pdf-component-catalog";

test("all twenty block scaffolds render offline", { timeout: 300_000 }, async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("offline"); }) as typeof fetch;
  try {
    for (const block of PDF_BLOCKS) {
      const result = await renderComposition({ composition: compositionFromBlock(block.id)!, assetsDir: os.tmpdir(), mode: "publish" });
      assert.ok(result.pageCount >= 1, block.id);
      assert.ok(result.bytes!.byteLength > 1000, block.id);
      assert.deepEqual(result.warnings, [], block.id);
    }
  } finally { globalThis.fetch = original; }
});
test("preview geometry maps actual nested boxes and repeated bands without leaking markers", { timeout: 120_000 }, async (t) => {
  const composition = newComposition();
  composition.page.margins = { top: 40, right: 60, bottom: 50, left: 35 };
  composition.header = [{ type: "heading", id: "header", props: { text: "Repeated title", level: 1 } }];
  composition.footer = [{ type: "page-number", id: "footer" }];
  composition.body = [
    { type: "columns", id: "columns", children: [{ type: "text", id: "left", props: { text: "Duplicate text" } }, { type: "text", id: "right", props: { text: "Duplicate text" } }] },
    { type: "qr-code", id: "qr", props: { value: "test" } },
    { type: "page-break", id: "break" },
    { type: "text", id: "next", props: { text: "Second page" } },
  ];
  const result = await renderComposition({ composition, assetsDir: os.tmpdir(), mode: "preview" });
  assert.equal(result.pageCount, 2);
  const boxes = result.layout!.fragments;
  for (const id of ["header", "footer", "columns", "left", "right", "qr", "break", "next"]) assert.ok(boxes.some((b) => b.nodeId === id), id);
  assert.equal(boxes.filter((b) => b.nodeId === "header").length, 2);
  assert.ok(Math.abs(boxes.find((b) => b.nodeId === "header")!.x - 35) < 1);
  assert.ok(Math.abs(boxes.find((b) => b.nodeId === "header")!.y - 40) < 1);
  assert.ok(boxes.find((b) => b.nodeId === "right")!.x > boxes.find((b) => b.nodeId === "left")!.x);
  const pdf = await PDFDocument.load(result.bytes!);
  for (const page of pdf.getPages()) assert.equal(page.node.Annots()?.size() ?? 0, 0);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-pdf-bounds-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const inputPath = path.join(directory, "geometry.pdf");
  await fs.writeFile(inputPath, result.bytes!);
  const { runOp } = await import("../server/documents/worker-ops");
  const actual = await runOp("pdfPageGeometry", { inputPath }) as import("../src/lib/documents/types").PdfGeometryResult;
  for (const page of actual.pages) {
    const header = page.textLines.find((line) => line.text.includes("Repeated title"))!;
    const box = boxes.find((b) => b.nodeId === "header" && b.page === page.index)!;
    assert.ok(header.bounds[0] >= box.x - 1);
    assert.ok(page.height - header.bounds[3] >= box.y - 2, JSON.stringify({ pageHeight: page.height, header, box }));
    assert.ok(page.height - header.bounds[1] <= box.y + box.height + 1);
  }
});
test("nine presets and custom typography render with isolated offline fonts", { timeout: 300_000 }, async () => {
  const c = newComposition();
  c.body = [{ type: "heading", id: "title", props: { text: "Theme proof", color: "primary" } }];
  for (const theme of PDF_THEME_IDS) {
    const result = await renderComposition({ composition: { ...c, theme, themeOverrides: { colors: { primary: "#123456" } } }, assetsDir: os.tmpdir(), mode: "publish" });
    assert.equal(result.pageCount, 1, theme);
  }
});
test("all catalog defaults render, including image, data table, form, and signature", async () => {
  const composition = newComposition();
  composition.body = PDF_COMPONENTS.map((spec) => buildNode(spec.type)!);
  composition.assets = { sample: { path: "document-editor/pdf-blocks/event-ticket.png" } };
  const image = composition.body.find((n) => n.type === "image")!;
  image.props = { asset: "sample", width: 80, height: 40 };
  const result = await renderComposition({ composition, assetsDir: path.resolve("public"), mode: "preview" });
  assert.ok(result.pageCount >= 1);
  assert.deepEqual(result.warnings, []);
  for (const type of ["image", "data-table", "form", "signature"]) {
    const id = composition.body.find((n) => n.type === type)!.id;
    assert.ok(result.layout!.fragments.some((f) => f.nodeId === id), type);
  }
});
test("table component bounds track every paginated fragment", async () => {
  const composition = newComposition();
  composition.body = [{ type: "table", id: "long-table", data: { columns: ["Item", "Value"], rows: Array.from({ length: 140 }, (_, i) => [`Row ${i}`, String(i)]) } }];
  const result = await renderComposition({ composition, assetsDir: os.tmpdir(), mode: "preview" });
  assert.ok(result.pageCount >= 3);
  const pages = new Set(result.layout!.fragments.filter((f) => f.nodeId === "long-table").map((f) => f.page));
  assert.equal(pages.size, result.pageCount);
});
test("all four component margins affect PDF bounds in points", async () => {
  const composition = newComposition();
  composition.body = [
    { type: "heading", id: "margin-title", props: { text: "Margin proof" }, layout: { marginTop: 0, marginRight: 0, marginBottom: 0, marginLeft: 0 } },
    { type: "text", id: "following", props: { text: "Following paragraph" } },
  ];
  const before = await renderComposition({ composition, assetsDir: os.tmpdir(), mode: "preview" });
  composition.body[0].layout = { marginTop: 12, marginRight: 30, marginBottom: 18, marginLeft: 24 };
  const after = await renderComposition({ composition, assetsDir: os.tmpdir(), mode: "preview" });
  const a = before.layout!.fragments.find((f) => f.nodeId === "margin-title")!;
  const b = after.layout!.fragments.find((f) => f.nodeId === "margin-title")!;
  assert.ok(Math.abs(b.x - a.x - 24) < 1);
  assert.ok(Math.abs(b.y - a.y - 12) < 1);
  assert.ok(Math.abs(b.width - a.width + 54) < 1);
  const followingBefore = before.layout!.fragments.find((f) => f.nodeId === "following")!;
  const followingAfter = after.layout!.fragments.find((f) => f.nodeId === "following")!;
  assert.ok(Math.abs(followingAfter.y - followingBefore.y - 30) < 1);
});
test("layout alignment positions text and images in the actual PDF", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-pdf-alignment-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { runOp } = await import("../server/documents/worker-ops");
  for (const textAlign of ["left", "center", "right"]) {
    const composition = newComposition();
    const layout = { marginLeft: 24, marginRight: 30, textAlign };
    composition.assets = { sample: { path: "document-editor/pdf-blocks/event-ticket.png" } };
    composition.body = [
      { type: "heading", id: "aligned-heading", props: { text: "Alignment proof", align: "left" }, layout },
      { type: "image", id: "aligned-image", props: { asset: "sample", width: 80, height: 40 }, layout },
    ];
    const result = await renderComposition({ composition, assetsDir: path.resolve("public"), mode: "publish" });
    const inputPath = path.join(directory, `${textAlign}.pdf`);
    await fs.writeFile(inputPath, result.bytes!);
    const actual = await runOp("pdfPageGeometry", { inputPath }) as import("../src/lib/documents/types").PdfGeometryResult;
    const page = actual.pages[0];
    const line = page.textLines.find((line) => line.text.includes("Alignment proof"))!;
    const image = page.images[0];
    assert.ok(line && image, textAlign);
    const left = composition.page.margins.left + 24;
    const right = page.width - composition.page.margins.right - 30;
    for (const bounds of [line.bounds, image.bounds]) {
      const actual = textAlign === "left" ? bounds[0] : textAlign === "right" ? bounds[2] : (bounds[0] + bounds[2]) / 2;
      const expected = textAlign === "left" ? left : textAlign === "right" ? right : (left + right) / 2;
      assert.ok(Math.abs(actual - expected) < 3, JSON.stringify({ textAlign, actual, expected, bounds }));
    }
  }
});
test("custom page background covers the margins without obscuring searchable content", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-pdf-background-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { runOp } = await import("../server/documents/worker-ops");
  const composition = newComposition();
  composition.themeOverrides = { colors: { background: "#123456" } };
  composition.body = [{ type: "heading", id: "title", props: { text: "Background proof" } }];
  const outputPath = path.join(directory, "background.pdf");
  const thumbnailOutputPath = path.join(directory, "background.png");
  await runOp("pdfCompositionRender", { composition, assetsDir: directory, outputPath, thumbnailOutputPath, mode: "publish" });
  const image = PNG.sync.read(await fs.readFile(thumbnailOutputPath));
  assert.deepEqual([...image.data.subarray(0,3)], [0x12,0x34,0x56]);
  const geometry = await runOp("pdfPageGeometry", { inputPath: outputPath }) as import("../src/lib/documents/types").PdfGeometryResult;
  assert.ok(geometry.pages.flatMap((p) => p.textLines).some((line) => line.text.includes("Background proof")));
});
