# CLAUDE.md — Cabinet

## What is this project?

Cabinet is an AI-first self-hosted knowledge base and startup OS. All content lives as markdown files on disk. The web UI provides WYSIWYG editing, a collapsible tree sidebar, drag-and-drop page organization, structured AI runs for tasks/jobs/heartbeats, and interactive `WebTerminal` surfaces for direct CLI sessions.

**Core philosophy:** Humans define intent. Agents do the work. The knowledge base is the shared memory between both.

## Tech Stack

- **Framework:** Next.js 16 (App Router), TypeScript
- **UI:** Tailwind CSS + shadcn/ui (base-ui based, NOT Radix — no `asChild` prop)
- **Editor:** Tiptap (ProseMirror-based) with markdown roundtrip via HTML intermediate
- **State:** Zustand (tree-store, editor-store, ai-panel-store, task-store, app-store)
- **Fonts:** Inter (sans) + JetBrains Mono (code)
- **Icons:** Lucide (no emoji in system chrome)
- **Markdown:** gray-matter (frontmatter), unified/remark (MD→HTML), turndown (HTML→MD)
- **AI providers:** Claude Code, Codex CLI, Antigravity CLI, Cursor CLI, OpenCode, Copilot CLI, Grok CLI, Pi, and a generic CLI adapter — all driven through the shared adapter runtime in `src/lib/agents/`.

## Architecture

```
src/
  app/api/tree/              → GET tree structure from /data
  app/api/pages/[...path]/   → GET/PUT/POST/DELETE/PATCH pages
  app/api/upload/[...path]/  → POST file upload to page directory
  app/api/assets/[...path]/  → GET/PUT static file serving + raw file writes
  app/api/search/            → GET full-text search
  app/api/agents/conversations/ → Manual task/conversation creation + listing
  app/api/agents/providers/  → Provider, model, adapter metadata
  app/api/agents/tasks/      → Task board data
  app/api/agents/scheduler/  → Scheduler control/status
  app/api/agents/skills/     → Skill library: list/CRUD, import (github/skills.sh/local), bundle-into-cabinet, trust, scan, catalog
  app/api/git/               → Git log, diff, commit endpoints
  stores/                    → Zustand (tree, editor, ai-panel, task, app)
  components/sidebar/        → Tree navigation, drag-and-drop, context menu
  components/editor/         → Tiptap WYSIWYG + toolbar, website/PDF/CSV/office viewers
  components/editor/office/  → Editable document hosts plus read-only fallbacks
  components/ai-panel/       → Right-side AI chat panel
  components/tasks/          → Task board + task detail panel
  components/agents/         → Agents workspace + live/result conversation views
  components/jobs/           → Jobs manager UI
  components/terminal/       → xterm.js web terminal
  components/composer/       → Shared composer + task runtime picker (supports @page, @agent, @skill mentions)
  components/skills/         → Skill library, detail page, add dialog, picker, "Skills offered" transcript footer
  components/search/         → Cmd+K search dialog
  components/layout/         → App shell, header
  lib/storage/               → Filesystem ops (path-utils, page-io, tree-builder, task-io)
  lib/markdown/              → MD↔HTML conversion
  lib/git/                   → Git service (auto-commit, history, diff)
  lib/agents/                → Adapter runtime, conversation runner, personas, providers
  lib/agents/skills/         → Multi-origin skill loader, trust gating, sync (mount/symlink), discovery scan, lock file
  lib/jobs/                  → Job scheduler (node-cron)
server/
  cabinet-daemon.ts          → Unified daemon: structured adapter runs, PTY sessions, scheduler, event bus
  pty/                       → PTY session module: ansi, claude-lifecycle, manager, types
  browser/                   → Chromium sidecar: Chrome for Testing over CDP, extensions, /browser/* routes (docs/BROWSER.md)
data/                        → Content directory (KB pages, tasks, jobs)
```

## Key Rules

