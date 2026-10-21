#!/usr/bin/env node
/**
 * End-to-end boot smoke test for `cabinetai run`.
 *
 * Unlike test-zero-install.mjs (which stubs server.js and only exercises the
 * download → extract → validate plumbing), this test boots the REAL built
 * bundle the way `npx cabinetai run` does, and asserts the app and daemon
 * actually come up and serve health.
 *
 * Prerequisite: a runnable bundle must already exist at .next/standalone.
 *   npm run build && npm run electron:prep
 *
 * What this tests:
 *   - `cabinetai run` resolves/bootstraps a cabinet dir
 *   - ensureApp() short-circuits on an already-installed runtime (no download)
 *   - the standalone Next server boots and serves GET /api/health → 200
 *   - the daemon boots and serves GET /health → 200
 *   - the native-module / bundled-node ABI contract holds (better-sqlite3,
 *     node-pty) — the exact thing the stub test cannot catch
 *
 * Isolation: installs the bundle as version v0.0.0-bundle-test under the real
 * CABINET_HOME (~/.cabinet) via a symlink to .next/standalone (never copies,
 * never touches the build output), uses a throwaway temp cabinet data dir, and
 * picks free ports. Everything is cleaned up on exit.
 *
 * Usage:
 *   node scripts/test-bundle.mjs
 */

