# Charts

Cabinet has a single portable chart specification ("Cabinet version-1 chart JSON")
rendered everywhere by one Apache ECharts pipeline. The same spec drives the
interactive editor preview, markdown/MDX documents, reusable chart files, PDF
composition nodes, DOCX insertion, document exports and agent tooling.

There is no executable chart code path: specs are data, validated by
`src/lib/charts/schema.ts`, converted to ECharts options by
`src/lib/charts/options.ts`, and rendered through the document worker
(`server/documents/charts/render.ts`, ECharts SSR). Legacy Recharts and
executable JSX chart authoring do not exist in production paths.

## Chart inputs

Everywhere a chart is accepted, the value is a `ChartInput`:

- **Inline spec**: a full `ChartSpec` object.
- **File reference**: `{ "version": 1, "src": "./revenue.chart.json" }`, pointing
  at a reusable `.chart.json` file resolved relative to the document that
  references it. References must stay inside the document's Cabinet room.

A reusable chart asset is a file named `<name>.chart.json` containing a full
`ChartSpec` (never a `src` reference). `chart-create` refuses to overwrite an
existing file; `chart-update` requires the current `--base-revision`.

## Where charts can live

| Surface | Form | Live or frozen |
| --- | --- | --- |
| `.md` page | `` ```echarts `` fenced block with chart JSON | Live: re-resolved on each render/export |
| `.mdx` page | `<Chart src={"file.chart.json"} />` or `<Chart spec={{...}} />` | Live |
| `.chart.json` file | standalone `ChartSpec` | Live asset |
| `.pdf.source.json` | `{ type: "chart", data: { kind: "cabinet-chart", spec } }` node | Frozen into the published PDF at render time |
| `.docx` | image + caption + optional data table + snapshot custom XML part | Frozen at insertion |
| Document exports | embedded chart images and data tables | Frozen at export time |

## Gallery expansion status

The gallery includes coordinate systems and rendering features as well as series
types. Each row below states what has been verified; "verified" means rendering and
export checks pass, not just that a type exists in the schema.

| Gallery category | Coverage |
| --- | --- |
| Line, Bar, Pie, Scatter, Radar, Heatmap, Candlestick, Boxplot | Integrated; presets, polar/cartesian coordinates, toolbox and brush options, record or table editors |
| Bubble, Waterfall, Error-bar, Range, Violin (custom presets) | Integrated as Cabinet-owned presets; no author JavaScript |
| GEO/Map | Local GeoJSON `map`, plus `geoScatter` and `geoLines` |
| Graph, Lines, Tree, Treemap, Sunburst, Parallel, Sankey, Chord | Integrated; structured field/list editor plus guarded JSON |
| Funnel, Gauge, PictorialBar, ThemeRiver | Integrated |
| Calendar, Matrix | `calendarHeatmap`, `calendarScatter` and `matrix` presets |
| Dataset, Mixed | File-backed sources and bounded queries; `composite` grid panels |
| DataZoom, Brush, Toolbox | Interactive options; static exports use the saved viewport |
| Graphic, Rich Text | Bounded annotations and styled spans (no image URLs, no raw options) |
| 3D Globe, Bar, Scatter, Surface, Map, Lines, Line | Verified through the daemon-owned Chromium capture, HTML hydration and exports |
| Scatter GL, Lines GL, Flow GL, Graph GL | Same; Lines GL is one-pixel only, Flow GL exports a frozen vector depiction, Graph GL uses saved coordinates |

## WebGL charts

Eleven families render through ECharts GL. They are captured to PNG by the daemon's
existing Chromium (never a second browser or a debug port) in a private, hidden,
Cabinet-owned target with network access denied. Standard charts keep the SVG path.

- Markdown/MDX editor: interactive canvas with a static fallback if WebGL is unavailable.
- Print / Save as PDF: GL charts use captured PNG, other charts use SVG.
- DOCX, TeX/PDF export and PDF composition: the PNG is captured before the worker
  starts and verified by digest, size and PNG header.
- Offline HTML: the PNG fallback is embedded, the GL runtime is hash-pinned in the CSP
  and `'unsafe-eval'` is added only on pages that contain GL charts, because the
  upstream GL engine builds its post-processing expressions with `new Function`.
- Globe textures are room-scoped local PNG or JPEG files (at most 8 million pixels).
- GLB export is not supported.

## Spec schema

```jsonc
{
  "version": 1,                    // required, must be 1
  "type": "line",                  // required, a type from the catalog below
  "id": "optional-stable-id",      // <= 200 chars
  "title": "CHF revenue",
  "description": "Internal note",
  "caption": "Visible caption",    // rendered under exports/embedded charts
  "altText": "Line chart of CHF revenue by quarter",  // accessibility text
  "data": { /* inline data */ },
  "dataSource": { /* or a bounded local source; exactly one of data/dataSource */ },
  "options": { /* presentation */ },
  "advanced": { /* allowlisted ECharts tuning */ }
}
```

Unknown top-level fields are rejected. `__proto__`, `prototype` and
`constructor` keys are rejected anywhere in the spec.

### Chart types and data shapes

| `type` | `data` shape |
| --- | --- |
| `bar`, `line`, `area`, `pie`, `donut` | `{ categories: string[], series: [{ name, values: (number\|null)[] }] }` |
| `scatter` | `{ series: [{ name, points: [number, number][] }] }` |
| `radar` | `{ indicators: [{ name, max }], series: [{ name, values: number[] }] }` |
| `heatmap` | `{ xCategories: string[], yCategories: string[], values: [x, y, value][] }` |
| `treemap` | `{ nodes: [{ name, value?, children? }] }` (max depth 8) |
| `map` | `{ regions: [{ name, value: number\|null }], geometry, nameProperty? }` |
| `candlestick` | `{ categories, series: [{ name, values: [{ open, close, low, high }] }] }` |
| `boxplot` | `{ categories, series: [{ name, values: [{ min, q1, median, q3, max }], outliers?: [categoryIndex, value][] }] }` |
| `graph`, `sankey`, `chord` | `{ nodes: [{ id, name?, value?, x?, y? }], links: [{ source, target, value? }] }` |
| `lines` | `{ paths: [{ name, points: [number, number][] }] }` |
| `tree`, `sunburst` | Same bounded hierarchy as `treemap` |
| `parallel` | `{ dimensions: [{ name, type, categories? }], series: [{ name, rows }] }`; dimension types are `value`, `time` (epoch milliseconds), or `category` |
| `gauge` | `{ min, max, values: [{ name, value }] }`; up to eight gauges |
| `funnel`, `pictorialBar` | Same category data as `bar`; funnel requires one nonnegative series |
| `themeRiver` | `{ values: [{ date: "YYYY-MM-DD", name, value }] }`; nonnegative values and UTC dates |
| `effectScatter` | Same points as `scatter` |

The 24 standard and the non-GL gallery types support interactive SVG and static
SVG/PNG. The 11 WebGL families support interactive canvas and static PNG only.

The editor groups and searches the catalog and offers presets and family controls
for smooth/stepped/stacked lines, rose pies, graph/tree layouts and built-in symbols.
Financial, gauge and river data have paginated record tables; all other families use a paginated structured field/list editor with a guarded JSON mode. Financial tables preserve boxplot
outliers when categories change; use the full JSON tab to edit outliers or series structure.
Sankey links must form a DAG, and Sankey/chord links require explicit weights.
Sparse river data is zero-filled across observed dates and themes within the point budget.

`pie`/`donut` ignore `categories` ordering semantics per series; each series
maps names to values through `categories`. `map` geometry is GeoJSON supplied
inline or through `dataSource.geometry` (see sources).

### `options`

`height` (120..1600 px), `width` (160..4096 px), `currency` (ISO 4217 alpha-3),
`locale` (BCP-47-like tag), `decimals` (0..10), `palette` (up to 64 hex colors),
`orientation` (`vertical`|`horizontal`, bar only), `stacked`, `legend`
(`bottom`|`right`|`none`), `grid`, `labels`, `zoom`, `xTitle`, `yTitle`.

Additional family-specific options: `layout` (`none` or `circular`, graph),
`treeLayout` (`orthogonal` or `radial`, tree), built-in `symbol`
(pictorialBar/scatter/effectScatter), mutually exclusive `smooth` and `step`
(line/area), and `rose` (`radius` or `area`, pie/donut).

### `advanced` (allowlist)

Only these ECharts-tuning sections are accepted, each with a fixed field set:

- `grid`: `left`, `right`, `top`, `bottom`, `containLabel`
- `xAxis`, `yAxis`: `min`, `max`, `inverse`
- `legend`: `show`, `orient`
- `label`: `show`, `position` (`top`|`bottom`|`left`|`right`|`inside`)
- `dataZoom`: `start`, `end` (0..100 percent)
- `visualMap`: `min`, `max`

Anything outside this allowlist is rejected; raw ECharts options and functions
are never accepted.

## Data sources

`dataSource` is a bounded, local, room-scoped source. It is resolved on the
daemon at preview/export time; the browser never reads the files directly.

For natural hierarchical or network data, use
`{ "kind": "json-data", "path": "data/network.json", "pointer": "/network" }`.
The optional JSON Pointer selects the chart's complete `data` object.
This source mode does not accept table bindings, queries or separate geometry.

```jsonc
{
  "kind": "csv" | "json" | "markdown-table",
  "path": "data/revenue.csv",        // relative to the document; forward slashes,
                                     // no scheme, no leading "/", no empty segments
  "pointer": "/items",               // JSON only: JSON Pointer into the document
  "heading": "Quarterly",            // markdown-table: pick the table under a heading
  "tableIndex": 0,                   // markdown-table: or pick by index
  "bindings": { "categories": "month", "s.v": "value" },
  "query": { /* optional projection */ },
  "geometry": { "path": "geo/ch.json", "nameProperty": "name" }  // map only, required for map
}
```

- `path` may point at the referencing document itself (`"."` handling is used
  for same-document markdown tables) or another file in the same Cabinet room.
  In-room `../` segments resolve normally; escaping the room, symlinks and
  read-only mounts are rejected.
- `bindings` map spec roles to source columns: `categories`, `series`-scoped
  keys like `s.<name>.v`, `points` (`x`/`y`), `indicators`, `values`, `regions`,
  `nodes`. Values are column names or arrays of column names.
- `geometry` (map charts only) loads local GeoJSON; `nameProperty` selects the
  feature property that joins to `regions[].name`.
- `query` is a small declarative projection over the resolved table:
  `select` (columns), `filter` (up to 32 predicates, ops `eq`, `ne`, `lt`,
  `lte`, `gt`, `gte`, `in` (up to 1000 values), `isNull`), `groupBy`,
  `aggregates` (`sum`, `count`, `min`, `max`, `mean`), `sort`
  (`{column, direction, as}`), `limit` (1..50000 rows).

Sources are re-read each time a chart is resolved: previews, renders and
exports always reflect the saved file contents. There is no automatic or
background refresh; to pick up source changes, preview or export again.
Exports capture the resolved bytes into the snapshot, so a DOCX/PDF/bundle
never silently drifts after the sources change.

## Limits

| What | Limit |
| --- | --- |
| Chart spec JSON | 1 MiB |
| Chart file / `src` reference read | 1 MiB |
| Each local data source file | 5 MiB |
| Captured sources per export bundle | 50 MiB aggregate |
| Supplied document content (unsaved buffers) | 5 MiB |
| Series per chart | 32 |
| Data points | 20 000 |
| Treemap depth | 8 |
| GeoJSON | 5 MiB, 100 000 coordinates |
| Palette | 64 colors |
| Render size | 160..4096 px wide, 120..1600 px high |
| HTTP request body (charts routes) | 8 MiB |
| Render/export snapshot input | 4 MiB |

## Accessibility

`caption` is visible text rendered with the chart in documents and exports.
`altText` is embedded as image alt text in DOCX and HTML output. Write both.

## Snapshots

Resolving a chart produces a `ChartSnapshot`: the canonical input, the resolved
`chart`, the source list `{path, sha256}`, a content-addressed `id`, the engine
identity (`echarts` 6.1.0) and a `converterVersion`. Snapshots are what DOCX,
PDF and bundle exports embed, so output is reproducible and frozen. DOCX files
get a `cabinetCharts` custom XML part (merged on repeated inserts); PDF
composition chart nodes stay declarative spec data.

## Document exports

`POST /api/documents/export-markdown` (CLI: `cabinet-documents export-markdown`)
accepts `format` `docx`, `pdf`, `tex`, `html` or `markdown`:

- `docx`, `html`, `tex` render each chart to a static image (PNG in DOCX, SVG
  where supported) plus a frozen data snapshot.
- `markdown` produces a portable `.zip` bundle: the document under its original
  basename, `charts/` files, deduplicated `data/` captures, `assets/` images and
  a `cabinetCharts.json` manifest. `sourceMode` selects `references` (rewritten
  live references plus captured sources, default) or `snapshot` (inline frozen
  specs, no raw source files). `sourceMode` is only valid with `markdown`.
- `includeChartDataTables: true` (`--data-tables`) appends a static data table
  under each chart in HTML and DOCX output. This is how tables appear in
  offline HTML.
- All exports run inside the worker with bounded memory/time and produce cached
  artifacts (`exportArtifactKey`/`chartArtifactKey`).

### MyST conversion restrictions

DOCX/TeX/PDF export converts the page through MyST. Before conversion the user
body is preflighted (`server/documents/charts/myst-input.ts`) and rejects:

- fenced directives (`` ```{name} `` fences such as `include`, `literalinclude`,
  `raw`, `code-cell`, `eval-rst`, `embed`),
