import test from "node:test";
import assert from "node:assert/strict";
import { findChartMdx, chartMdxToHtml, serializeChartMdx } from "@/lib/charts/mdx";
import { markdownToHtml } from "@/lib/markdown/to-html";
import { htmlToMarkdown } from "@/lib/markdown/to-markdown";
import { markdownToPlaintext } from "@/lib/markdown/to-plaintext";
import { validateChart } from "@/lib/charts/schema";
import type { ChartInput, ChartSpec } from "@/lib/charts/types";

const BAR_SPEC: ChartSpec = {
  version: 1,
  type: "bar",
  title: "Revenue",
  data: {
    categories: ["Q1", "Q2"],
    series: [{ name: "2026", values: [120, 155] }],
  },
};

const SPEC_MD = `<Chart spec={${JSON.stringify(BAR_SPEC)}} />`;

function escapeAttrForTest(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

test("findChartMdx parses a valid spec and reports positions", () => {
  const md = `Intro.\n\n${SPEC_MD}\n\nOutro.`;
  const matches = findChartMdx(md);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].source, SPEC_MD);
  assert.equal(matches[0].error, undefined);
  assert.equal(matches[0].start, md.indexOf("<Chart"));
  assert.equal(matches[0].end, matches[0].start + SPEC_MD.length);
  assert.deepEqual(matches[0].input, BAR_SPEC);
});