import fs from "fs";
import os from "os";
import net from "net";
import path from "path";
import { execFileSync, spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { runChecks } from "./smoke-checks.mjs";
import JSZip from "jszip";
import * as XLSX from "xlsx";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CABINETAI_DIR = path.join(ROOT, "cabinetai");
const STANDALONE = process.env.CABINET_TEST_STANDALONE_DIR?.trim()
  ? path.resolve(process.env.CABINET_TEST_STANDALONE_DIR.trim())
  : path.join(ROOT, ".next", "standalone");

const TEST_VERSION = "0.0.0-bundletest";
const APP_DIR = path.join(os.homedir(), ".cabinet", "app", `v${TEST_VERSION}`);
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-bundle-test-"));
let nativeTypstAvailable = false;
try {
  execFileSync("typst", ["--version"], { stdio: "ignore" });
  nativeTypstAvailable = true;
} catch {}

let child = null;
let isoDaemon = null;
let isoNext = null;
let isoDir = null;
let cleanedUp = false;
let childOutput = "";

// ─── helpers ─────────────────────────────────────────────────────────────────

function step(msg) { console.log(`\n\x1b[36m▶ ${msg}\x1b[0m`); }
function ok(msg)   { console.log(`\x1b[32m✓ ${msg}\x1b[0m`); }
function info(msg) { console.log(`\x1b[90m  ${msg}\x1b[0m`); }

function removeAppDir() {
  // APP_DIR is our symlink to the build output — unlink the LINK, never recurse
  // into the target (that would delete .next/standalone).
  try {
    const st = fs.lstatSync(APP_DIR);
    if (st.isSymbolicLink()) fs.unlinkSync(APP_DIR);
    else fs.rmSync(APP_DIR, { recursive: true, force: true });
  } catch {
    // not present — fine
  }
}

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  if (child && child.pid) {
    // child is a detached group leader; signal the whole group so the app and
    // daemon it spawned die too.
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  if (isoDaemon && isoDaemon.pid) {
    try { process.kill(-isoDaemon.pid, "SIGTERM"); } catch {}
    try { process.kill(-isoDaemon.pid, "SIGKILL"); } catch {}
  }
  if (isoNext && isoNext.pid) {
    try { process.kill(-isoNext.pid, "SIGTERM"); } catch {}
    try { process.kill(-isoNext.pid, "SIGKILL"); } catch {}
  }
  removeAppDir();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  if (isoDir) fs.rmSync(isoDir, { recursive: true, force: true });
}

function fail(msg) {
  console.error(`\n\x1b[31m✗ FAIL: ${msg}\x1b[0m`);
  if (childOutput) {
    if (/NODE_MODULE_VERSION/.test(childOutput)) {
      console.error(
        "\x1b[33m  Hint: native-module ABI mismatch. The bundled bin/node and the\n" +
        "  traced better-sqlite3/node-pty were built against different Node\n" +
        "  versions. Rebuild with a single Node: `npm rebuild better-sqlite3`\n" +
        "  then re-run `npm run build && npm run electron:prep`.\x1b[0m"
      );
    }
    console.error("\x1b[90m─── last of `cabinetai run` output ───\x1b[0m");
    console.error(childOutput.slice(-4000));
  }
  cleanup();
  process.exit(1);
}

process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("SIGTERM", () => { cleanup(); process.exit(143); });

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

/** One-page PDF with real text — no external fixture needed. */
async function makePdfBytes(text) {
  // Minimal hand-rolled PDF: one page, Helvetica text.
  const escaped = text.replace(/[()\\]/g, "\\$&");
  const stream = `BT /F1 16 Tf 60 740 Td (${escaped}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

async function makePptxBytes(text) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`);
  zip.file("ppt/presentation.xml", `<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`);
  zip.file("ppt/slides/slide1.xml", `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Text 1"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="5486400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${text}</a:t></a:r><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

async function pollHealth(url, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (cleanedUp) return null; // child died — stop polling
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return r.status;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

// ─── 1. Require a runnable bundle ─────────────────────────────────────────────

step("Checking for a built bundle at .next/standalone...");

const REQUIRED = [
  "server.js",
  path.join("server", "cabinet-daemon.cjs"),
  path.join("server", "genoffice-tool.mjs"),
  path.join("skills", "genoffice", "SKILL.md"),
  path.join("documents", "genoffice", "cli", "genoffice.cjs"),
  path.join(".next", "static"),
  path.join(".native", "node-pty", "package.json"),
];
const missing = REQUIRED.filter((f) => !fs.existsSync(path.join(STANDALONE, f)));
if (!fs.existsSync(STANDALONE) || missing.length > 0) {
  fail(
    `No runnable bundle (missing: ${missing.join(", ") || ".next/standalone"}).\n` +
    "  Build one first:  npm run build && npm run electron:prep"
  );
}
ok("Found server.js, daemon, .next/static, and bundled node-pty");

// ─── 2. Stage as an installed version so ensureApp() skips the download ───────

step(`Staging bundle as installed v${TEST_VERSION} (symlink → .next/standalone)...`);
removeAppDir();
fs.mkdirSync(path.dirname(APP_DIR), { recursive: true });
fs.symlinkSync(STANDALONE, APP_DIR, "dir");
ok(`Linked ${APP_DIR}`);

// ─── 3. Boot via `cabinetai run` (the real npx entrypoint) ────────────────────

const appPort = await freePort();
const daemonPort = await freePort();

step(`Booting \`cabinetai run\` (app:${appPort}, daemon:${daemonPort})...`);

const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
if (!fs.existsSync(tsx)) fail(`tsx not found at ${tsx} — run npm ci first`);

child = spawn(
  tsx,
  [
    path.join(CABINETAI_DIR, "src", "index.ts"),
    "run",
    "--app-version", TEST_VERSION,
    "--no-open",
    "--data-dir", DATA_DIR,
  ],
  {
    cwd: ROOT,
    detached: true, // own process group → we can kill app+daemon together
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      CABINET_APP_PORT: String(appPort),
      CABINET_DAEMON_PORT: String(daemonPort),
    },
  }
);
child.stdout.on("data", (d) => { childOutput += d; });
child.stderr.on("data", (d) => { childOutput += d; });
child.on("exit", (code) => {
  // `cabinetai run` only exits when one of its children dies. If that happens
  // before we observed health, the boot failed.
  if (!cleanedUp) fail(`\`cabinetai run\` exited early (code ${code}) before becoming healthy`);
});

// ─── 4. Assert health ─────────────────────────────────────────────────────────

