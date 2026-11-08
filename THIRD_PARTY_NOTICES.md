# Third-Party Notices

Cabinet bundles or redistributes the following third-party software. Licenses
are reproduced in the referenced files inside the repository or the npm
packages themselves.

## Vendored sources (`src/vendor/`)

| Component | License | Source | License file |
| --- | --- | --- | --- |
| GenOffice (DOCX/PDF engines, viewers) | Apache-2.0 (includes NOTICE) | github.com/bluelephant825/genoffice (fork of genspark-ai/genoffice) | `src/vendor/genoffice/LICENSE`, `src/vendor/genoffice/NOTICE` |
| — Unicode Character Database data | Unicode license | embedded in `apps/pdf/src/shared/radicals.ts` | `src/vendor/genoffice/LICENSE-UNICODE.txt` |
| PDFCN (Takumi PDF component registry) | MIT | github.com/shadcn-labs/pdfcn @ `88ca522` | `src/vendor/pdfcn/LICENSE` |

GenOffice NOTICE text:

> GenOffice — Copyright 2026 Mainfunc, Inc. This product includes software
> developed at Mainfunc, Inc. Bundled fonts and their licenses are documented
> in `apps/docs/src/renderer/fonts/README.md`.

## Document runtime packages (shipped in packaged builds)

| Package | License | Role |
| --- | --- | --- |
| `takumi-pdf` | MIT OR Apache-2.0 | PDFCN renderer (wasm) |
| `@takumi-rs/helpers` | MIT | takumi helpers |
| `@embedpdf/pdfium` | MIT (bundles PDFium, BSD-style — see `LICENSE.pdfium` in the package) | PDF read/edit engine (wasm) |
| `@embedpdf/viewer-react` (+ `@embedpdf/*` viewer/engine packages) | Apache-2.0 | in-app PDF viewer and annotator (PDFium wasm emitted into `.next/static`, served by Next) |
| `@embedpdf/default-signature-fonts` | SIL Open Font License 1.1 | typed-signature fonts inside the EmbedPDF viewer |
| `harfbuzzjs` | MIT (HarfBuzz, ISC-style) | font subsetting (wasm) |
| `pdfjs-dist` (PDF.js) | Apache-2.0 | in-app PDF rendering |
| `pdf-lib` | MIT | PDF inspection in tests/tools |
| `jszip` | MIT OR GPL-3.0-or-later (MIT used) | DOCX container handling |
| `mystmd` | MIT | local Markdown-to-DOCX/TeX export CLI |
| `npm` (from the build's Node installation; currently 12.0.2) | Artistic-2.0 | real CLI required by MyST's Node/npm compatibility check; package licenses ship in `node_modules/npm` |

## Chart engine packages

| Package | License | Role |
| --- | --- | --- |
| `echarts` 6.1.0 | Apache-2.0 (includes NOTICE) | shared chart engine: interactive SVG, SSR SVG and PNG raster input |
| `zrender` 6.1.0 | BSD-3-Clause | ECharts rendering core, shipped as a required dependency of `echarts` |
| `echarts-gl` 2.1.0 | BSD-3-Clause (LICENSE file; package metadata declares MIT) | WebGL/3D chart families for the shared ECharts engine |
| `claygl` 1.3.0 | BSD-2-Clause | WebGL rendering core, shipped as a required dependency of `echarts-gl` |
| `@resvg/resvg-wasm` 2.6.2 | MPL-2.0 | worker-side SVG→PNG rasterizer (wasm) |
| `json5` 2.2.3 | MIT | restricted data-literal parsing for MDX chart props |
| `fast-xml-parser` 5.11.1 | MIT | chart SVG sanitizer; shared with the RSS reader runtime |

Apache ECharts NOTICE text:

> Apache ECharts
> Copyright 2017-2026 The Apache Software Foundation
>
> This product includes software developed at
> The Apache Software Foundation (https://www.apache.org/).

## Browser automation packages

| Package | License | Role |
| --- | --- | --- |
| AlohaJet v0.4.4 | Apache-2.0 | Optional browser actuator downloaded on explicit enablement; its `LICENSE` and `THIRD-PARTY-NOTICES` are retained beside the managed executable |
| `@modelcontextprotocol/sdk` | MIT | MCP client/server transport for Cabinet and AlohaJet browser tools |

## RSS reader packages

| Package | License | Role |
| --- | --- | --- |
| `feedsmith` 3.0.1 | MIT | RSS, Atom, RDF, JSON Feed parsing and OPML subscription exchange (github.com/macieklamberski/feedsmith) |
| `fast-xml-parser` 5.11.1 | MIT | FeedSmith XML parsing; shared with Cabinet's existing document runtime |
| `entities` 7.0.1 | BSD-2-Clause | FeedSmith entity decoding |

## Knowledge graph packages

| Package | License | Role |
| --- | --- | --- |
| `graphology` | MIT | graph data structure for the Wiki knowledge graph |
| `graphology-communities-louvain` | MIT | deterministic Louvain community detection |
| `graphology-types` | MIT | shared graphology typings |
| `graphology-layout-forceatlas2` | MIT | ForceAtlas2 layout for the Wiki graph viewer |
| `sigma` | MIT | WebGL renderer for the Wiki graph viewer |
| `@react-sigma/core` | MIT | React bindings for sigma (installed; viewer uses sigma directly) |

## Fonts

| Family | License | File |
| --- | --- | --- |
| Liberation Sans / Serif / Mono (Red Hat) | SIL Open Font License 1.1 | `resources/documents/pdf-fonts/LICENSE-OFL.txt` |
| Carlito (tyPoland) | OFL | same file |
| Noto Sans CJK (Adobe/Google) | OFL | same file |

## OCR helper

The Vision OCR helper source is vendored from GenOffice
(`src/vendor/genoffice/packages/pdf2docx/ocr-helper/`, Apache-2.0) and
compiled at packaging time by `npm run ocr:build`.
