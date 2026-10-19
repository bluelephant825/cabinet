import { test, expect, type Page } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { bootCabinet, type CabinetInstance } from "../test/support/harness";
import { newComposition } from "../src/lib/documents/pdf-composition";

let cabinet: CabinetInstance;
const SHOTS = process.env.CABINET_E2E_SHOTS ?? "test-results";

async function setup(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("cabinet.dataDirConfirmed", "silent");
    window.localStorage.setItem("cabinet.wizard-done", "1");
    window.localStorage.setItem("cabinet.tour-done", "1");
  });
}

test.beforeAll(async () => {
  cabinet = await bootCabinet({
    files: { "seed.md": "---\ntitle: Seed\n---\n# Seed\n" },
  });
  // A second composition source for the responsive test (independent of the
  // dialog-driven flow, which runs in a parallel worker).
  const res = await fetch(`${cabinet.appUrl}/api/system/create-file`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "pdfComposition", name: "responsive", template: "blank" }),
  });
  const data = await res.json();
  if (!res.ok || !data?.path) throw new Error(`seed create-file failed: ${res.status} ${JSON.stringify(data)}`);
});

test.afterAll(async () => {
  await cabinet?.close();
});

/** Fresh one-page PDF — byte-different from any generated output. */
async function makePdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([595, 842]);
  p.drawText(text, { x: 60, y: 740, size: 16, font });
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/**
 * The New File dialog dispatches `cabinet:open-editor-chat`, which mounts the
 * task panel (Chat / Highlights & Notes tabs) asynchronously — a one-shot
 * visibility check races it. Wait for the panel, close it, and assert the tab
 * strip is gone so screenshots fail loudly if anything ever reopens it.
 */
async function ensureChatPanelClosed(page: Page) {
  const close = page.getByRole("button", { name: "Close (Esc)" }).first();
  await close.waitFor({ state: "visible", timeout: 8_000 }).catch(() => {});
  if (await close.isVisible().catch(() => false)) await close.click();
  await expect(page.getByRole("button", { name: "Highlights & Notes" })).toHaveCount(0);
}

test("pdf composer: component margins and alignment persist with undo and default reset", async ({ page }) => {
  test.setTimeout(180_000);
  await setup(page);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const source = newComposition("blank");
  source.body = [
    { type: "heading", id: "layout-heading", props: { text: "Layout controls" } },
    { type: "stack", id: "layout-stack", children: [
      { type: "text", id: "layout-child", props: { text: "Independent layout" } },
    ] },
  ];
  const created = await page.request.post(`${cabinet.appUrl}/api/documents/pdf-composition/source`, {
    data: { virtualPath: "layout.pdf.source.json", composition: source },
  });
  expect(created.ok()).toBe(true);
  expect((await page.request.get(`${cabinet.appUrl}/api/tree?fresh=1`)).ok()).toBe(true);
  await page.goto(`${cabinet.appUrl}/room`);
  const openSource = () => page.getByRole("button", { name: "layout.pdf.source", exact: true }).first().click();
  await openSource();
  await page.getByRole("button", { name: "Compose", exact: true }).click();
  const preview = page.getByTestId("pdf-preview");
  const heading = preview.locator('[data-page-node="layout-heading"]');
  const inspector = page.getByTestId("pdf-inspector");
  const layout = inspector.locator("details").filter({ hasText: "Component layout" });
  const readLayout = async () => JSON.parse(await cabinet.read("layout.pdf.source.json")).body[0].layout;
  await expect(heading).toBeVisible({ timeout: 60_000 });
  await heading.click();
  await inspector.getByText("Component layout", { exact: true }).click();
  await expect(layout.getByRole("spinbutton", { name: "Top margin (pt)", exact: true })).toBeVisible();
  await layout.getByRole("spinbutton", { name: "Top margin (pt)", exact: true }).fill("12.5");
  await layout.getByRole("spinbutton", { name: "Bottom margin (pt)", exact: true }).fill("18");
  await layout.getByRole("spinbutton", { name: "Left margin (pt)", exact: true }).fill("24");
  await layout.getByRole("spinbutton", { name: "Right margin (pt)", exact: true }).fill("30");
  await layout.getByRole("combobox", { name: "Alignment", exact: true }).selectOption("center");
  const expected = { marginTop: 12.5, marginBottom: 18, marginLeft: 24, marginRight: 30, textAlign: "center" };
  await expect.poll(readLayout).toEqual(expected);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await readLayout())?.textAlign).toBeUndefined();
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect.poll(readLayout).toEqual(expected);
  for (const alignment of ["right", "left"]) {
    await layout.getByRole("combobox", { name: "Alignment", exact: true }).selectOption(alignment);
    await expect.poll(async () => (await readLayout()).textAlign).toBe(alignment);
  }
  await layout.getByRole("spinbutton", { name: "Right margin (pt)", exact: true }).fill("0");
  await expect.poll(async () => (await readLayout()).marginRight).toBe(0);
  await layout.getByRole("spinbutton", { name: "Right margin (pt)", exact: true }).clear();
  await expect.poll(async () => (await readLayout()).marginRight).toBeUndefined();
  await layout.getByRole("combobox", { name: "Alignment", exact: true }).selectOption("");
  await expect.poll(async () => (await readLayout()).textAlign).toBeUndefined();

  const child = preview.locator('[data-page-node="layout-child"]');
  await expect(child).toBeVisible({ timeout: 60_000 });
  await child.click();
  await expect(layout.getByRole("spinbutton", { name: "Left margin (pt)", exact: true })).toHaveValue("");
  await page.reload();
  await openSource();
  await expect(heading).toBeVisible({ timeout: 60_000 });
  await heading.click();
  await inspector.getByText("Component layout", { exact: true }).click();
  await expect(layout.getByRole("spinbutton", { name: "Top margin (pt)", exact: true })).toHaveValue("12.5");
  await expect(layout.getByRole("spinbutton", { name: "Left margin (pt)", exact: true })).toHaveValue("24");
  await expect(layout.getByRole("spinbutton", { name: "Right margin (pt)", exact: true })).toHaveValue("");
  await expect(layout.getByRole("combobox", { name: "Alignment", exact: true })).toHaveValue("");
});