step("Waiting for the app server to become healthy...");
const appStatus = await pollHealth(`http://127.0.0.1:${appPort}/api/health`, 90_000);
if (appStatus !== 200) fail(`app GET /api/health never returned 200 (got ${appStatus ?? "no response"})`);
ok("app GET /api/health → 200");

step("Waiting for the daemon to become healthy...");
const daemonStatus = await pollHealth(`http://127.0.0.1:${daemonPort}/health`, 30_000);
if (daemonStatus !== 200) fail(`daemon GET /health never returned 200 (got ${daemonStatus ?? "no response"})`);
ok("daemon GET /health → 200");

// ─── 5. Sanity: the app serves real HTML ──────────────────────────────────────

step("Verifying the app serves HTML...");
try {
  const html = await (await fetch(`http://127.0.0.1:${appPort}/`, { signal: AbortSignal.timeout(5000) })).text();
  if (/<title>/i.test(html)) ok("app serves an HTML document");
  else info("app responded but no <title> seen (continuing)");
} catch {
  info("could not fetch / for HTML check (continuing — health already passed)");
}

// ─── 6. Journey checks against the live pair ──────────────────────────────────

try {
  await runChecks({
    appUrl: `http://127.0.0.1:${appPort}`,
    daemonUrl: `http://127.0.0.1:${daemonPort}`,
  });
} catch (err) {
  fail(`journey check failed: ${err.message}`);
}

// ─── 7. Documents phase: prove the bundle is self-contained ──────────────────
//
// The symlinked install above can still resolve the REPO's node_modules
// (Node walks up to the project root). To prove the document engines work
// with zero repo dependencies we copy the standalone tree into a temp dir
// that has no node_modules ancestor, boot the bundled daemon from it, and
// drive every engine through server/document-tool.mjs: docx inspect, pdf
// inspect + patch (pdfium + harfbuzz wasm), pdf→docx convert, pdfcn render
// (takumi wasm + staged fonts), and OCR capability probing.

step("Staging an isolated copy of the bundle (no repo node_modules ancestor)...");

isoDir = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-doc-iso-"));
const ISO_DIR = isoDir;
const ISO_APP = path.join(ISO_DIR, "app");
const ISO_DATA = path.join(ISO_DIR, "data");
fs.cpSync(STANDALONE, ISO_APP, { recursive: true, verbatimSymlinks: true });
fs.mkdirSync(path.join(ISO_DATA, "Cabinet"), { recursive: true });

const DOC_REQUIRED = [
  path.join("server", "cabinet-daemon.cjs"),
  path.join("server", "document-worker.mjs"),
  path.join("server", "document-tool.mjs"),
  path.join("server", "browser-tool.mjs"),
  path.join("documents", "pdf-fonts", "LiberationSans-Regular.ttf"),
  path.join(
    "documents",
    "xlsx",
    `${process.platform}-${process.arch}`,
    process.platform === "win32" ? "xlsx-sidecar.exe" : "xlsx-sidecar",
  ),
  path.join("node_modules", "takumi-pdf", "pkg", "takumi_pdf_wasm_bg.wasm"),
  path.join("node_modules", "@embedpdf", "pdfium", "dist", "pdfium.wasm"),
  path.join("node_modules", "harfbuzzjs", "hb-subset.wasm"),
  path.join("node_modules", "@resvg", "resvg-wasm", "index_bg.wasm"),
  path.join("node_modules", "mystmd", "dist", "myst.cjs"),
  path.join("documents", "charts", "chart-runtime.js"),
  "THIRD_PARTY_NOTICES.md",
];
const docMissing = DOC_REQUIRED.filter((f) => !fs.existsSync(path.join(ISO_APP, f)));
if (docMissing.length > 0) {
  fail(`isolated bundle is missing document assets: ${docMissing.join(", ")}`);
}
ok("document assets staged: worker bundle, fonts, pdfium/harfbuzz/takumi wasm, notices");

const isoNode = fs.existsSync(path.join(ISO_APP, "bin", "node"))
  ? path.join(ISO_APP, "bin", "node")
  : process.execPath;
