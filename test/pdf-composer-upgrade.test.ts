import test from "node:test";
import assert from "node:assert/strict";
import { PDF_COMPONENTS } from "../src/lib/documents/pdf-component-catalog";
import { PDF_BLOCKS, compositionFromBlock } from "../src/lib/documents/pdf-block-catalog";
import { validateComposition } from "../src/lib/documents/pdf-composition";
import { isPdfColor, PDF_THEME_IDS, validatePdfThemeOverrides } from "../src/lib/documents/pdf-theme-catalog";
import { usePdfComposerStore } from "../src/lib/documents/pdf-composer-store";

test("all upstream primitives, plus Columns, have valid editable defaults", async () => {
  const { buildNode } = await import("../src/lib/documents/pdf-composer-store");
  assert.equal(PDF_COMPONENTS.length, 25);
  for (const spec of PDF_COMPONENTS) {
    if (spec.type === "image") continue;
    const c = compositionFromBlock("invoice-classic")!;
    c.body = [buildNode(spec.type)!];
    assert.deepEqual(validateComposition(c), { ok: true, value: c }, spec.type);
  }
});
test("twenty blocks are valid, distinct scaffolds with fresh identities", () => {
  assert.equal(PDF_BLOCKS.length, 20);
  assert.equal(new Set(PDF_BLOCKS.map((b) => b.id)).size, 20);
  for (const b of PDF_BLOCKS) {
    assert.equal(validateComposition(b.composition).ok, true, b.id);
    const a = compositionFromBlock(b.id)!;
    const other = compositionFromBlock(b.id)!;
    assert.notEqual(a.body[0].id, other.body[0].id);
  }
});
test("colors and theme settings reject invalid values without rejecting hex or tokens", () => {
  for (const value of ["#123456", "#ABC", "#12345678", "primary", "mutedForeground"]) assert.ok(isPdfColor(value));
  for (const value of ["#", "#12", "javascript:alert(1)", 123]) assert.equal(isPdfColor(value), false);
  assert.equal(PDF_THEME_IDS.length, 9);
  assert.ok(validatePdfThemeOverrides({ colors: { primary: "#123456" }, body: { fontSize: 12 } }));
  assert.equal(validatePdfThemeOverrides({ body: { fontSize: Infinity } }), false);
  assert.equal(validatePdfThemeOverrides({ colors: { primary: "primary" } }), false);
  assert.equal(validatePdfThemeOverrides({ body: { fontFamily: "remote-font" } }), false);
});
test("block insertion preserves existing content and page geometry in one undo gesture", () => {
  const c = compositionFromBlock("invoice-classic")!;
  usePdfComposerStore.getState().load("test.pdf.source.json", c, "revision");
  const before = structuredClone(usePdfComposerStore.getState().composition);
  usePdfComposerStore.getState().insertBlock("event-agenda");
  const after = usePdfComposerStore.getState();
  assert.ok(after.composition!.body.length > before!.body.length);
  assert.deepEqual(after.composition!.page, before!.page);
  assert.equal(after.undoStack.length, 1);
  after.undo();
  assert.deepEqual(usePdfComposerStore.getState().composition, before);
});
test("optional colors can be cleared and an older save cannot clear newer edits", () => {
  usePdfComposerStore.getState().load("test.pdf.source.json", compositionFromBlock("invoice-classic")!, "revision");
  const id = usePdfComposerStore.getState().composition!.body[1].id;
  usePdfComposerStore.getState().updateProps(id, { color: "#123456" });
  const generation = usePdfComposerStore.getState().dirtyGeneration;
  usePdfComposerStore.getState().clearProp(id, "color");
  usePdfComposerStore.getState().markSaved("older-save", generation);
  assert.equal(usePdfComposerStore.getState().dirty, true);
  assert.equal(usePdfComposerStore.getState().composition!.body[1].props?.color, undefined);
});
test("pointer drop indices account for removing a preceding sibling", () => {
  const c = compositionFromBlock("invoice-classic")!;
  c.body = [{ type: "text", id: "a", props: { text: "A" } }, { type: "text", id: "b", props: { text: "B" } }, { type: "text", id: "c", props: { text: "C" } }];
  usePdfComposerStore.getState().load("test.pdf.source.json", c, "revision");
  usePdfComposerStore.getState().move("a", { region: "body", parentId: null }, 2);
  assert.deepEqual(usePdfComposerStore.getState().composition!.body.map((n) => n.id), ["b", "a", "c"]);
});
test("removing a component clears deleted selections, preserves unrelated selections, and supports undo/redo", () => {
  const c = compositionFromBlock("invoice-classic")!;
  c.body = [
    { type: "stack", id: "parent", children: [{ type: "text", id: "child", props: { text: "Child" } }] },
    { type: "text", id: "other", props: { text: "Other" } },
  ];
  const store = usePdfComposerStore;
  store.getState().load("test.pdf.source.json", c, "revision");
  store.getState().select("child");
  assert.equal(store.getState().remove("other"), null);
  assert.equal(store.getState().selectedId, "child");
  assert.equal(store.getState().remove("parent"), null);
  assert.equal(store.getState().selectedId, null);
  assert.deepEqual(store.getState().composition!.body, []);
  store.getState().undo();
  assert.deepEqual(store.getState().composition!.body, [c.body[0]]);
  store.getState().redo();
  assert.deepEqual(store.getState().composition!.body, []);
  for (const region of ["header", "body", "footer"] as const) {
    store.getState().load("test.pdf.source.json", { ...c, [region]: [{ type: "text", id: "target", props: { text: "Target" } }] }, "revision");
    store.getState().select("target");
    assert.equal(store.getState().remove("target"), null);
    assert.equal(store.getState().selectedId, null, region);
    assert.deepEqual(store.getState().composition![region], [], region);
  }
});
test("unsafe nested component data and layout values are rejected", () => {
  for (const node of [
    { type: "form", id: "bad", props: { groups: [{ fields: [{ label: "Field", height: Infinity }] }] } },
    { type: "form", id: "bad", props: { groups: [{ fields: "invalid" }] } },
    { type: "signature", id: "bad", props: { signers: [{ name: "A" }] } },
    { type: "text", id: "bad", props: { text: "Text" }, layout: { position: "absolute" } },
  ]) {
    const c = compositionFromBlock("invoice-classic")!;
    c.body = [node as never];
    assert.equal(validateComposition(c).ok, false);
  }
});
test("component margins and alignment validate strictly and retain undo/redo", () => {
  const c = compositionFromBlock("invoice-classic")!;
  c.body = [{ type: "heading", id: "layout-title", props: { text: "Layout proof" } }];
  for (const textAlign of ["left", "center", "right"]) {
    c.body[0].layout = { marginTop: 0, marginRight: 12.5, marginBottom: 20, marginLeft: 1400, textAlign };
    assert.equal(validateComposition(c).ok, true, textAlign);
  }
  const valid = structuredClone(c);
  for (const key of ["marginTop", "marginRight", "marginBottom", "marginLeft"]) {
    for (const value of [-1, 1401, NaN, Infinity, "12", null, []]) {
      const bad = structuredClone(valid);
      bad.body[0].layout![key] = value as never;
      assert.equal(validateComposition(bad).ok, false, `${key}: ${String(value)}`);
    }
  }
  for (const value of ["justify", "start", ["left"], 0, null]) {
    const bad = structuredClone(valid);
    bad.body[0].layout!.textAlign = value as never;
    assert.equal(validateComposition(bad).ok, false, String(value));
  }
  usePdfComposerStore.getState().load("layout.pdf.source.json", valid, "revision");
  const changed = structuredClone(valid);
  changed.body[0].layout!.marginLeft = 24;
  changed.body[0].layout!.textAlign = "center";
  assert.equal(usePdfComposerStore.getState().commit(changed), null);
  usePdfComposerStore.getState().undo();
  assert.deepEqual(usePdfComposerStore.getState().composition, valid);
  usePdfComposerStore.getState().redo();
  assert.deepEqual(usePdfComposerStore.getState().composition, changed);
});