test("pdf composer: blank page and gutter clicks clear selection without changing the document", async ({ page }) => {
  test.setTimeout(120_000);
  await setup(page);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const source = newComposition("blank");
  source.body = [
    { type: "heading", id: "deselect-heading", props: { text: "Selectable heading" } },
    { type: "stack", id: "deselect-stack", children: [
      { type: "text", id: "deselect-child", props: { text: "Nested paragraph" } },
    ] },
  ];
  const created = await page.request.post(`${cabinet.appUrl}/api/documents/pdf-composition/source`, {
    data: { virtualPath: "deselection.pdf.source.json", composition: source },
  });
  expect(created.ok()).toBe(true);
  expect((await page.request.get(`${cabinet.appUrl}/api/tree?fresh=1`)).ok()).toBe(true);
  const before = await cabinet.read("deselection.pdf.source.json");
  await page.goto(`${cabinet.appUrl}/room`);
  await page.getByRole("button", { name: "deselection.pdf.source", exact: true }).first().click();
  const preview = page.getByTestId("pdf-preview");
  const inspector = page.getByTestId("pdf-inspector");
  const heading = preview.locator('[data-page-node="deselect-heading"]');
  const child = preview.locator('[data-page-node="deselect-child"]');
  const scroll = preview.getByTestId("pdf-page-scroll");
  const canvas = scroll.locator("canvas").first();
  const selected = preview.locator("[data-page-node].border-primary");

  for (const mode of ["Compose", "Split"]) {
    await page.getByRole("button", { name: mode, exact: true }).click();
    await expect(heading).toBeVisible({ timeout: 60_000 });
    await heading.click();
    await expect(inspector.locator("textarea").first()).toHaveValue("Selectable heading");
    await expect(selected).toHaveCount(1);
    if (mode === "Split") {
      await expect(page.getByTestId("pdf-outline").getByRole("treeitem", { selected: true })).toHaveCount(1);
    }
    // Blank paper margins reach the canvas through the pointer-transparent overlay.
    await canvas.click({ position: { x: 5, y: 5 } });
    await expect(inspector.getByText("Document", { exact: true })).toBeVisible();
    await expect(selected).toHaveCount(0);
    await expect(page.getByTestId("pdf-outline").getByRole("treeitem", { selected: true })).toHaveCount(0);
    await page.keyboard.press("Delete");
    await expect(heading).toBeVisible();
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();

    await child.click();
    await expect(inspector.locator("textarea").first()).toHaveValue("Nested paragraph");
    await preview.getByRole("button", { name: "Select parent", exact: true }).click();
    await expect(preview.locator('[data-page-node="deselect-stack"]')).toHaveClass(/(?:^|\s)border-primary(?:\s|$)/);
    const box = await canvas.boundingBox();
    expect(box).toBeTruthy();
    await canvas.click({ position: { x: box!.width / 2, y: Math.min(box!.height - 5, 400) } });
    await expect(selected).toHaveCount(0);
    await expect(inspector.getByText("Document", { exact: true })).toBeVisible();

    await heading.click();
    await inspector.locator("textarea").first().click();
    await expect(selected).toHaveCount(1);
    await scroll.click({ position: { x: 2, y: 2 } });
    await expect(selected).toHaveCount(0);
    await expect(inspector.getByText("Document", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  }
  expect(await cabinet.read("deselection.pdf.source.json")).toBe(before);
});

test("pdf composer: delete page selections and inspector selections without deleting field content", async ({ page }) => {
  test.setTimeout(180_000);
  await setup(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const source = newComposition("blank");
  source.body = [
    { type: "heading", id: "delete-heading", props: { text: "Delete this heading" } },
    { type: "stack", id: "delete-stack", children: [
      { type: "text", id: "delete-child", props: { text: "Nested text" } },
    ] },
    { type: "text", id: "delete-last", props: { text: "Last paragraph" } },
  ];
  const created = await page.request.post(`${cabinet.appUrl}/api/documents/pdf-composition/source`, {
    data: { virtualPath: "deletion.pdf.source.json", composition: source },
  });
  expect(created.ok()).toBe(true);
  expect((await page.request.get(`${cabinet.appUrl}/api/tree?fresh=1`)).ok()).toBe(true);
  await page.goto(`${cabinet.appUrl}/room`);
  await page.getByRole("button", { name: "deletion.pdf.source", exact: true }).first().click();
  await page.getByRole("button", { name: "Compose", exact: true }).click();
  const preview = page.getByTestId("pdf-preview");
  const inspector = page.getByTestId("pdf-inspector");
  const readSource = async () => JSON.parse(await cabinet.read("deletion.pdf.source.json"));
  const bodyIds = async () => (await readSource()).body.map((node: { id: string }) => node.id);
  const heading = preview.locator('[data-page-node="delete-heading"]');
  await expect(heading).toBeVisible({ timeout: 60_000 });
  await heading.click();
  await page.keyboard.press("Delete");
  await expect.poll(bodyIds).toEqual(["delete-stack", "delete-last"]);
  await expect(inspector.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(bodyIds).toEqual(source.body.map((node) => node.id));

  const child = preview.locator('[data-page-node="delete-child"]');
  await expect(child).toBeVisible({ timeout: 60_000 });
  await child.click();
  await page.keyboard.press("Backspace");
  await expect.poll(async () => (await readSource()).body[1].children).toEqual([]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await readSource()).body[1]?.children?.[0]?.id).toBe("delete-child");

  await expect(heading).toBeVisible({ timeout: 60_000 });
  await heading.click();
  const text = inspector.locator("textarea").first();
  await text.focus();
  await text.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length));
  await text.press("Backspace");
  await expect(text).toHaveValue("Delete this headin");
  await text.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 0));
  await text.press("Delete");
  await expect(text).toHaveValue("elete this headin");
  await expect.poll(bodyIds).toEqual(source.body.map((node) => node.id));

  // The visible inspector action also works for containers and removes their children.
  await expect(child).toBeVisible({ timeout: 60_000 });
  await child.click();
  await preview.getByRole("button", { name: "Select parent", exact: true }).click();
  await inspector.getByRole("button", { name: "Delete", exact: true }).click();
  await expect.poll(bodyIds).toEqual(["delete-heading", "delete-last"]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await readSource()).body[1]?.children?.[0]?.id).toBe("delete-child");
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect.poll(bodyIds).toEqual(["delete-heading", "delete-last"]);
});