step("Verifying isolated HTML rendering dependencies...");
try {
  const result = execFileSync(isoNode, ["-e", "const { JSDOM } = require('jsdom'); process.stdout.write(new JSDOM('<p>ready</p>').window.document.querySelector('p').textContent)"], {
    cwd: ISO_APP,
    env: { ...process.env, NODE_PATH: "" },
    encoding: "utf8",
  });
  if (result !== "ready") fail(`unexpected jsdom output: ${result}`);
} catch (error) {
  fail(`isolated jsdom cannot render HTML: ${error.message}`);
}
ok("isolated jsdom renders HTML");
const isoDaemonPort = await freePort();

step(`Booting the isolated daemon (daemon:${isoDaemonPort})...`);
isoDaemon = spawn(
  isoNode,
  [path.join(ISO_APP, "server", "cabinet-daemon.cjs")],
  {
    cwd: ISO_APP,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: os.homedir(),
      NODE_ENV: "production",
      NODE_PATH: path.join(ISO_APP, ".native"),
      CABINET_DATA_DIR: ISO_DATA,
      CABINET_DAEMON_PORT: String(isoDaemonPort),
      CABINET_DAEMON_URL: `http://127.0.0.1:${isoDaemonPort}`,
      CABINET_PUBLIC_DAEMON_ORIGIN: `ws://127.0.0.1:${isoDaemonPort}`,
    },
  }
);
let isoDaemonOut = "";
isoDaemon.stdout.on("data", (d) => { isoDaemonOut += d; });
isoDaemon.stderr.on("data", (d) => { isoDaemonOut += d; });

const isoHealth = await pollHealth(`http://127.0.0.1:${isoDaemonPort}/health`, 30_000);
if (isoHealth !== 200) {
  console.error(isoDaemonOut.slice(-3000));
  fail(`isolated daemon never became healthy (got ${isoHealth ?? "no response"})`);
}
ok("isolated daemon healthy");