- MyST colon-fence directives (`:::name` / `:::{name}`) anywhere in text,
  blockquotes or lists,
- MyST role syntax (`{role}`inline``),
- MyST document configuration blocks,
- raw TeX in math with file/system or dynamic-evaluation capability:
  `\input`, `\include`, `\openin`, `\openout`, `\read`, `\write`, `\immediate`,
  `\special`, `\csname`, `\def`, `\gdef`, `\edef`, `\xdef`, `\let`,
  `\futurelet`, `\catcode`, `\usepackage`, `\documentclass`, `\directlua`,
  `\luaexec`, `\newread`, `\newwrite`, `\scantokens`, `\endlinechar`, and `^^`
  escape sequences. Comments are stripped before scanning.

Ordinary prose, headings, lists, tables, links, blockquotes, images, plain code
fences (including ` ```tex ` literal examples), `` ```echarts `` chart fences and
harmless math (`\frac`, `\sum`, `\sqrt`, …) all pass unchanged. Untrusted raw
HTML is limited to an allowlisted prose DOM; resource-bearing elements and SVG
are rejected or sanitized by `sanitizeChartSvg`.

### PDF output requires LaTeX

`format: "pdf"` renders TeX via MyST, then compiles with a locally installed
`xelatex` on `PATH`, invoked twice with
`-no-shell-escape -interaction=nonstopmode -halt-on-error`, `openin_any=p` /
`openout_any=p`, in the staged directory. Cabinet never runs `latexmk` or a
shell-escaped compile. **If `xelatex` is not installed, PDF export fails with a
clear "not installed" error; it is not faked or silently degraded.** `tex`
bundles and all non-PDF formats work without LaTeX.

## CLI

All chart workflows go through `cabinet-documents` (agents) or
`scripts/document-tool.ts` (dev). Run `cabinet-documents --help` for the full
flag list and placement JSON examples.

```sh
cabinet-documents charts catalog   # families, presets, examples, constraints (also GET /api/documents/charts/catalog and /schema)
cabinet-documents chart-create  --path FILE.chart.json --spec <json|@file>
cabinet-documents chart-update  --path FILE.chart.json --spec <json|@file> --base-revision REV
cabinet-documents chart-inspect --path TARGET
cabinet-documents chart-data    --path FILE.chart.json | --path DOCUMENT --spec <json|@file>
cabinet-documents chart-preview --path FILE.chart.json [--format svg|png] [--wait]
cabinet-documents chart-insert  --path DOCUMENT (--chart FILE.chart.json | --spec <json|@file>)
                                --base-revision REV --placement <json|@file> [--data-table]
cabinet-documents chart-export  --path FILE.chart.json --format svg|png [--dest FILE] [--wait]
cabinet-documents export-markdown --path DOCUMENT --format docx|pdf|tex|html|markdown
                                [--bundle] [--source-mode references|snapshot] [--data-tables] [--wait]
```

`chart-inspect` returns the current `revision` plus format-specific structure:
`spec` for chart files, `headings` (with slugs and ambiguity flags) and
`charts` (existing indexes) for markdown/MDX, `blocks` for DOCX, `nodes` for
`.pdf.source.json`. Insertion placements:

- markdown/MDX: `{kind:"heading",slug:"financial-summary"}` (inserts directly
  after that heading line; ambiguous or missing slugs fail without writing),
  `{kind:"chart",index:0,action:"before"|"after"|"replace"}`, `{kind:"end"}`
- DOCX: `{kind:"docx-block",id:"p12",side:"before"|"after"}`. IDs come from a
  fresh `chart-inspect`
- composition: `{kind:"composition",region:"body"|"header"|"footer",parentId?,index}`

Every mutation carries the caller's `baseRevision`; a `conflict` error means
re-inspect and retry. `--data-table` adds a static data table to DOCX inserts
(it is not supported for markdown insertion).

Underscore aliases map to the same commands: `create_chart`, `update_chart`,
`get_chart_data`, `render_chart_preview`, `insert_chart`, `export_chart`.

## Editor UI

`ChartEditor` (design + JSON tabs) is shared by the markdown/MDX chart dialog,
the PDF composition chart node editor and the docx host. With `assetActions`
enabled and a `documentPath`, it also offers:

- **Save as reusable asset**: validates the current draft, creates a
  `<name>.chart.json` sibling of the canonical document path, and applies a
  `{version:1, src:"./name.chart.json"}` reference in one transaction. Existing
  files are never silently overwritten.
- **Edit referenced asset**: opens the referenced `.chart.json` in a nested
  editor, saves through `charts/update` with the inspected revision. A revision
  conflict keeps the draft and offers an explicit Reload; cancel makes no
  change; a successful save refreshes the reference preview without rewriting
  the parent document.

## Agent guidance

These instructions are also embedded in the agent conversation prompt:

1. For charts, use Cabinet version-1 chart JSON, not raw ECharts options or executable JavaScript. Supported types are bar, line, area, pie, donut, scatter, radar, heatmap, treemap and map. Local CSV, JSON and Markdown-table sources must stay in the document's authorized Cabinet room.
2. Use `cabinet-documents chart-create`, `chart-update`, `chart-data`, `chart-preview`, `chart-insert` and `chart-export` for chart workflows. Run `cabinet-documents --help` for JSON shapes and placement examples; do not guess unsupported fields or source bindings.
3. Before inserting a chart, run `cabinet-documents chart-inspect --path <document>` and use its revision and an explicit placement selector. Before updating a reusable chart, inspect its current revision. Never bypass a conflict or silently insert at a different location.
4. Preview the validated chart and inspect its resolved data before finalizing. Use `caption` for the visible caption and `altText` for accessibility. Markdown/MDX references can stay live; DOCX and PDF contain frozen chart images and data snapshots, not executing chart code.
5. Verify the requested document export, not just the standalone preview. Use `cabinet-documents export-markdown` for Markdown/MDX exports and the existing PDF-composition publish workflow for composition sources. Report every created or changed path, any export warnings, and checks blocked by unavailable tools.