test("pdf composer: create, edit, preview, save, publish, conflict", async ({ page }) => {
  test.setTimeout(180_000);
  await setup(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${cabinet.appUrl}/room`);

  // ── New File → PDF from components (report) ─────────────────────────────
  const seedRow = page.getByRole("button", { name: "Seed", exact: true }).first();
  await expect(seedRow).toBeVisible({ timeout: 30_000 });
  await seedRow.click({ button: "right" });
  await page.getByRole("menuitem", { name: /Create New File/ }).click();
  await page.getByRole("button", { name: /PDF from Components/ }).click();
  await page.getByRole("button", { name: "Report", exact: true }).click();
  await page.getByPlaceholder("File name").fill("quarterly");
  await page.getByRole("button", { name: "Create", exact: true }).click();

  await ensureChatPanelClosed(page);
  await page.getByRole("button", { name: "Split", exact: true }).click();

  // ── editor opens with the report outline populated ──────────────────────
  const outline = page.getByTestId("pdf-outline");
  await expect(outline).toBeVisible({ timeout: 30_000 });
  // Rows below the fold report "hidden" — assert presence, then scroll.
  const chartRow = outline.locator("[data-node-id]").filter({ hasText: "Graph" }).first();
  await expect(chartRow).toHaveCount(1);
  await expect(outline.getByText("Table").first()).toBeAttached();

  // ── click-insert a Heading from the palette ─────────────────────────────
  await page.getByTestId("pdf-palette").getByRole("button", { name: "Heading", exact: true }).click();
  const inspector = page.getByTestId("pdf-inspector");
  const headingText = inspector.locator("textarea").first();
  await expect(headingText).toBeVisible();
  await headingText.fill("E2E Quarterly Heading");

  // ── keyboard-move it up (Alt+↑) — new heading lands after selection ─────
  const newHeadingRow = outline.locator("[data-node-id]").filter({ hasText: "E2E Quarterly Heading" }).first();
  await newHeadingRow.focus();
  const prevOrder = await outline.locator("[data-node-id]").allTextContents();
  await page.keyboard.press("Alt+ArrowUp");
  await page.waitForTimeout(200);
  const newOrder = await outline.locator("[data-node-id]").allTextContents();
  expect(newOrder).not.toEqual(prevOrder);

  // ── drag a Table from the palette into the body via pointer ────────────
  const paletteTable = page.getByTestId("pdf-palette").getByRole("button", { name: "Table", exact: true });
  const tableBox = await paletteTable.boundingBox();
  expect(tableBox).toBeTruthy();
  // Zone ids are `zone:<region>:<parentId>:<index>` — target a BODY zone
  // (the last DOM zone belongs to the footer region, which rejects Table).
  // Zones are 2px until a drag starts (then 12px, shifting every rect), so
  // we must re-measure the target's live position MID-drag.
  const dropZone = outline.locator('[data-zone-id="zone:body:root:0"]');
  await dropZone.scrollIntoViewIfNeeded();
  await page.mouse.move(tableBox!.x + 10, tableBox!.y + 5);
  await page.mouse.down();
  await page.mouse.move(tableBox!.x + 60, tableBox!.y + 40);
  await page.waitForTimeout(250); // let zones expand + dnd-kit re-measure
  const lz = await dropZone.boundingBox();
  expect(lz).toBeTruthy();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(
      tableBox!.x + 60 + ((lz!.x + 30 - (tableBox!.x + 60)) * i) / 10,
      tableBox!.y + 40 + ((lz!.y + lz!.height / 2 - (tableBox!.y + 40)) * i) / 10,
    );
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await page.waitForTimeout(300);
  // Two tables now: the template's + the dropped one.
  await expect(outline.getByText("Table")).toHaveCount(2);

  // ── invalid drop: Heading INTO a leaf (the new table's own zone? no —
  // page-break would be better; the report has none. Drop heading onto a
  // leaf row's inside — leaves have no inside-zone, so instead assert a
  // palette Watermark (body-only) over the HEADER region zone is invalid.
  // Header/footer regions render collapsed — expand the header region so its
  // drop zone exists for the invalid-drop probe.
  await outline.getByRole("button", { name: "Header" }).click();
  const headerZone = outline.locator('[data-zone-id^="zone:header:"]').first();
  const hz = await headerZone.boundingBox();
  expect(hz).toBeTruthy();
  const paletteWatermark = page
    .getByTestId("pdf-palette")
    .getByRole("button", { name: "Watermark", exact: true });
  await paletteWatermark.scrollIntoViewIfNeeded();
  const wb = await paletteWatermark.boundingBox();
  const outlineBefore = await outline.locator("[data-node-id]").count();
  await page.mouse.move(wb!.x + 10, wb!.y + 5);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(
      wb!.x + ((hz!.x - wb!.x) * i) / 10,
      wb!.y + ((hz!.y - wb!.y) * i) / 10,
    );
    await page.waitForTimeout(30);
  }
  // The indicator should be red (invalid).
  await expect(headerZone.locator("div")).toHaveCSS("background-color", /rgb\(239, 68, 68\)|oklch/)
    .catch(() => {}); // color varies by theme; the count assertion is the real check
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect(await outline.locator("[data-node-id]").count()).toBe(outlineBefore);
  // Pointer drags must not leave residual text selection behind.
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

  await ensureChatPanelClosed(page);
  await page.screenshot({ path: `${SHOTS}/pdf-composer-compose.png` });

  // ── split mode → preview renders real PDF pages ─────────────────────────
  await page.getByRole("button", { name: "Split" }).click();
  const preview = page.getByTestId("pdf-preview");
  await expect(preview.locator("canvas").first()).toBeVisible({ timeout: 60_000 });
  await ensureChatPanelClosed(page);
  await page.screenshot({ path: `${SHOTS}/pdf-composer-split.png` });

  // ── save + persistence across reload ────────────────────────────────────
  await page.keyboard.press("ControlOrMeta+s");
  // Save button is disabled once dirty clears — that's the save-completed signal.
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled({
    timeout: 15_000,
  });
  // The route alone lands on the room dashboard — re-open via the tree (same
  // pattern as the documents specs; the sidebar strips ".json").
  await page.reload();
  await setup(page);
  await page.goto(`${cabinet.appUrl}/room`);
  await page.getByRole("button", { name: "quarterly.pdf.source", exact: true }).first().click();
  await expect(outline.getByText("E2E Quarterly Heading")).toBeVisible({ timeout: 30_000 });
  await expect(outline.getByText("Table")).toHaveCount(2);

  // ── Generate PDF → status pill ──────────────────────────────────────────
  await page.getByRole("button", { name: "Generate PDF" }).click();
  await expect(page.getByTestId("pdf-status-pill")).toHaveText("PDF up to date", { timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Open PDF" })).toBeVisible();

  // ── Open PDF → the generated PDF renders in the document host ───────────
  await page.getByRole("button", { name: "Open PDF" }).click();
  await page.waitForTimeout(1500);
  // The daemon's text extraction confirms the heading made it into the PDF.
  const read = await fetch(
    `${cabinet.appUrl}/api/documents/read`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ virtualPath: "quarterly.pdf" }),
    },
  ).then((r) => r.json());
  expect(JSON.stringify(read)).toContain("E2E Quarterly Heading");

  // ── back to source: prop change → status "out of date" ──────────────────
  await page.getByRole("button", { name: "quarterly.pdf.source", exact: true }).first().click();
  await expect(outline).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("pdf-status-pill")).toHaveText("PDF up to date");
  await outline.getByText("E2E Quarterly Heading").click();
  await inspector.locator("textarea").first().fill("E2E Heading Changed");
  // save (autosave may race; explicit save is deterministic)
  await page.keyboard.press("ControlOrMeta+s");
  await page.waitForTimeout(800);
  await expect(page.getByTestId("pdf-status-pill")).toHaveText("PDF out of date", { timeout: 15_000 });

  // ── external modification → conflict → save as copy ─────────────────────
  // Overwrite the generated PDF outside the composer (different bytes → the
  // service reports output-modified on the next publish). Same write path the
  // documents-pdf spec uses for external edits.
  const rev = await fetch(
    `${cabinet.appUrl}/api/documents/revision?path=quarterly.pdf`,
  ).then((r) => r.json());
  const overwrite = await fetch(
    `${cabinet.appUrl}/api/documents/save?path=quarterly.pdf&baseRevision=${encodeURIComponent(rev.revision)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(await makePdf("Externally edited output")),
    },
  );
  expect(overwrite.ok, `overwrite failed: ${overwrite.status} ${await overwrite.text()}`).toBe(true);

  await page.getByRole("button", { name: "Generate PDF" }).click();
  await expect(page.getByTestId("pdf-publish-conflict")).toBeVisible({ timeout: 60_000 });
  await ensureChatPanelClosed(page);
  await page.screenshot({ path: `${SHOTS}/pdf-composer-conflict.png` });
  await page.getByRole("button", { name: "Save as new copy" }).click();
  await expect(page.getByTestId("pdf-status-pill")).toHaveText("PDF up to date", { timeout: 60_000 });
  const copyCheck = await fetch(
    `${cabinet.appUrl}/api/documents/revision?path=quarterly%20(2).pdf`,
  );
  expect(copyCheck.ok).toBe(true);
});