const isoAppPort = await freePort();
step(`Booting the isolated Next server (app:${isoAppPort})...`);
isoNext = spawn(isoNode, [path.join(ISO_APP, "server.js")], {
  cwd: ISO_APP,
  detached: true,
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    NODE_ENV: "production",
    NODE_PATH: "",
    PORT: String(isoAppPort),
    CABINET_APP_PORT: String(isoAppPort),
    CABINET_DATA_DIR: ISO_DATA,
    CABINET_DAEMON_PORT: String(isoDaemonPort),
  },
});
let isoNextOut = "";
isoNext.stdout.on("data", (d) => { isoNextOut += d; });
isoNext.stderr.on("data", (d) => { isoNextOut += d; });
if (await pollHealth(`http://127.0.0.1:${isoAppPort}/api/health`, 60_000) !== 200) {
  fail(`isolated Next server failed to boot: ${isoNextOut.slice(-2000)}`);
}
// Seed fixtures inside the isolated cabinet root.
const ISO_CABINET = path.join(ISO_DATA, "Cabinet");
for (const [extension, content] of Object.entries({
  html: "<p>Bundle isolated smoke</p>",
  ipynb: JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }),
  tex: "\\documentclass{article}\\begin{document}Smoke\\end{document}",
  typ: "= Bundle isolated smoke",
})) {
  fs.writeFileSync(path.join(ISO_CABINET, `smoke.${extension}`), content);
}
fs.writeFileSync(path.join(ISO_CABINET, "smoke.pdf"), await makePdfBytes("Bundle isolated smoke"));
fs.writeFileSync(path.join(ISO_CABINET, "smoke.pptx"), await makePptxBytes("Bundle PPTX smoke"));
const smokeWorkbook = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(
  smokeWorkbook,
  XLSX.utils.aoa_to_sheet([["Bundle XLSX smoke"], [42]]),
  "Sheet1",
);
fs.writeFileSync(
  path.join(ISO_CABINET, "smoke.xlsx"),
  XLSX.write(smokeWorkbook, { type: "buffer", bookType: "xlsx" }),
);
fs.writeFileSync(
  path.join(ISO_CABINET, "genoffice-cells.json"),
  JSON.stringify([{ cell: "A2", value: "GenOffice guarded edit" }]),
);
for (const extension of ["html", "ipynb", "tex", "typ", "pdf", "docx", "xlsx", "pptx"]) {
  const route = `http://127.0.0.1:${isoAppPort}/room/Cabinet/smoke.${extension}`;
  const response = await fetch(route, { signal: AbortSignal.timeout(15_000) });
  if (response.status !== 200) {
    fail(`isolated viewer ${extension} returned ${response.status}: ${isoNextOut.slice(-2000)}`);
  }
}
ok("isolated HTML, notebook, LaTeX, Typst, PDF and DOCX viewer routes → 200");
if (nativeTypstAvailable) {
  step("Verifying the isolated Typst compile API produces a PDF...");
  const typstResponse = await fetch(
    `http://127.0.0.1:${isoAppPort}/api/export/typst/compile`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: "#set page(width: 100pt, height: 100pt)\nBundle isolated smoke",
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (typstResponse.status !== 200) {
    fail(`isolated Typst compile returned ${typstResponse.status}: ${await typstResponse.text()}`);
  }
  const typstPdf = Buffer.from(await typstResponse.arrayBuffer());
  if (typstPdf.subarray(0, 4).toString() !== "%PDF") {
    fail("isolated Typst compile returned a non-PDF response");
  }
  ok("isolated Typst compile API → PDF bytes");
} else {
  info("native Typst CLI not found; skipping compile API check");
}
for (const extension of ["html", "ipynb", "tex", "typ", "pdf"]) {
  const response = await fetch(`http://127.0.0.1:${isoAppPort}/api/assets/smoke.${extension}`);
  if (response.status !== 200) fail(`isolated ${extension} asset returned ${response.status}`);
}
const pdfOpen = await fetch(`http://127.0.0.1:${isoAppPort}/api/documents/open`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ virtualPath: "smoke.pdf" }),
});
if (pdfOpen.status !== 200) fail(`isolated PDF open returned ${pdfOpen.status}: ${await pdfOpen.text()}`);
ok("isolated HTML, notebook, LaTeX, Typst and PDF assets + PDF editor open → 200");

function genofficeTool(args, label, expectedStatus = 0) {
  const r = spawnSync(
    isoNode,
    [path.join(ISO_APP, "server", "genoffice-tool.mjs"), ...args],
    {
      encoding: "utf8",
      timeout: 120_000,
      cwd: ISO_CABINET,
      env: {
        ...process.env,
        HOME: os.homedir(),
        CABINET_DATA_DIR: ISO_DATA,
        CABINET_DOC_RESOURCES_DIR: path.join(ISO_APP, "documents"),
      },
    },
  );
  if (r.status !== expectedStatus) {
    fail(`genoffice ${label} returned ${r.status}:\n${r.stdout}\n${r.stderr}`);
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    fail(`genoffice ${label} did not return JSON:\n${r.stdout.slice(0, 800)}`);
  }
}