1. **No database** — everything is files on disk under `/data`
2. **Pages** are directories with `index.md` + assets, or standalone `.md` files. PDFs and CSVs are also first-class content types.
3. **Frontmatter** (YAML) stores metadata: title, created, modified, tags, icon, order
4. **Path traversal prevention** — all resolved paths must start with DATA_DIR
5. **shadcn/ui uses base-ui** (not Radix) — DialogTrigger, ContextMenuTrigger etc. do NOT have `asChild`
6. **Dark mode default** — theme toggle available, use `next-themes` with `attribute="class"`
7. **Auto-save** — debounced 500ms after last keystroke in editor-store
8. **AI runs use a mixed runtime model** — tasks/jobs/heartbeats default to structured adapters; terminal mode (PTY sessions) is a first-class alternative that runs inside the same daemon process via `server/pty/`. `WebTerminal` is the interactive surface for both.
9. **Terminal is a first-class runtime** — not deprecated, not an escape hatch. Terminal mode is user-selectable per task (Native / Terminal toggle in the composer) and is the direction for future terminal-native workflows (Cabinet-managed tmux-like sessions).
10. **Version restore** — users can restore any page to a previous git commit via the Version History panel
11. **Embedded apps** — dirs with `index.html` + no `index.md` render as iframes. Add `.app` marker for full-screen mode (sidebar + AI panel auto-collapse)
12. **Linked repos** — `.repo.yaml` in a data dir links it to a Git repo (local path + remote URL). Agents use this to read/search source code in context. See `data/CLAUDE.md` for full spec.
13. **Office documents** — `.docx`, `.xlsx`, `.pptx` and `.pdf` are editable through the document service (see "Documents (DOCX/XLSX/PPTX/PDF/PDFCN)" below); docx-preview, SheetJS, pptx-preview and a read-only EmbedPDF view remain read-only fallbacks when editing is unavailable. The PDF UI is EmbedPDF (`@embedpdf/viewer-react`, `pdf-embed-frame.tsx`) — view, annotate, forms, signatures, redaction and page edits saved as whole-document bytes via `PUT /api/documents/save` — with the GenOffice editor kept as an "Edit content" mode for text/image edits (`pdf-editor-frame.tsx`, switched by `pdf-frame.tsx`). `.xlsm` remains read-only. "Download" + "Reveal" actions remain in the viewer header. Legacy binary formats (`.doc`, `.xls`, `.ppt`) keep the Fallback viewer.
14. **Google Workspace pages** — a markdown page with a `google:` frontmatter key (`url`, optional `kind` / `embedUrl`) is rendered by `GoogleDocViewer` instead of the Tiptap editor. The iframe needs "Anyone with the link" or "Publish to Web" on Google's side. OAuth-based sync is not yet implemented.
15. **Skills** — Anthropic-format skill bundles (`SKILL.md` + frontmatter + optional `references/`/`scripts/`/`assets/`). Resolved across four origins with precedence: cabinet-scoped (`data/<cabinet>/.agents/skills/`) > cabinet-root (`<repo>/.agents/skills/`) > linked-repo > system (`~/.claude/skills/`, `~/.agents/skills/`) > legacy-home (`~/.cabinet/skills/`). Personas reference skills by key in `skills:` (persistent attachment) and `recommendedSkills:` (template defaults shown as preselected toggles in the new-agent flow). Trust gating evaluates each skill at mount time using auto-detected trust level × verified-publisher × author `trust-policy:` frontmatter; operator decisions persist in `.cabinet/skills-trust.json`. Compose `@skill-name` to attach a skill run-only without persisting to the persona. Plan: `docs/SKILLS_PLAN.md`.
16. **Registry templates come from the cabinets manifest** — the home carousel and the *Cabinets / AI teams, off the shelf* page (`registry-browser.tsx`) read from `https://raw.githubusercontent.com/cabinetai/cabinets/HEAD/manifest.json`, which is auto-built by the `build-manifest.yml` GitHub Action in the [`cabinets`](https://github.com/cabinetai/cabinets) registry on every push. The fetch is cached in-process for 10 minutes (`src/lib/registry/registry-manifest.ts`) and falls back to a small bundled list if offline. Cover images are fetched directly from `…/HEAD/<slug>/cover.jpg`. **Do not** hand-edit registry-manifest.ts to add new cabinets — add them to the registry repo and CI rebuilds the manifest.
17. **No em-dashes in user-facing copy.** Do not use `—` (em-dash, `&mdash;`, U+2014) in UI strings, onboarding/marketing copy, in-app docs, or anything a user reads. Use a period, comma, parentheses, or rewrite. Em-dashes in code comments, commit messages, and internal docs (like this file) are fine. This rule exists because em-dashes read as "AI-written" and we want copy that sounds human.
18. **Connect Knowledge (cloud & local sources)** — per-room knowledge sources live in `<room>/.agents/.config/knowledge-sources.json` (`src/lib/knowledge-sources/store.ts`), NOT a global table. Two surfaces: a per-room cloud **browser** section (`surface: "browser"`, served read-only through the `gdrive:`-prefixed serve/reveal routes) and **inline mounts** (`surface: "inline"`) — a symlink at `treePath` pointing at the provider's desktop-sync folder, recorded with `provider` + `policy`. The tree-builder marks inline mount nodes (`knowledgeProvider`/`knowledgePolicy`) by cross-referencing `getInlineSourceMap()` and propagates policy to descendants. **Read-only is enforced server-side:** `assertWritablePath()` returns 403 for any write *strictly under* a read-only inline mount — add this guard to any NEW file-mutation route (pages/assets/upload already have it). Providers come from `detectProvider()` in `src/lib/google-drive/detect-desktop.ts` (Google Drive, iCloud, OneDrive/SharePoint, Dropbox) reading the local desktop-sync mount, no OAuth. Native `.gdoc/.gsheet` shortcuts are parsed by `src/lib/google-drive/native-docs.ts` (used by the tree-builder + `readPage`) so they render via `GoogleDocViewer` (rule 14). Notion/Confluence are MCP connectors (Integrations Hub), not file sources. Registry: `src/lib/knowledge-sources/providers.ts`. Plan: `docs/CONNECT_KNOWLEDGE_PRD.md`.
19. **No sparkle decoration (✨ / lucide `Sparkles`).** Never add the `✨` emoji or a decorative `Sparkles` icon as "AI flair" (headings, success screens, banners, floating glyphs). It reads as AI-slop and is banned. Use a plain heading, a `Check`, or a relevant icon instead. The lucide `Sparkles` glyph stays ONLY where it's functional iconography the app already relies on: a user-selectable choice in the icon picker / room icons (`icon-catalog.ts`, `room-icons.tsx`), Claude's provider glyph (`provider-glyph.tsx`), or an existing feature tab icon. Do not introduce new decorative uses.
20. **Cabinet Browser is a real Chromium sidecar** — browse mode and browser extensions run in a daemon-managed Chrome for Testing instance driven over CDP (see `docs/BROWSER.md` for the full spec: engine routing, window sync, `/browser/*` API, `cabinet-browser` CLI). Three rules: **never re-add Chrome API shims to Electron** (`electron-chrome-extensions` and `browser-preload.cjs` were deliberately deleted); all extension work goes through `server/browser/` (`Extensions.loadUnpacked`, never manifest patching); the renderer only ever talks to `/api/browser`, never to the daemon or CDP directly. The renderer also never touches `window.CabinetDesktop` directly — all host-privileged calls go through the `CabinetHost` seam in `src/lib/host/` (electron/chromium/web adapters; see `docs/CHROMIUM_HOST.md`). A `CABINET_BROWSER_HOST_MODE` daemon flag exists for the forthcoming Chromium fork that hosts the shell UI in-window.

## AI Editing Behavior (CRITICAL)

When Cabinet starts an AI edit or task run:

1. **The request becomes a conversation** with `providerId`, `adapterType`, and optional adapter config such as model or effort.
2. **Detached runs** go through `/api/agents/conversations` → `conversation-runner` → `cabinet-daemon`.
3. **Structured adapters are the default** for detached Claude/Codex runs; terminal mode (PTY, named `*_legacy` in the adapter registry for historical reasons) is a first-class alternative surfaced by the composer's Native / Terminal toggle.
4. **Terminal-mode tasks render with `WebTerminal`** — xterm.js bound to the daemon's PTY WebSocket — instead of the structured TurnBlock transcript.
5. **Models should edit targeted files directly when useful** and reflect durable value in KB files, not only transcript text.
6. **If content gets corrupted** — users can restore from Version History (clock icon → select commit → Restore)

The AI panel supports `@` mentions — users type `@PageName` to attach pages as context, `@AgentName` to dispatch to another agent, or `@skill-name` to attach a skill for this run only (does NOT persist to the persona's `skills:` list). Mentioned pages' content is fetched and appended to the prompt; mentioned skills are merged with the persona's skills and trust-gated before mounting via `prepareSkillMount`.


## Commands

```bash
npm run dev          # Start Next.js dev server (default: localhost:4000, auto-bumps if busy)
npm run dev:daemon   # Start unified daemon (default: localhost:4100, auto-bumps if busy)
                     #   PTY sessions + structured adapters + scheduler + event bus, under tsx watch
npm run dev:all      # Start both servers
npm run debug:chrome # Launch Chrome with CDP on localhost:9222 for frontend debugging
npm run build        # Production build
npm run lint         # ESLint
npm run skills:sync  # Verify skills-lock.json against on-disk skill bundles (drift report)
```

## Frontend Debugging

Use `npm run debug:chrome` when you need a debuggable browser session. It launches Chrome or Chromium with `--remote-debugging-port=9222`, opens Cabinet at `http://localhost:4000` by default (override by passing a URL as the first argument), and prints the DevTools endpoints:

- `http://127.0.0.1:9222/json/version`
- `http://127.0.0.1:9222/json/list`

This makes it possible to attach over CDP and inspect real DOM, network, and screenshots instead of guessing at frontend state.

## Cabinetai CLI invariants

### Where the npx tools live

Both npm packages ship from this monorepo, not separate repos:

- **`cabinetai/`** — published as [`cabinetai`](https://www.npmjs.com/package/cabinetai). The full CLI: `create`, `run`, `update`, `doctor`, `import`, `list`, `uninstall`, `reset-config`. Built with esbuild from `cabinetai/src/`.
- **`cli/index.cjs`** — published as [`create-cabinet`](https://www.npmjs.com/package/create-cabinet). A thin wrapper that calls `cabinetai create <dir>` and then `cabinetai run` in the new subdir. Pinned to a matching `cabinetai` version via its `dependencies`.

### Safety rules (read before "fixing" anything in the bootstrap path)

1. **`cabinetai/src/lib/scaffold.ts::bootstrapCabinetAt()` refuses to scaffold a cabinet when the resolved target is `os.homedir()` or the filesystem root.** Exits 1 with a friendly message recommending an empty subdir or `--data-dir <empty-dir>`. Covers cwd fallthrough, `--data-dir ~`, and `CABINET_DATA_DIR=~`. See [#71](https://github.com/cabinetai/cabinet/pull/71) (closes [#59](https://github.com/cabinetai/cabinet/issues/59)).

2. **Do NOT "fix" this by relocating `CABINET_HOME`.** That approach was rejected in [#60](https://github.com/cabinetai/cabinet/pull/60) — read the close comment for the full reasoning. The historical ENOTDIR crash was a safety net; removing it without the guard lets `cabinetai run` from `~` silently scribble `.agents/`, `.jobs/`, `.cabinet-state/`, `index.md`, and a `.cabinet` manifest file directly into the user's home directory.

3. **`create-cabinet` (cli/index.cjs) is safe transitively** — `cabinetai create` always scaffolds into `cwd/<slug>` and errors on empty slug (so `.`, `..`, `~`, `$HOME` all bounce). The post-create `cabinetai run` then runs from the new subdir, never HOME. The guard in #71 is defense-in-depth.

4. **When fixing a crash anywhere in the bootstrap/install path, trace what happens *before* the crash.** If the crash is the only thing stopping a worse silent outcome (HOME pollution, data loss, unrecoverable state), fix the root cause upstream instead of removing the crash.

## Documents (DOCX/XLSX/PPTX/PDF/PDFCN)

### Architecture

```
Browser  → Next /api/documents/[...op] → daemon /documents/* (server/documents/http.ts)
         → DocumentService (service.ts: sessions, jobs, revisions, recovery, pdf-composition)
         → DocumentBroker (broker.ts: per-path mutex, worker pool, job registry)
         → worker child process (worker.ts → worker-ops.ts)
             → vendored engines: src/vendor/genoffice/** (docx/xlsx/pdf/pdf2docx), src/vendor/pdfcn/** + takumi-pdf
Electron frame → document bridge (documents-frame-bridge) → same service
Agents → `cabinet-documents` CLI (scripts/document-tool.ts → shim in <data-parent>/.cabinet-state/bin/)
```

### Invariants

- Every write goes `authorizeDocumentPath` → per-path lock → `commitBytes` (atomic temp+rename, `expectedRevision` conflict check, signature checks; XLSX additionally uses the gateway's entry-preserving sidecar save; PPTX uses element-level text patches and archive notes surgery; `.pdf.source.json` uses `signatureCheck:"json"`).
- Engines run ONLY inside the worker process — never in the Next app or daemon in-process.
- Agent format ownership is enforced twice: prompt/skill guidance and the guarded `genoffice` launcher. `cabinet-documents` owns DOCX/PDF/PDFCN/Markdown writes; `genoffice` is limited to XLSX/PPTX, render/merge, and read-only DOCX checks, with `GENOFFICE_ALLOWED_ROOTS` pinned to the active Cabinet.
- Client code may not import `src/vendor/genoffice/**` or `src/vendor/pdfcn/**` (lint-enforced; allowed only in `server/documents/pdf-generation.tsx`, `worker-ops.ts`, tests).
- `.pdf.source.json` compositions are data-only: validated against `pdf-component-catalog.ts` (`validateComposition`); node types map through a fixed registry — never dynamic import by user string.
- The composer preview is always the REAL worker-rendered PDF (never a React approximation).
- Conversion targets: `convert` accepts `target` `docx` (PDF only) or `md`/`mdx` (PDF and DOCX). Markdown outputs commit through `commitBytes` with `signatureCheck:"utf8"` (valid UTF-8, no NUL).
- Markdown conversions extract images into a sibling `<stem>-assets/` folder referenced as `./<stem>-assets/<file>`; the folder is picked collision-free together with the document name (`<stem>-1`, …).
- `.mdx` output is CommonMark/GFM plus exactly one Cabinet component: `<Callout>…</Callout>` for textboxes/card regions (`.md` uses blockquotes instead).
- Generated pages carry a `source:` frontmatter key pointing at the source document's virtual path; `createdPaths`/`assetsVirtualPath` in the job result list every file written.
- Charts are portable version-1 chart JSON (`src/lib/charts/`), resolved and rendered by `server/documents/charts/` (ECharts SSR in the worker only). Reusable assets are `.chart.json` files; ```` ```echarts ```` fences (`.md`) and `<Chart/>` tags (`.mdx`) embed them; insertion goes through `charts/inspect` + `charts/insert` with revision-checked placements. See `docs/CHARTS.md`.

### Runtime asset inventory

| Asset | Dev path | Standalone/Electron path | Resolver |
| --- | --- | --- | --- |
| PDFium wasm | `node_modules/@embedpdf/pdfium/pdfium.wasm` | `<standalone>/node_modules/@embedpdf/pdfium/` | `wasm-path.ts` (createRequire → `process.resourcesPath`/`CABINET_WASM_DIR` fallback) |
| HarfBuzz subset wasm | `node_modules/harfbuzzjs/hb-subset.wasm` | `<standalone>/node_modules/harfbuzzjs/` | same |
| Takumi wasm | `node_modules/takumi-pdf/pkg/` | `<standalone>/node_modules/takumi-pdf/` | package `bundlers/node.mjs` (fs read) |
| Chart rasterizer | `node_modules/@resvg/resvg-wasm/` | `<standalone>/node_modules/@resvg/resvg-wasm/` | package resolution from the document worker |
| Offline chart runtime | `dist/chart-runtime.js` | `<standalone>/documents/charts/chart-runtime.js` | `docResourceDir("charts")` |
| MyST and npm CLI | installed `mystmd` and Node's npm package | `<standalone>/node_modules/{mystmd,npm}/`, `bin/npm` | local CLI with controlled offline PATH; no runtime install |
| PDF.js worker/cmaps/fonts/wasm | `public/document-editor/pdfjs/` (postinstall copy) | `<standalone>/public/...` | static assets, served by Next |
| EmbedPDF wasm + workers | emitted by Next/Turbopack into `.next/static` at build | `<standalone>/.next/static/...` | bundler asset pipeline (`@embedpdf/viewer-react`), served by Next |
| DOCX editor fonts | `public/document-editor/fonts/` | `<standalone>/public/...` | static assets |
| PDF generation fonts | `resources/documents/pdf-fonts/` | `<standalone>/documents/pdf-fonts/` | `server/documents/resource-paths.ts` |
| OCR helpers | `resources/documents/ocr/<plat>-<arch>/` | `<standalone>/documents/ocr/`; on macOS Electron extracted to `userData/documents-ocr/` | `CABINET_OCR_HELPER_DIR` → `docResourceDir("ocr")` |
| XLSX sidecar | generated `resources/documents/xlsx/<plat>-<arch>/xlsx-sidecar[.exe]` | `<standalone>/documents/xlsx/` | `CABINET_XLSX_SIDECAR` → `docResourceDir("xlsx")`; built by `build-xlsx-sidecar.mjs` |
| Worker bundle | `server/documents/worker.ts` (tsx) | `server/document-worker.mjs` (esbuild) | `workerEntry()`: `CABINET_DOC_WORKER_ENTRY` → sibling → `.ts` |
| `cabinet-documents` helper | `dist/document-tool.mjs` / tsx source | `server/document-tool.mjs` | `tool-shim.ts` `documentToolArgv()` |

### Env vars

`CABINET_DOC_WORKERS` (pool size, default 2) · `CABINET_DOC_MAX_BYTES` · `CABINET_DOC_RECOVERY_MAX_MB` · `CABINET_XLSX_SIDECAR` (native helper override) · `CABINET_XLSX_SIDECAR_PREBUILT` (cross-package staging input) · `CABINET_XLSX_UNIVERSAL=1` (macOS dual-target + lipo build) · `CABINET_GENOFFICE_PREBUILT` (CLI Resources/cli/cjs staging input) · `CABINET_GENOFFICE_CLI` (guarded launcher runtime override) · `CABINET_GENOFFICE_TOOL` (Cabinet wrapper bundle override) · `CABINET_BUNDLED_SKILLS_DIR` (packaged skill root override) · `CABINET_OCR_PROVIDER` (`auto|none|fake|vision-macos|windows`) · `CABINET_OCR_HELPER_DIR` · `CABINET_OCR_TIMEOUT_MS` · `CABINET_DOC_RESOURCES_DIR` (parent of `pdf-fonts/`/`ocr/`/`documents` resource tree) · `CABINET_WASM_DIR` (parent of `wasm/` — fallback only; staged node_modules normally wins) · `CABINET_DOC_WORKER_ENTRY` (bundled worker path) · `CABINET_DOC_TEST_OPS` (`1` enables `__crash`/failure-injection ops — never set in production) · `CABINET_DOCUMENT_TOOL` (helper bundle override).

### Verification

- Unit: `test/documents-*.test.ts`, `test/pdf-composition.test.ts`, `test/pdf-generation.test.ts`, `test/pdf-composer-store.test.ts`, `test/document-tool.test.ts`, `test/charts-*.test.ts` (charts, insertion, bundle, export), gates `test/documents-gate.test.ts` + `test/pdf-generation-gate.test.ts`.
- E2E: `e2e/documents{,-xlsx,-pdf,-convert,-agent}.spec.ts`, `e2e/pdf-composition.spec.ts` (Playwright, `next start` — needs a production build).
- `npm run test:bundle` — boots the standalone bundle, then re-boots an isolated copy with no repo `node_modules` and drives inspect/patch/convert/pdf-render/ocr through `document-tool.mjs`.
- Chart browser smoke: `tsx scripts/test-charts-browser.ts` uses the daemon-owned Chromium/AlohaJet APIs, with installed binaries supplied through `CABINET_CHROMIUM_PATH` and `CABINET_ALOHAJET_PATH`. It creates isolated Cabinet data and a browser profile; do not substitute a second browser or expose a debug port.
- `node scripts/vendor-provenance.mjs --check` — both vendor trees.
- `npm run ocr:build` — rebuilds platform OCR helpers into `resources/documents/ocr/`.
- `npm run electron:package` + `npm run test:electron:macos` — packaged-app smoke incl. document assets.

### Updating vendored trees

1. Bump the pinned commit in `scripts/vendor-provenance.config.mjs`, copy files from the upstream checkout at that commit.
2. Apply any local adaptations (kept minimal — e.g. `@/`→`@/vendor/pdfcn/` rewrites, AsyncLocalStorage theme state) and mark them `adapted` in the provenance entry.
3. `node scripts/vendor-provenance.mjs --check` must pass; record the upstream commit + adaptation notes in `PROVENANCE.json`.

## LLM Wiki

The LLM Wiki (`src/lib/llm-wiki/`, daemon workflow in `server/ingestion/wiki-workflow.ts`) turns imported note folders into a `wiki/` knowledge base. It runs in two stages per queue job:

1. **Checked source summary** — normalize → immutable `raw/` capture → `SourceSummaryPlanner` produces a quote-grounded summary page at `wiki/sources/<slug>.md` through `PlanningWikiCompiler` + `WikiPublicationStore` (restricted inference only, `inferenceOnly` adapters).
2. **Agent pass (`linking` stage)** — `WikiAgentRunner` (`server/ingestion/wiki-agent.ts`) runs the selected Cabinet persona through its normal tool-enabled adapter inside `wiki/`, following `wiki/SCHEMA.md` (bootstrapped from `wiki-schema-template.ts`). Enforcement: raw restored, outside-`wiki/` report-only, allowed areas only, executable Markdown rejected via `validateWikiMarkdown`, protected source-summary frontmatter/sections reverted, frontmatter repaired, `index.md` regenerated deterministically, `log.md` appended, inventory hashes refreshed, then `commitWikiPublication`. Warnings persist to `operations/<jobId>.json` and surface in status.

Queue: `IngestionOperation` includes `consolidate`/`lint` (no source, route `linking → complete`); whole-wiki actions `consolidate`, `lint`, `reprocess-all` live on the workflow action handler. A drained batch auto-enqueues `consolidate` via the `batch-pending.json` marker.

Knowledge graph (`src/lib/llm-wiki/graph/`, builder `server/ingestion/wiki-graph.ts`): `wiki/graph.json` is a Cabinet-maintained projection of the Wiki (pages, sources, topics, claims; every edge carries `provenance`, `extractor`, `confidence`, optional evidence). It is rebuilt after every agent pass, restored if the agent touches it, committed with publications, served by `GET /api/llm-wiki/graph?path=` and rendered by `src/components/wiki/knowledge-graph-viewer.tsx` (Sigma.js, client-only). Explicit edges always win over inferred ones; a graph that fails `validateWikiGraph` is never written. Inferred entities/claims/edges come only from `graph/analyze.ts` (quote-validated, ids recomputed by Cabinet, per-page cache under `.cabinet-state/llm-wiki/graph/analysis/`) via the `graph` queue operation. Phase docs: `docs/LLM_WIKI_PHASE_*.md` (latest: 31).

## Progress Tracking

After every change you make to this project, append an entry to `PROGRESS.md` using this format:

```
[YYYY-MM-DD] Brief description of what changed in 1-3 sentences.
```

This is mandatory. Do not skip it. The PROGRESS.md file is the changelog for this project.