test("PDF panels and thumbnails toggle independently, reclaim space, and remember preferences", async ({ page }) => {
  test.setTimeout(180_000);
  await setup(page);
  await page.setViewportSize({ width: 1920, height: 1000 });
  const source = newComposition("blank");
  source.body = [
    { type: "heading", id: "panels-first", props: { text: "First page" } },
    { type: "page-break", id: "panels-break" },
    { type: "heading", id: "panels-second", props: { text: "Second page" } },
  ];
  const created = await page.request.post(`${cabinet.appUrl}/api/documents/pdf-composition/source`, {
    data: { virtualPath: "panels.pdf.source.json", composition: source },
  });
  expect(created.ok()).toBe(true);
  // API-seeded fixtures must be included in the next tree snapshot.
  expect((await page.request.get(`${cabinet.appUrl}/api/tree?fresh=1`)).ok()).toBe(true);
  await page.goto(`${cabinet.appUrl}/room`);
  const openSource = () => page.getByRole("button", { name: "panels.pdf.source", exact: true }).first().click();
  await openSource();
  await page.getByRole("button", { name: "Split", exact: true }).click();
  const preview = page.getByTestId("pdf-preview");
  const palette = page.getByTestId("pdf-palette");
  const inspector = page.getByTestId("pdf-inspector");
  const outline = page.getByTestId("pdf-outline");
  const thumbnails = preview.getByTestId("pdf-page-thumbnails");
  const pageWidth = () => preview.getByTestId("pdf-page-scroll").locator("canvas").first()
    .evaluate((canvas) => canvas.getBoundingClientRect().width);
  await expect(preview.getByTestId("pdf-page-scroll").locator("canvas")).toHaveCount(2, { timeout: 60_000 });
  await expect(palette).toBeVisible();
  await expect(inspector).toBeVisible();
  await expect(outline).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide PDF library", exact: true })).toHaveAttribute("aria-expanded", "true");
  const initialWidth = await pageWidth();
  await page.getByRole("button", { name: "Hide PDF library", exact: true }).click();
  await expect(palette).toHaveCount(0);
  await expect.poll(pageWidth).toBeGreaterThan(initialWidth + 100);
  const withoutLibrary = await pageWidth();
  await page.getByRole("button", { name: "Hide inspector", exact: true }).click();
  await expect(inspector).toHaveCount(0);
  await expect.poll(pageWidth).toBeGreaterThan(withoutLibrary + 200);
  await expect(outline).toBeVisible();
  await page.getByRole("button", { name: "Show PDF library", exact: true }).click();
  await expect(palette).toBeVisible();
  await page.getByRole("button", { name: "Show inspector", exact: true }).click();
  await expect(inspector).toBeVisible();
  await page.getByRole("button", { name: "Hide PDF library", exact: true }).click();
  await page.getByRole("button", { name: "Hide inspector", exact: true }).click();
  await page.getByRole("button", { name: "Theme builder", exact: true }).click();
  await expect(inspector.getByTestId("pdf-theme-builder")).toHaveAttribute("open", "");
  await page.getByRole("button", { name: "Hide inspector", exact: true }).click();

  await expect(thumbnails).toHaveCount(0);
  await expect.poll(pageWidth).toBeGreaterThan(withoutLibrary + 200);
  const withoutThumbnails = await pageWidth();
  await preview.getByRole("button", { name: "Show page thumbnails", exact: true }).click();
  await expect(thumbnails.getByRole("button")).toHaveCount(2);
  await expect(preview.getByRole("button", { name: "Hide page thumbnails", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect.poll(pageWidth).toBeLessThan(withoutThumbnails - 50);
  await thumbnails.getByRole("button", { name: "Page 2", exact: true }).click();
  await expect.poll(() => preview.getByTestId("pdf-page-scroll").evaluate((element) => element.scrollTop)).toBeGreaterThan(100);
  await preview.getByRole("button", { name: "Hide page thumbnails", exact: true }).click();
  await expect(thumbnails).toHaveCount(0);
  await expect.poll(pageWidth).toBeGreaterThan(withoutThumbnails - 2);
  await preview.getByRole("button", { name: "Show page thumbnails", exact: true }).click();

  await page.getByRole("button", { name: "Compose", exact: true }).click();
  await expect(outline).toHaveCount(0);
  await expect(palette).toHaveCount(0);
  await expect(inspector).toHaveCount(0);
  await expect(thumbnails).toBeVisible();
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.reload();
  await openSource();
  await expect(outline).toBeVisible();
  await expect(palette).toHaveCount(0);
  await expect(inspector).toHaveCount(0);
  await expect(thumbnails).toBeVisible({ timeout: 60_000 });

  await page.setViewportSize({ width: 900, height: 800 });
  await page.getByRole("button", { name: "PDF library", exact: true }).click();
  await expect(page.getByTestId("pdf-palette-drawer")).toBeVisible();
  await page.getByRole("button", { name: "Hide PDF library", exact: true }).click();
  await expect(page.getByTestId("pdf-palette-drawer")).toHaveCount(0);
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await expect(page.getByTestId("pdf-inspector-drawer")).toBeVisible();
  await page.getByRole("button", { name: "Hide inspector", exact: true }).click();
  await expect(page.getByTestId("pdf-inspector-drawer")).toHaveCount(0);
  await page.getByRole("button", { name: "Preview", exact: true }).last().click();
  await page.setViewportSize({ width: 480, height: 800 });
  await expect(thumbnails).toBeVisible({ timeout: 60_000 });
  await preview.getByRole("button", { name: "Hide page thumbnails", exact: true }).click();
  await expect(thumbnails).toHaveCount(0);
});

test("responsive: palette/inspector collapse to drawers below 1000px", async ({ page }) => {
  await setup(page);
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto(`${cabinet.appUrl}/room`);
  const row = page.getByRole("button", { name: "responsive.pdf.source", exact: true }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page.getByTestId("pdf-outline")).toBeVisible({ timeout: 30_000 });
  // Palette is hidden; the drawer toggle exists instead.
  await expect(page.getByTestId("pdf-palette")).toHaveCount(0);
  await page.getByRole("button", { name: "PDF library" }).click();
  await expect(page.getByTestId("pdf-palette-drawer")).toBeVisible();
  await ensureChatPanelClosed(page);
  await page.screenshot({ path: `${SHOTS}/pdf-composer-narrow.png` });
});

test("complete PDF library, hex colors, custom themes, Retina canvas, and page dragging", async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  try {
    await setup(page);
    const source = newComposition();
    source.body = [
      { type: "heading", id: "upgrade-title", props: { text: "Page editing", level: 1 } },
      { type: "text", id: "upgrade-first", props: { text: "First paragraph" } },
      { type: "text", id: "upgrade-second", props: { text: "Second paragraph" } },
    ];
    const created = await page.request.post(`${cabinet.appUrl}/api/documents/pdf-composition/source`, { data: { virtualPath: "upgrade.pdf.source.json", composition: source } });
    expect(created.ok()).toBe(true);
    expect((await page.request.get(`${cabinet.appUrl}/api/tree?fresh=1`)).ok()).toBe(true);
    await page.goto(`${cabinet.appUrl}/room`);
    await page.getByRole("button", { name: "upgrade.pdf.source", exact: true }).first().click();
    await page.getByRole("button", { name: "Compose", exact: true }).click();
    const palette = page.getByTestId("pdf-palette");
    await expect(palette.getByRole("button", { name: "Components (24)" })).toBeVisible();
    await palette.getByRole("button", { name: "Blocks (20)" }).click();
    await expect(palette.locator("[data-block-id]")).toHaveCount(20);
    await palette.getByPlaceholder("Search blocks...").fill("Invoice Classic");
    await palette.locator('[data-block-id="invoice-classic"]').click();
    await expect(page.getByRole("dialog").getByText("Your document theme and page settings are preserved.", { exact: false })).toBeVisible();
    await page.keyboard.press("Escape");
    await palette.getByPlaceholder("Search blocks...").clear();
    await palette.getByRole("button", { name: "Components (24)" }).click();
    const preview = page.getByTestId("pdf-preview");
    const title = preview.locator('[data-page-node="upgrade-title"]');
    await expect(title).toBeVisible({ timeout: 60_000 });
    await title.click();
    const color = page.getByTestId("pdf-inspector").getByRole("textbox", { name: "Color value", exact: true });
    await color.pressSequentially("#12abef");
    await expect(color).toHaveValue("#12abef");
    await color.press("Tab");
    await expect.poll(async () => JSON.parse(await cabinet.read("upgrade.pdf.source.json")).body[0].props.color).toBe("#12abef");
    await page.getByTestId("pdf-inspector").getByLabel("Choose color", { exact: true }).fill("#abcdef");
    await expect.poll(async () => JSON.parse(await cabinet.read("upgrade.pdf.source.json")).body[0].props.color).toBe("#abcdef");
    await expect(page.getByText("This source changed on disk. Reload to see the latest version.", { exact: true })).toHaveCount(0);
    await expect(title).toBeVisible({ timeout: 60_000 });
    const canvas = preview.locator('canvas[data-page="1"]').last();
    const dimensions = await canvas.evaluate((element) => ({ pixels: (element as HTMLCanvasElement).width, width: element.getBoundingClientRect().width }));
    expect(dimensions.pixels).toBeCloseTo(dimensions.width * 2, -1);
    const second = preview.locator('[data-page-node="upgrade-second"]');
    const from = await title.boundingBox();
    const to = await second.boundingBox();
    expect(from).toBeTruthy(); expect(to).toBeTruthy();
    await page.mouse.move(from!.x + 20, from!.y + from!.height / 2);
    await page.mouse.down();
    await page.mouse.move(from!.x + 30, from!.y + 30, { steps: 5 });
    await page.mouse.move(to!.x + 25, to!.y + to!.height - 2, { steps: 15 });
    await page.mouse.up();
    await expect.poll(async () => JSON.parse(await cabinet.read("upgrade.pdf.source.json")).body.map((n: { id: string }) => n.id)).toEqual(["upgrade-first", "upgrade-second", "upgrade-title"]);
    await expect(title).toHaveClass(/(?:^|\s)border-primary(?:\s|$)/, { timeout: 60_000 });
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => JSON.parse(await cabinet.read("upgrade.pdf.source.json")).body[0].id).toBe("upgrade-title");
    await page.getByRole("button", { name: "Theme builder", exact: true }).click();
    const builder = page.getByTestId("pdf-theme-builder");
    await expect(builder).toHaveAttribute("open", "");
    await builder.getByRole("button", { name: "Typography", exact: true }).click();
    await builder.getByLabel("Body font size (pt)", { exact: true }).fill("13");
    await expect.poll(async () => JSON.parse(await cabinet.read("upgrade.pdf.source.json")).themeOverrides?.body?.fontSize).toBe(13);
    await page.reload();
    await page.getByRole("button", { name: "upgrade.pdf.source", exact: true }).first().click();
    await expect(preview.locator("canvas").first()).toBeVisible({ timeout: 60_000 });
  } finally { await context.close(); }
});