function docTool(args, label) {
  const r = spawnSync(
    isoNode,
    [path.join(ISO_APP, "server", "document-tool.mjs"), ...args],
    {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        HOME: os.homedir(),
        CABINET_DATA_DIR: ISO_DATA,
        // runtime-ports.json lives under the app-managed state dir; point the
        // tool at the daemon directly so it cannot fall back to a dev daemon.
        CABINET_DAEMON_URL: `http://127.0.0.1:${isoDaemonPort}`,
      },
    }
  );
  if (r.status !== 0) {
    fail(`cabinet-documents ${label} failed:\n${r.stdout}\n${r.stderr}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    fail(`cabinet-documents ${label} did not return JSON:\n${r.stdout.slice(0, 800)}`);
  }
  return parsed;
}

step("documents: xlsx inspect + read (native sidecar)...");
const xlsxInspect = docTool(["inspect", "--path", "smoke.xlsx"], "xlsx inspect");
if (xlsxInspect.format !== "xlsx" || xlsxInspect.sheets?.[0]?.name !== "Sheet1") {
  fail(`xlsx inspect returned unexpected shape: ${JSON.stringify(xlsxInspect).slice(0, 300)}`);
}
const xlsxRead = docTool(["read", "--path", "smoke.xlsx"], "xlsx read");
if (!xlsxRead.text?.includes("Bundle XLSX smoke")) {
  fail(`xlsx read returned unexpected text: ${JSON.stringify(xlsxRead).slice(0, 300)}`);
}
ok("xlsx sidecar inspect + read ok");

step("documents: pptx inspect + read (vendored worker engine)...");
const pptxInspect = docTool(["inspect", "--path", "smoke.pptx"], "pptx inspect");
if (pptxInspect.format !== "pptx" || pptxInspect.slideCount !== 1) {
  fail(`pptx inspect returned unexpected shape: ${JSON.stringify(pptxInspect).slice(0, 300)}`);
}
const pptxRead = docTool(["read", "--path", "smoke.pptx"], "pptx read");
if (!pptxRead.text?.includes("Bundle PPTX smoke")) {
  fail(`pptx read returned unexpected text: ${JSON.stringify(pptxRead).slice(0, 300)}`);
}
ok("pptx worker inspect + read ok");

step("agents: guarded GenOffice CLI + bundled skill...");
const genofficeVersion = genofficeTool(["--version", "--json"], "version");
if (genofficeVersion.status !== "ok" || !genofficeVersion.version) {
  fail(`genoffice version returned unexpected shape: ${JSON.stringify(genofficeVersion)}`);
}
const genofficeInfo = genofficeTool(["info", "smoke.pptx", "--json"], "pptx info");
if (genofficeInfo.status !== "ok") {
  fail(`genoffice info returned unexpected shape: ${JSON.stringify(genofficeInfo).slice(0, 300)}`);
}
const genofficeApply = genofficeTool(
  ["sheet", "apply", "smoke.xlsx", "--cells", "genoffice-cells.json", "--json"],
  "xlsx apply",
);
if (genofficeApply.status !== "ok") {
  fail(`genoffice xlsx apply returned unexpected shape: ${JSON.stringify(genofficeApply).slice(0, 300)}`);
}
const genofficeRead = genofficeTool(
  ["sheet", "read", "smoke.xlsx", "--max-rows", "2", "--json"],
  "xlsx read",
);
if (!JSON.stringify(genofficeRead).includes("GenOffice guarded edit")) {
  fail(`genoffice xlsx read missed the applied edit: ${JSON.stringify(genofficeRead).slice(0, 500)}`);
}
const genofficeBlocked = genofficeTool(
  ["docs", "apply", "smoke.docx", "--ops", "ops.json", "--json"],
  "ownership guard",
  1,
);
if (genofficeBlocked.error !== "ownership_guard") {
  fail(`genoffice ownership guard returned unexpected shape: ${JSON.stringify(genofficeBlocked)}`);
}
const genofficeOutside = genofficeTool(
  ["info", path.join(path.dirname(ISO_DATA), "outside.pptx"), "--json"],
  "root guard",
  2,
);
if (genofficeOutside.error !== "outside_allowed_roots") {
  fail(`genoffice root guard returned unexpected shape: ${JSON.stringify(genofficeOutside)}`);
}
ok("guarded GenOffice CLI, ownership/root guards and bundled skill ok");

step("documents: pdf inspect + patch (pdfium + harfbuzz wasm)...");
const pdfInspect = docTool(["inspect", "--path", "smoke.pdf"], "inspect");
if (pdfInspect.format !== "pdf" || pdfInspect.pageCount < 1) {
  fail(`inspect returned unexpected shape: ${JSON.stringify(pdfInspect).slice(0, 300)}`);
}
const line = pdfInspect.pages?.[0]?.textLines?.[0];
if (!line?.id || !line.bounds) fail("inspect produced no editable text lines");
const patched = docTool(
  [
    "patch", "--path", "smoke.pdf",
    "--ops", JSON.stringify([
      { kind: "pdfTextEdit", edit: { pageIndex: 0, rect: line.bounds, oldText: line.text, newText: "Bundle isolated edit", fontSize: 16 } },
    ]),
  ],
  "patch"
);
ok(`inspect (${pdfInspect.pageCount} page) + patch ok${patched?.warnings?.length ? ` (${patched.warnings.length} warnings)` : ""}`);

// cabinet-browser: the tool is staged and reaches the daemon /browser routes
// (no Chromium download needed — status answers regardless).
step("browser: cabinet-browser status...");
{
  // The tool resolves its own data dir, which can differ from the isolated
  // daemon's (active-cabinet lookup reads ~/.cabinet). Pin the token the
  // daemon actually wrote so the request is authenticated either way.
  let isoToken = "";
  try {
    const found = execFileSync(
      "find",
      [ISO_DATA, "-name", "daemon-token", "-maxdepth", "5"],
      { encoding: "utf8" }
    ).trim().split("\n").filter(Boolean)[0];
    if (found) isoToken = fs.readFileSync(found, "utf8").trim();
  } catch { /* token stays empty; the tool falls back to its own lookup */ }
  const r = spawnSync(
    isoNode,
    [path.join(ISO_APP, "server", "browser-tool.mjs"), "status"],
    {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        HOME: os.homedir(),
        CABINET_DATA_DIR: ISO_DATA,
        CABINET_DAEMON_URL: `http://127.0.0.1:${isoDaemonPort}`,
        ...(isoToken ? { CABINET_DAEMON_TOKEN: isoToken } : {}),
      },
    }
  );
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* handled below */ }
  if (r.status !== 0 || typeof parsed?.status !== "string") {
    fail(
      `cabinet-browser status failed (exit=${r.status} signal=${r.signal} ` +
        `error=${r.error ? r.error.message : "none"}):\n${r.stdout}\n${r.stderr}`
    );
  }
  ok(`cabinet-browser status ok (status=${parsed.status})`);
}

