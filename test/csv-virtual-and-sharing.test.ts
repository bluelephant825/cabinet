import test from "node:test";
import assert from "node:assert/strict";
import { createCsvDocument } from "@/lib/csv/document";
import { parseCsv, rowsToCsv } from "@/lib/csv/parse";
import { computeVirtualRows, CSV_ROW_HEIGHT } from "@/lib/csv/virtual-rows";

test("updateCell copies only the outer array and changed row, keeping untouched row identities stable", async () => {
  const lines = ["a,b,c"];
  for (let i = 0; i < 500; i++) {
    lines.push(`r${i},v${i},z${i}`);
  }
  const csv = `${lines.join("\n")}\n`;
  const doc = createCsvDocument("room/big.csv", async () => new Response(csv, { status: 200 }));
  await doc.getState().load();

  const before = doc.getState().rows;
  assert.equal(before.length, 501);

  doc.getState().updateCell(250, 1, "edited-value");
  const after = doc.getState().rows;

  assert.notEqual(after, before);
  assert.notEqual(after[250], before[250]);
  assert.equal(after[250][1], "edited-value");

  for (let i = 0; i < after.length; i++) {
    if (i === 250) continue;
    assert.equal(after[i], before[i], `row ${i} reference must remain identical`);
  }

  // No-op edit to the exact same value should not allocate or bump revision
  const revBefore = doc.getState().revision;
  doc.getState().updateCell(250, 1, "edited-value");
  assert.equal(doc.getState().rows, after);
  assert.equal(doc.getState().revision, revBefore);

  // Export matches expected CSV serialization
  assert.equal(rowsToCsv(after), rowsToCsv(parseCsv(rowsToCsv(after))));
});

test("computeVirtualRows bounds mounted rows for 50k rows and preserves total height", () => {
  const total = 50_000;
  const top = computeVirtualRows(total, 0, 660, CSV_ROW_HEIGHT, 10);
  assert.equal(top.startIndex, 0);
  assert.ok(top.endIndex <= 35, `expected bounded top window, got ${top.endIndex}`);
  assert.equal(top.topSpacerHeight, 0);
  assert.equal(
    top.topSpacerHeight + (top.endIndex - top.startIndex) * CSV_ROW_HEIGHT + top.bottomSpacerHeight,
    total * CSV_ROW_HEIGHT
  );

  // Mid-table scroll around row 25,000
  const midScroll = 25_000 * CSV_ROW_HEIGHT;
  const mid = computeVirtualRows(total, midScroll, 660, CSV_ROW_HEIGHT, 10);
  assert.equal(mid.startIndex, 24_990);
  assert.ok(mid.endIndex - mid.startIndex <= 45);
  assert.equal(
    mid.topSpacerHeight + (mid.endIndex - mid.startIndex) * CSV_ROW_HEIGHT + mid.bottomSpacerHeight,
    total * CSV_ROW_HEIGHT
  );

  // End-of-table scroll
  const end = computeVirtualRows(total, total * CSV_ROW_HEIGHT, 660, CSV_ROW_HEIGHT, 10);
  assert.equal(end.endIndex, total);
  assert.equal(end.bottomSpacerHeight, 0);
});
