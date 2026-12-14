import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";

import {
  encodeAssetPath,
  ensureSheetRef,
  parseWorkbookForPreview,
  rowsToHtmlTable,
} from "./xlsx-preview-utils";

test("parseWorkbookForPreview handles empty sheets alongside populated sheets without indexOf crash", () => {
  const wb = XLSX.utils.book_new();
  const emptySheet: XLSX.WorkSheet = {};
  const dataSheet = XLSX.utils.aoa_to_sheet([
    ["Gap", "Count"],
    [2, 42],
    [4, 84],
  ]);
  XLSX.utils.book_append_sheet(wb, emptySheet, "EmptyNotes");
  XLSX.utils.book_append_sheet(wb, dataSheet, "GapCounts");

  const bytes = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const preview = parseWorkbookForPreview(XLSX, bytes);

  assert.equal(preview.length, 2);
  assert.equal(preview[0].name, "EmptyNotes");
  assert.equal(preview[0].html, "");
  assert.ok(preview[0].emptyMessage?.includes("empty"));

  assert.equal(preview[1].name, "GapCounts");
  assert.equal(preview[1].emptyMessage, undefined);
  assert.ok(preview[1].html.includes("Gap"));
  assert.ok(preview[1].html.includes("84"));
});

test("ensureSheetRef reconstructs missing !ref when cells exist and returns null when empty", () => {
  const wsWithoutRef: XLSX.WorkSheet = {
    A1: { t: "s", v: "Hello" },
    C4: { t: "n", v: 99 },
  };
  const ref = ensureSheetRef(XLSX, wsWithoutRef);
  assert.equal(ref, "A1:C4");
  assert.equal(wsWithoutRef["!ref"], "A1:C4");

  const chartSheet: XLSX.WorkSheet = { "!type": "chart" };
  assert.equal(ensureSheetRef(XLSX, chartSheet), null);
});

test("encodeAssetPath encodes special characters per segment and rowsToHtmlTable escapes HTML", () => {
  assert.equal(
    encodeAssetPath("study/my folder/goldbach #1 & analysis.xlsx"),
    "study/my%20folder/goldbach%20%231%20%26%20analysis.xlsx",
  );
  const html = rowsToHtmlTable(["Col <A>"], [["<script>alert(1)</script>"]]);
  assert.ok(html.includes("&lt;Col") === false);
  assert.ok(html.includes("Col &lt;A&gt;"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});