step("documents: convert pdf → docx (worker pipeline)...");
const conv = docTool(["convert", "--path", "smoke.pdf", "--wait"], "convert --wait");
if (conv?.pageCount < 1 || !fs.existsSync(path.join(ISO_CABINET, "smoke.docx"))) {
  fail(`convert produced no docx: ${JSON.stringify(conv).slice(0, 300)}`);
}
ok("convert --wait produced a docx");
const docxOpen = await fetch(`http://127.0.0.1:${isoAppPort}/api/documents/open`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ virtualPath: "smoke.docx" }),
});
if (docxOpen.status !== 200) fail(`isolated DOCX open returned ${docxOpen.status}: ${await docxOpen.text()}`);
const docxAsset = await fetch(`http://127.0.0.1:${isoAppPort}/api/assets/smoke.docx`);
if (docxAsset.status !== 200) fail(`isolated DOCX asset returned ${docxAsset.status}`);
ok("isolated DOCX editor open and asset → 200");

step("documents: pdfcn render (takumi wasm + staged fonts)...");
docTool(["pdf-new", "--path", "comp.pdf.source.json", "--template", "report"], "pdf-new");
const rendered = docTool(
  ["pdf-render", "--path", "comp.pdf.source.json", "--publish", "--wait"],
  "pdf-render"
);
if (!fs.existsSync(path.join(ISO_CABINET, "comp.pdf"))) {
  fail(`pdf-render --publish did not produce comp.pdf: ${JSON.stringify(rendered).slice(0, 300)}`);
}
const status = docTool(["pdf-status", "--path", "comp.pdf.source.json"], "pdf-status");
if (status?.output?.stale !== false) {
  fail(`pdf-status not clean after publish: ${JSON.stringify(status).slice(0, 300)}`);
}
ok("pdf-new → pdf-render --publish --wait → pdf-status (stale:false)");

