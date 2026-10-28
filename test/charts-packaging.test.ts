import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

import { stageChartRuntimeAssets } from "../scripts/chart-runtime-assets.mjs";

const execFileAsync = promisify(execFile);
const repo = process.cwd();
let root: string;
let app: string;
let env: NodeJS.ProcessEnv;

const chart = {
  version: 1,
  type: "bar",
  title: "Packaged Revenue",
  altText: "Revenue by quarter",
  caption: "Captured revenue",
  data: { categories: ["Q1", "Q2"], series: [{ name: "CHF", values: [0, 155] }] },
};
const snapshot = {
  version: 1, id: "a".repeat(64), input: chart, chart, sources: [],
  createdAt: "2026-10-21T00:00:00.000Z",
  engine: { id: "echarts", version: "6.1.0" }, converterVersion: 1,
};

async function worker(op: string, args: Record<string, unknown>): Promise<unknown> {
  const child = spawn(path.join(app, "bin", process.platform === "win32" ? "node.exe" : "node"), [path.join(app, "server", "document-worker.mjs")], {
    cwd: app,
    env: { ...env, CABINET_DOC_WORKER: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = readline.createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Packaged ${op} timed out: ${stderr.slice(-1500)}`)), 90_000);
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`Packaged ${op} exited ${code}: ${stderr.slice(-1500)}`)));
      lines.on("line", (line) => {
        let msg: { id?: number; ok?: boolean; result?: unknown; error?: unknown };
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.id !== 1 || msg.ok === undefined) return;
        if (msg.ok) resolve(msg.result);
        else reject(new Error(JSON.stringify(msg.error)));
      });
      child.stdin.write(`${JSON.stringify({ id: 1, op, args })}\n`);
    });
  } finally {
    clearTimeout(timer!);
    lines.close();
    child.kill();
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  }
}

test.before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-chart-package-"));
  app = path.join(root, "runtime");
  await fs.mkdir(path.join(app, "server"), { recursive: true });
  const data = path.join(root, "data");
  await fs.cp(path.join(repo, "test/support/fixtures/seed-cabinet"), data, { recursive: true });
  env = {
    ...process.env, CABINET_DATA_DIR: data, NODE_PATH: "", PATH: "",
    CABINET_DOC_RESOURCES_DIR: path.join(app, "documents"),
    DOCUMENT_TOOL_OUT: path.join(app, "server", "document-tool.mjs"),
    DOCUMENT_WORKER_OUT: path.join(app, "server", "document-worker.mjs"),
    BROWSER_TOOL_OUT: path.join(app, "server", "browser-tool.mjs"),
    GENOFFICE_TOOL_OUT: path.join(app, "server", "genoffice-tool.mjs"),
    CHART_RUNTIME_OUT: path.join(root, "chart-runtime.js"),
  };
  await execFileAsync(process.execPath, ["scripts/build-document-tool.mjs"], {
    cwd: repo, env, timeout: 90_000, maxBuffer: 8 * 1024 * 1024,
  });
  await stageChartRuntimeAssets(repo, app, env.CHART_RUNTIME_OUT);
  const node = path.join(app, "bin", process.platform === "win32" ? "node.exe" : "node");
  await fs.copyFile(process.execPath, node);
  await fs.chmod(node, 0o755);
  for (const name of ["takumi-pdf", "@takumi-rs/helpers", "@embedpdf/pdfium", "harfbuzzjs"]) {
    const dest = path.join(app, "node_modules", name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.cp(path.join(repo, "node_modules", name), dest, { recursive: true, dereference: true });
  }
  await fs.writeFile(path.join(root, "snapshot.json"), JSON.stringify(snapshot));
});

test.after(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

test("stages the chart runtime, resvg WASM, MyST CLI and deterministic fonts", async () => {
  const wasm = await fs.readFile(path.join(app, "node_modules/@resvg/resvg-wasm/index_bg.wasm"));
  assert.deepEqual([...wasm.subarray(0, 4)], [0, 97, 115, 109]);
  for (const name of [
    "node_modules/mystmd/dist/myst.cjs",
    "node_modules/npm/bin/npm-cli.js",
    "documents/charts/chart-runtime.js",
    "documents/charts/chart-gl-runtime.js",
    "documents/pdf-fonts/LiberationSans-Regular.ttf",
  ]) {
    assert.ok((await fs.stat(path.join(app, name))).size > 0);
  }
  const { stdout } = await execFileAsync(
    process.execPath, [path.join(app, "server/document-tool.mjs"), "--help"],
    { cwd: app, env, timeout: 15_000 },
  );
  assert.match(stdout, /chart-insert/);
});

test("asset staging refuses destination symlinks outside the runtime", async () => {
  const destination = path.join(root, "linked-runtime");
  const outside = path.join(root, "untouched-package");
  await fs.mkdir(path.join(destination, "node_modules", "@resvg"), { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "sentinel"), "unchanged");
  await fs.symlink(outside, path.join(destination, "node_modules", "@resvg", "resvg-wasm"));
  await assert.rejects(
    stageChartRuntimeAssets(repo, destination, env.CHART_RUNTIME_OUT),
    /outside the standalone runtime/,
  );
  assert.deepEqual(await fs.readdir(outside), ["sentinel"]);
  assert.equal(await fs.readFile(path.join(outside, "sentinel"), "utf8"), "unchanged");
});

test("isolated packaged workers render SVG and high-resolution PNG", async () => {
  for (const format of ["svg", "png"]) {
    const outputPath = path.join(root, `chart.${format}`);
    await worker("chartRender", {
      inputPath: path.join(root, "snapshot.json"), outputPath, format,
      context: { width: 640, height: 360, theme: "light" },
    });
    const bytes = await fs.readFile(outputPath);
    if (format === "svg") assert.match(bytes.toString("utf8"), /Packaged Revenue/);
    else {
      assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      assert.equal(bytes.readUInt32BE(16), 1920);
    }
  }
});

test("isolated packaged workers export offline HTML and real DOCX without repository dependencies", async () => {
  const block = `\`\`\`echarts\n${JSON.stringify(chart)}\n\`\`\``;
  const markdown = `# Package\n\n${block}\n`;
  const preparedPath = path.join(root, "prepared.json");
  await fs.writeFile(preparedPath, JSON.stringify({
    version: 1, title: "Packaged Chart", markdown, assets: [],
    charts: [{
      index: 0, start: markdown.indexOf(block), end: markdown.indexOf(block) + block.length,
      source: block, format: "fence", input: chart, snapshot,
    }],
  }));
  for (const format of ["html", "docx"]) {
    const outputPath = path.join(root, `document.${format}`);
    await worker("documentExport", {
      preparedPath, outputPath, format, paperSize: "a4", orientation: "portrait", bundle: false,
    });
    const bytes = await fs.readFile(outputPath);
    if (format === "html") {
      assert.match(bytes.toString("utf8"), /cabinet-chart-payload/);
      assert.match(bytes.toString("utf8"), /data:image\/svg\+xml;base64/);
      assert.doesNotMatch(bytes.toString("utf8"), /<script[^>]+src=["']https?:/);
    } else {
      const { default: JSZip } = await import("jszip");
      const zip = await JSZip.loadAsync(bytes);
      assert.ok(zip.file("customXml/cabinetCharts.json"));
      const xml = await zip.file("word/document.xml")!.async("string");
      assert.match(xml, /Revenue by quarter/);
      assert.match(xml, /Captured revenue/);
    }
  }
});
