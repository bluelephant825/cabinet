/**
 * Bundles the document artifacts that ship outside Next.js tracing:
 *   scripts/document-tool.ts       → dist/document-tool.mjs   (agent helper)
 *   scripts/browser-tool.ts        → dist/browser-tool.mjs    (agent helper)
 *   scripts/genoffice-tool.ts      → dist/genoffice-tool.mjs  (guarded upstream CLI launcher)
 *   server/documents/worker.ts     → dist/document-worker.mjs (doc engine worker)
 *
 * The helper is plain HTTP + path utils — no engines, no sqlite, no vendor
 * code. The worker DOES include the vendored engines, so the packages that
 * load real files from disk at runtime (wasm) stay EXTERNAL: they are staged
 * into a node_modules dir beside the bundle by electron:prep and resolve via
 * normal Node resolution.
 */
import { build as bundle } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { CHART_WORKER_EXTERNALS, stageChartRuntimeAssets } from "./chart-runtime-assets.mjs";
import { echartsGlShim } from "./echarts-gl-shim.mjs";

const projectRoot = process.cwd();
const distDir = path.join(projectRoot, "dist");

// Packages whose runtime assets must live on disk next to a resolvable
// node_modules — bundling their JS would orphan the wasm files they read.
const WORKER_EXTERNALS = [
  "takumi-pdf",
  "@takumi-rs/helpers",
  "@embedpdf/pdfium",
  "harfbuzzjs",
  ...CHART_WORKER_EXTERNALS,
];

const atAlias = {
  name: "at-alias",
  setup(b) {
    b.onResolve({ filter: /^@\// }, (args) => {
      const base = path.join(projectRoot, "src", args.path.slice(2));
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { path: candidate };
        }
      }
      return { path: `${base}.ts` };
    });
  },
};

const common = {
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  plugins: [atAlias],
  logLevel: "warning",
};

const chartGlRuntimeOut = process.env.CHART_GL_RUNTIME_OUT
  || (process.env.CHART_RUNTIME_OUT ? path.join(path.dirname(process.env.CHART_RUNTIME_OUT), "chart-gl-runtime.js") : path.join(distDir, "chart-gl-runtime.js"));
await bundle({
  ...common,
  entryPoints: [path.join(projectRoot, "scripts", "document-tool.ts")],
  outfile: process.env.DOCUMENT_TOOL_OUT || path.join(distDir, "document-tool.mjs"),
});
console.log(`[document-tool] bundled → ${process.env.DOCUMENT_TOOL_OUT || path.join(distDir, "document-tool.mjs")}`);

await bundle({
  ...common,
  entryPoints: [path.join(projectRoot, "scripts", "browser-tool.ts")],
  outfile: process.env.BROWSER_TOOL_OUT || path.join(distDir, "browser-tool.mjs"),
});
console.log(`[browser-tool] bundled → ${process.env.BROWSER_TOOL_OUT || path.join(distDir, "browser-tool.mjs")}`);

await bundle({
  ...common,
  entryPoints: [path.join(projectRoot, "scripts", "genoffice-tool.ts")],
  outfile: process.env.GENOFFICE_TOOL_OUT || path.join(distDir, "genoffice-tool.mjs"),
});
console.log(`[genoffice-tool] bundled → ${process.env.GENOFFICE_TOOL_OUT || path.join(distDir, "genoffice-tool.mjs")}`);

await bundle({
  ...common,
  entryPoints: [path.join(projectRoot, "server", "documents", "worker.ts")],
  outfile: process.env.DOCUMENT_WORKER_OUT || path.join(distDir, "document-worker.mjs"),
  external: WORKER_EXTERNALS,
  jsx: "automatic",
  banner: {
    // Bundled CJS deps emit require('fs'|'path'|…) calls; ESM has no require.
    js: "import { createRequire as __cabinet_cr } from 'node:module';\nconst require = __cabinet_cr(import.meta.url);",
  },
});
console.log(`[document-worker] bundled → ${process.env.DOCUMENT_WORKER_OUT || path.join(distDir, "document-worker.mjs")}`);

// Trusted chart hydration runtime for offline HTML exports — one browser
// IIFE per document, hashed into the exported CSP meta.
await bundle({
  ...common,
  platform: "browser",
  format: "iife",
  target: "es2020",
  entryPoints: [path.join(projectRoot, "src", "lib", "charts", "html-runtime.ts")],
  outfile: process.env.CHART_RUNTIME_OUT || path.join(distDir, "chart-runtime.js"),
});
console.log(`[chart-runtime] bundled → ${process.env.CHART_RUNTIME_OUT || path.join(distDir, "chart-runtime.js")}`);

await bundle({
  ...common,
  platform: "browser", format: "iife", target: "es2020",
  plugins: [atAlias, echartsGlShim(projectRoot)],
  entryPoints: [path.join(projectRoot, "src", "lib", "charts", "gl-runtime.ts")],
  outfile: chartGlRuntimeOut,
});
console.log(`[chart-gl-runtime] bundled → ${chartGlRuntimeOut}`);

const standaloneDir = path.join(projectRoot, ".next", "standalone");
if (!process.env.CHART_RUNTIME_OUT && fs.existsSync(path.join(standaloneDir, "server.js"))) {
  await stageChartRuntimeAssets(projectRoot, standaloneDir, undefined, chartGlRuntimeOut);
}