test("chartMdxToHtml emits a marker div with the source attr intact", () => {
  const out = chartMdxToHtml(`before\n${SPEC_MD}\nafter`);
  assert.match(out, /<div data-cabinet-chart="true"/);
  assert.match(out, /data-chart-source="/);
  assert.ok(!out.includes("<Chart spec"), "marker is raw-HTML-safe, no live JSX tag");
  assert.ok(out.includes("&lt;Chart spec"), "source is escaped inside the attr");
});

test("serializeChartMdx emits canonical spec and src forms", () => {
  const specOut = serializeChartMdx(BAR_SPEC);
  assert.equal(specOut, `<Chart spec={${JSON.stringify(BAR_SPEC)}} />`);

  const ref: ChartInput = { version: 1, src: "charts/sales.chart.json" };
  assert.equal(
    serializeChartMdx(ref, 320),
    '<Chart src={"charts/sales.chart.json"} height={320} />',
  );
});

test("serializeChartMdx throws on out-of-range height instead of omitting", () => {
  assert.throws(() => serializeChartMdx(BAR_SPEC, 3000));
  assert.throws(() => serializeChartMdx(BAR_SPEC, 0));
  assert.throws(() => serializeChartMdx(BAR_SPEC, Number.NaN));
});

test("height 3000 is rejected by the parser", () => {
  const [match] = findChartMdx(`${SPEC_MD.replace(" />", "")} height={3000} />`);
  assert.ok(match.error);
  assert.equal(match.input, null);
});

test("src with apostrophes, quotes and ampersands round-trips", () => {
  const src = `it's a "quoted" & odd.chart.json`;
  const ref: ChartInput = { version: 1, src };
  const md = serializeChartMdx(ref);
  const [match] = findChartMdx(md);
  assert.equal(match.error, undefined);
  assert.deepEqual(match.input, ref);

  const [single] = findChartMdx(`<Chart src='${src.replace(/'/g, "\\'")}' />`);
  assert.equal(single.error, undefined);
  assert.deepEqual(single.input, ref);

  const dqAttr = `"${src.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const [dq] = findChartMdx(`<Chart src=${dqAttr} />`);
  assert.equal(dq.error, undefined);
  assert.deepEqual(dq.input, ref);
});

test("serialized spec round-trips through findChartMdx", () => {
  const md = serializeChartMdx(BAR_SPEC);
  const [match] = findChartMdx(md);
  assert.equal(match.error, undefined);
  assert.deepEqual(match.input, BAR_SPEC);
});

test("src attribute parses as a chart reference", () => {
  const [match] = findChartMdx('<Chart src="data/regions.chart.json" />');
  assert.equal(match.error, undefined);
  assert.deepEqual(match.input, { version: 1, src: "data/regions.chart.json" });
});

test("height is parsed, validated, and reported", () => {
  const [ok] = findChartMdx(`${SPEC_MD.replace(" />", "")} height={300} />`);
  assert.equal(ok.height, 300);
  assert.equal(ok.error, undefined);

  for (const h of ["0", "-4", "5000", '"tall"', "{x:1}"]) {
    const [bad] = findChartMdx(`${SPEC_MD.replace(" />", "")} height={${h}} />`);
    assert.ok(bad.error, `height ${h} must be rejected`);
  }
});

test("exactly one of spec/src is required", () => {
  const both = `<Chart spec={${JSON.stringify(BAR_SPEC)}} src="x.chart.json" />`;
  const neither = "<Chart />";
  assert.ok(findChartMdx(both)[0].error);
  assert.ok(findChartMdx(neither)[0].error);
});

test("unknown attributes are rejected", () => {
  const md = `${SPEC_MD.replace(" />", "")} onClick={alert(1)} />`;
  assert.ok(findChartMdx(md)[0].error);
});

test("non-self-closing Chart pairs are preserved whole as invalid source", () => {
  const md = `<Chart spec={${JSON.stringify(BAR_SPEC)}}></Chart>`;
  const [match] = findChartMdx(md);
  assert.ok(match.error, "expected a self-closing error");
  assert.equal(match.input, null);
  assert.equal(match.source, md, "the whole pair is the authoritative source");
  const html = chartMdxToHtml(`prose ${md} tail`);
  assert.match(html, /data-cabinet-chart="true"/);
  assert.ok(html.includes(escapeAttrForTest(md)), "pair survives inside the marker");
});

test("a lone non-self-closing tag keeps only its own span", () => {
  const md = `<Chart spec={${JSON.stringify(BAR_SPEC)}}>`;
  const [match] = findChartMdx(`${md} and more prose`);
  assert.ok(match.error);
  assert.equal(match.source, md);
});

test("invalid spec fails runtime validation but keeps authoritative source", () => {
  const bad = { ...BAR_SPEC, type: "nope" };
  const tag = `<Chart spec={${JSON.stringify(bad)}} />`;
  const [match] = findChartMdx(tag);
  assert.ok(match.error);
  assert.equal(match.input, null);
  const html = chartMdxToHtml(tag);
  assert.match(html, /data-cabinet-chart="true"/);
  assert.ok(html.includes(escapeAttrForTest(tag)), "invalid source is preserved inside the marker");
});

test("unterminated tags are not consumed", () => {
  const md = `<Chart spec={{broken`;
  assert.equal(findChartMdx(md).length, 0);
  assert.equal(chartMdxToHtml(md), md);
});

test("executable JSX expressions are rejected", () => {
  const cases = [
    `<Chart spec={{version:1, type:'bar', hack: (()=>fetch('/x'))(), data: {categories:['a'], series:[{name:'s',values:[1]}]}}} />`,
    `<Chart spec={{...stolen}} />`,
    `<Chart spec={{['computed'+'key']: 1}} />`,
    `<Chart spec={buildSpec()} />`,
    `<Chart spec={window.spec} />`,
  ];
  for (const md of cases) {
    const [match] = findChartMdx(md);
    assert.ok(match.error, `expected error for ${md.slice(0, 60)}…`);
    assert.equal(match.input, null);
    const html = chartMdxToHtml(md);
    assert.match(html, /data-cabinet-chart="true"/, "invalid source becomes a marker");
    assert.ok(html.includes(escapeAttrForTest(md)), "authoritative source preserved");
  }
});

test("JSON5 nested unquoted object literals parse", () => {
  const md = `<Chart spec={{
    version: 1,
    type: 'line',
    title: 'Nested',
    data: { categories: ['a', 'b'], series: [{ name: 's', values: [1, 2] }] },
  }} />`;
  const [match] = findChartMdx(md);
  assert.equal(match.error, undefined);
  assert.equal(match.input && "type" in match.input && match.input.type, "line");
});

test("strings containing braces, gt signs, quotes and escapes survive", () => {
  const spec: ChartSpec = {
    ...BAR_SPEC,
    title: 'a > b {c} "q" \\ back',
  };
  const md = `<Chart spec={${JSON.stringify(spec)}} />`;
  const [match] = findChartMdx(md);
  assert.equal(match.error, undefined);
  assert.deepEqual(match.input, spec);
});

test("script markup in a title is escaped inside the marker", () => {
  const spec: ChartSpec = { ...BAR_SPEC, title: "</script><img src=x onerror=alert(1)>" };
  const md = `<Chart spec={${JSON.stringify(spec)}} />`;
  const html = chartMdxToHtml(md);
  assert.ok(!html.includes("</script><img"), "raw script markup never reaches the marker");
  assert.ok(html.includes("&lt;/script&gt;"));
});

test("tags inside fenced and inline code are untouched", () => {
  const tag = `<Chart spec={${JSON.stringify(BAR_SPEC)}} />`;
  for (const md of [
    "```jsx\n" + tag + "\n```",
    "~~~jsx\n" + tag + "\n~~~",
    "````text\n" + tag + "\n````",
    "prose `" + tag + "` more",
  ]) {
    assert.equal(findChartMdx(md).length, 0, `expected no match in: ${md.slice(0, 30)}`);
    assert.equal(chartMdxToHtml(md), md);
  }
});

test("a chart followed by prose converts only the tag", async () => {
  const html = await markdownToHtml(`${SPEC_MD}\n\nAnd some **bold** prose after.`);
  assert.match(html, /data-cabinet-chart="true"/);
  assert.match(html, /<strong>bold<\/strong>/);
});

test("html round-trip preserves the original JSX verbatim", async () => {
  const md = `Before.\n\n${SPEC_MD}\n\nAfter.`;
  const html = await markdownToHtml(md, "page");
  const md2 = htmlToMarkdown(html);
  assert.ok(md2.includes(SPEC_MD), "original source survives markdown→html→markdown");
});

test("edited charts serialize canonically through the marker", () => {
  const edited: ChartSpec = { ...BAR_SPEC, title: "Edited" };
  const marker = `<div data-cabinet-chart="true" data-chart-source="${serializeChartMdx(edited).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")}">chart</div>`;
  const md = htmlToMarkdown(marker);
  assert.ok(md.includes(serializeChartMdx(edited)));
});

test("toPlaintext exposes the chart title, not markup", () => {
  const { text } = markdownToPlaintext(`Intro\n\n${SPEC_MD}\n\nOutro`);
  assert.ok(text.includes("[Chart: Revenue]"), text);
  assert.ok(!text.includes("<Chart"), text);
});

test("toPlaintext never echoes malformed chart markup", () => {
  const evil = `<Chart spec={{hack: alert(1)}} />`;
  const { text } = markdownToPlaintext(evil);
  assert.ok(!text.includes("<Chart"), "untrusted markup is never echoed");
  assert.ok(text.includes("[Chart]"), "a bare placeholder replaces it");
});

test("toPlaintext labels a src ref generically", () => {
  const { text } = markdownToPlaintext('<Chart src="data/x.chart.json" />');
  assert.ok(text.includes("[Chart]"), text);
});

test("validateChart accepts the spec produced by serialization", () => {
  const [match] = findChartMdx(serializeChartMdx(BAR_SPEC));
  const result = validateChart(match.input);
  assert.ok(result.ok);
});