step("charts: create, inspect, preview, insert and export from the isolated runtime...");
const chartSpec = {
  version: 1, type: "line", title: "Packaged revenue",
  caption: "Captured quarterly revenue", altText: "Quarterly revenue in CHF",
  data: { categories: ["Q1", "Q2"], series: [{ name: "CHF", values: [0, 155] }] },
};
docTool(["chart-create", "--path", "smoke.chart.json", "--spec", JSON.stringify(chartSpec)], "chart-create");
const chartInspection = docTool(["chart-inspect", "--path", "smoke.chart.json"], "chart-inspect");
const chartData = docTool(["chart-data", "--path", "smoke.chart.json"], "chart-data");
if (!chartInspection.revision || chartData.table?.body?.[0]?.[1] !== "0") {
  fail("isolated chart inspect/data did not preserve the zero value");
}
const preview = docTool(["chart-preview", "--path", "smoke.chart.json", "--format", "png", "--wait"], "chart-preview");
if (!preview.chartArtifactKey) fail("isolated chart preview produced no artifact");
fs.writeFileSync(path.join(ISO_CABINET, "chart-report.md"), "# Chart Report\n\n## Financial Summary\n\nSource data.\n");
const reportInspection = docTool(["chart-inspect", "--path", "chart-report.md"], "chart report inspect");
docTool([
  "chart-insert", "--path", "chart-report.md", "--chart", "smoke.chart.json",
  "--base-revision", reportInspection.revision, "--placement",
  JSON.stringify({ kind: "heading", slug: "financial-summary" }),
], "chart-insert");
for (const format of ["svg", "png"]) {
  docTool([
    "chart-export", "--path", "smoke.chart.json", "--format", format,
    "--dest", `chart-output.${format}`, "--wait",
  ], `chart-export ${format}`);
  const bytes = fs.readFileSync(path.join(ISO_CABINET, `chart-output.${format}`));
  if (format === "svg" ? !bytes.toString("utf8").includes("<svg") : bytes.subarray(0, 4).toString("hex") !== "89504e47") {
    fail(`isolated chart ${format} output is invalid`);
  }
}
for (const format of ["html", "docx"]) {
  const exported = docTool([
    "export-markdown", "--path", "chart-report.md", "--format", format, "--data-tables", "--wait",
  ], `chart document export ${format}`);
  const response = await fetch(`http://127.0.0.1:${isoAppPort}/api/documents/exports/${exported.exportArtifactKey}`);
  if (!response.ok) fail(`isolated chart ${format} download returned ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (format === "html") {
    const html = bytes.toString("utf8");
    if (!html.includes("data-cabinet-chart-payload") || !html.includes("data:image/svg+xml;base64,")) {
      fail("isolated HTML export lacks chart runtime/data or static fallback");
    }
  } else {
    const zip = await JSZip.loadAsync(bytes);
    if (!zip.file("customXml/cabinetCharts.json")) fail("isolated DOCX export lacks snapshots");
    const xml = await zip.file("word/document.xml").async("string");
    if (!xml.includes("Quarterly revenue in CHF") || !xml.includes("Captured quarterly revenue")) {
      fail("isolated DOCX export lost chart alt text or caption");
    }
  }
}
ok("isolated chart lifecycle, SVG/PNG artifacts and DOCX/offline HTML exports");

step("documents: ocr capabilities...");
const ocr = docTool(["ocr-capabilities"], "ocr-capabilities");
info(`ocr provider: ${JSON.stringify(ocr).slice(0, 200)}`);
ok("ocr-capabilities responded");

try { process.kill(-isoDaemon.pid, "SIGTERM"); } catch {}
isoDaemon = null;
fs.rmSync(ISO_DIR, { recursive: true, force: true });
isoDir = null;

console.log(`\n\x1b[32m✓ Bundle boot smoke test passed — \`cabinetai run\` boots the real bundle.\x1b[0m`);
cleanup();
process.exit(0);
