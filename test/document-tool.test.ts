import { cleanupIsolatedDocumentData, isolatedDocumentDataRoot } from "./support/isolated-document-data";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
const TOKEN = process.env.CABINET_DAEMON_TOKEN;

import { DATA_DIR, DATA_PARENT_DIR } from "../src/lib/storage/path-utils";
import { buildBlankDocx } from "../src/vendor/genoffice/packages/docx-engine/src/blank";
import { parseDocx, saveDocx } from "../src/vendor/genoffice/packages/docx-engine/src/index";
import { DocumentService } from "../server/documents/service";
import { DocumentBroker } from "../server/documents/broker";
import { handleDocumentsRequest } from "../server/documents/http";
import { ensureDocumentToolShim, documentToolBinDir } from "../src/lib/documents/tool-shim";
import { getAdapterRuntimePath, agentRunEnv } from "../src/lib/agents/adapters/utils";
import { getRuntimePath } from "../src/lib/agents/provider-cli";
import { PDFDocument, StandardFonts } from "pdf-lib";

const execFileAsync = promisify(execFile);
const TSX = path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
const TOOL = path.join(process.cwd(), "scripts", "document-tool.ts");

let server: http.Server;
let base: string;
let service: InstanceType<typeof DocumentService>;
let agentMutations: unknown[];

test.before(async () => {
  agentMutations = [];
  service = new DocumentService(new DocumentBroker({ concurrency: 1 }), {
    onAgentMutation: (e) => {
      agentMutations.push(e);
    },
  });
  server = http.createServer((req, res) => {
    void handleDocumentsRequest(req, res, service).then((handled) => {
      if (!handled) res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test.after(async () => {
  try {
    await new Promise((r) => server.close(r));
    await service.shutdown();
  } finally {
    await cleanupIsolatedDocumentData();
  }
});

test("document tools use only the test-owned Cabinet root", () => {
  assert.equal(DATA_PARENT_DIR, isolatedDocumentDataRoot);
  const relative = path.relative(isolatedDocumentDataRoot, DATA_DIR);
  assert.ok(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
});

async function runTool(
  args: string[],
  options: { cwd?: string; expectFail?: boolean } = {},
): Promise<{ code: number; stdout: string; json: unknown }> {
  const env = {
    ...process.env,
    // The production shim pins CABINET_DATA_DIR to the data parent so the
    // tool resolves the same cabinet when run with cwd inside the data dir.
    CABINET_DATA_DIR: DATA_PARENT_DIR,
    CABINET_DAEMON_URL: base,
    CABINET_DAEMON_TOKEN: TOKEN!,
    CABINET_AGENT_SLUG: "tool-test-agent",
    CABINET_RUN_ID: "run-1",
  };
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [TSX, "--tsconfig", path.join(process.cwd(), "tsconfig.json"), TOOL, ...args],
      {
        env,
        cwd: options.cwd ?? DATA_DIR,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      },
    );
    return {
      code: 0,
      stdout,
      json: (() => {
        try {
          return JSON.parse(stdout);
        } catch {
          return null;
        }
      })(),
    };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    if (!options.expectFail) throw err;
    return {
      code: e.code ?? 1,
      stdout: e.stdout ?? "",
      json: e.stdout ? JSON.parse(e.stdout) : null,
    };
  }
}

async function docxBytes(): Promise<Uint8Array> {
  const para = (text: string) => ({
    kind: "generated" as const,
    block: { type: "paragraph" as const, runs: [{ text }] },
  });
  const blank = await buildBlankDocx();
  const doc = await parseDocx(blank);
  return saveDocx(doc, [para("Alpha first line"), para("Beta second line")]);
}

async function pdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("Convert me to Word", { x: 50, y: 700, size: 14, font });
  return doc.save({ useObjectStreams: false });
}

async function writeFixture(rel: string, bytes: Uint8Array): Promise<void> {
  const abs = path.join(DATA_DIR, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, bytes);
}

async function docxBytesWithHeading(): Promise<Uint8Array> {
  const blank = await buildBlankDocx();
  const doc = await parseDocx(blank);
  const blocks = [
    { kind: "generated", block: { type: "heading", level: 1, runs: [{ text: "Financial summary" }] } },
    { kind: "generated", block: { type: "paragraph", runs: [{ text: "Overview text." }] } },
  ] as never;
  return saveDocx(doc, blocks);
}

const CHART_SPEC = {
  version: 1,
  type: "line",
  title: "CHF revenue",
  caption: "CHF revenue by quarter",
  altText: "Line chart of CHF revenue",
  data: {
    categories: ["Q1", "Q2"],
    series: [
      { name: "2024", values: [100, 120] },
      { name: "2025", values: [110, 130] },
    ],
  },
};

// ── CLI against the real document service ────────────────────────────────

test("inspect → patch → inspect shows the edit", async () => {
  await writeFixture("tool/a.docx", await docxBytes());

  const inspected = (await runTool(["inspect", "--path", "tool/a.docx"])).json as {
    format: string;
    paragraphs: { id: string; text: string }[];
  };
  assert.equal(inspected.format, "docx");
  const target = inspected.paragraphs.find((p) => p.text.includes("Alpha first line"));
  assert.ok(target);

  const patched = (await runTool([
    "patch",
    "--path",
    "tool/a.docx",
    "--ops",
    JSON.stringify([
      {
        kind: "replaceParagraphText",
        paragraphId: target.id,
        expectedText: target.text,
        newText: "Alpha TOOL edit",
      },
    ]),
  ])).json as { applied: number; revision: string };
  assert.equal(patched.applied, 1);

  const after = (await runTool(["inspect", "--path", "tool/a.docx"])).json as {
    paragraphs: { text: string }[];
  };
  assert.ok(after.paragraphs.some((p) => p.text === "Alpha TOOL edit"));
});

test("read returns document text; search finds it", async () => {
  const read = (await runTool(["read", "--path", "tool/a.docx"])).json as { text: string };
  assert.match(read.text, /Alpha TOOL edit/);
  const found = (await runTool([
    "search",
    "--path",
    "tool/a.docx",
    "--query",
    "Beta second",
  ])).json as { matches: unknown[] };
  assert.ok(found.matches.length >= 1);
});

test("patch with a stale --base-revision exits non-zero with code conflict", async () => {
  const res = await runTool(
    [
      "patch",
      "--path",
      "tool/a.docx",
      "--base-revision",
      "stale-revision",
      "--ops",
      JSON.stringify([
        {
          kind: "replaceParagraphText",
          paragraphId: "p0",
          expectedText: "x",
          newText: "y",
        },
      ]),
    ],
    { expectFail: true },
  );
  assert.notEqual(res.code, 0);
  const err = (res.json as { error: { code: string } }).error;
  assert.equal(err.code, "conflict");
});

test("convert --wait produces a docx with page results", async () => {
  await writeFixture("tool/src.pdf", await pdfBytes());
  const result = (await runTool([
    "convert",
    "--path",
    "tool/src.pdf",
    "--wait",
  ])).json as { virtualPath: string; pageResults?: { status: string }[] };
  assert.ok(result.virtualPath.endsWith(".docx"));
  assert.ok((result.pageResults ?? []).length >= 1);
  const stat = await runTool(["inspect", "--path", result.virtualPath]);
  assert.equal((stat.json as { format: string }).format, "docx");
});

test("convert --to md --wait produces a markdown page with frontmatter", async () => {
  await writeFixture("tool/mdsrc.pdf", await pdfBytes());
  const result = (await runTool([
    "convert",
    "--path",
    "tool/mdsrc.pdf",
    "--to",
    "md",
    "--wait",
  ])).json as { virtualPath: string; createdPaths?: string[] };
  assert.ok(result.virtualPath.endsWith(".md"));
  assert.ok((result.createdPaths ?? []).includes(result.virtualPath));
  const md = await fs.readFile(path.join(DATA_DIR, result.virtualPath), "utf8");
  assert.ok(md.startsWith("---"), md.slice(0, 120));
  assert.ok(md.includes('source: "tool/mdsrc.pdf"'), md.slice(0, 400));
});

test("--help exits 0 and documents every command", async () => {
  const { stdout } = await runTool(["--help"]);
  for (const cmd of [
    "inspect", "read", "search", "geometry", "patch", "docx-load",
    "docx-save", "convert", "job", "cancel", "ocr-capabilities",
    "recovery", "revision",
    "pdf-new", "pdf-validate", "pdf-catalog", "pdf-render", "pdf-status",
    "chart-create", "chart-update", "chart-inspect", "chart-data",
    "chart-preview", "chart-insert", "chart-export", "export-markdown",
  ]) {
    assert.ok(stdout.includes(cmd), `--help missing ${cmd}`);
  }
  assert.ok(stdout.includes('"kind":"docx-block"'), "--help missing docx placement example");
  assert.ok(stdout.includes('"kind":"heading"'), "--help missing heading placement example");
});

test("pdf-new → pdf-validate → pdf-render --publish --wait → pdf-status", { timeout: 180_000 }, async () => {
  const vp = "tool/gen/invoice.pdf.source.json";
  const created = (await runTool([
    "pdf-new", "--path", vp, "--template", "invoice", "--title", "Tool Invoice",
  ])).json as { revision: string; size: number };
  assert.ok(created.revision);
  // Composition is valid per the daemon.
  const validated = (await runTool(["pdf-validate", "--path", vp])).json as { ok: boolean };
  assert.equal(validated.ok, true);

  const catalog = (await runTool(["pdf-catalog"])).json as {
    catalogVersion: string;
    components: { type: string }[];
    themes: string[];
  };
  assert.ok(catalog.catalogVersion);
  assert.ok(catalog.components.some((c) => c.type === "table"));
  assert.ok(catalog.themes.includes("professional"));

  const rendered = (await runTool([
    "pdf-render", "--path", vp, "--publish", "--wait",
  ])).json as { virtualPath: string; pageCount: number };
  assert.equal(rendered.virtualPath, "tool/gen/invoice.pdf");
  assert.ok(rendered.pageCount >= 1);
  const bytes = await fs.readFile(path.join(DATA_DIR, rendered.virtualPath));
  assert.equal(bytes.subarray(0, 5).toString("latin1"), "%PDF-");

  const status = (await runTool(["pdf-status", "--path", vp])).json as {
    sourceRevision: string;
    output?: { virtualPath: string; stale: boolean; modified: boolean };
  };
  assert.equal(status.output?.virtualPath, "tool/gen/invoice.pdf");
  assert.equal(status.output?.stale, false);
  assert.equal(status.output?.modified, false);
});

test("error output never leaks the absolute data dir or the daemon token", async () => {
  const res = await runTool(
    ["inspect", "--path", "tool/does-not-exist.pdf"],
    { expectFail: true },
  );
  assert.notEqual(res.code, 0);
  assert.ok(!res.stdout.includes(path.resolve(DATA_DIR)), res.stdout);
  assert.ok(!res.stdout.includes(TOKEN!), res.stdout);
});

// ── agent-actor attribution seam ─────────────────────────────────────────

test("agent-actor commit fires onAgentMutation once; user-actor does not", async () => {
  agentMutations = [];
  await writeFixture("tool/b.docx", await docxBytes());

  // Agent path: same call the CLI makes — open + patch with an agent actor.
  const opened = await service.open({
    virtualPath: "tool/b.docx",
    actor: { kind: "agent", id: "tool-test-agent", runId: "run-1" },
  });
  const inspected = await service.inspect({ sessionId: opened.sessionId });
  const target = (inspected as { paragraphs: { id: string; text: string }[] }).paragraphs[0]!;
  await service.applyPatch({
    sessionId: opened.sessionId,
    baseRevision: opened.revision,
    ops: [
      {
        kind: "replaceParagraphText",
        paragraphId: target.id,
        expectedText: target.text,
        newText: "agent edit",
      },
    ],
    actor: { kind: "agent", id: "tool-test-agent", runId: "run-1" },
  });
  assert.equal(agentMutations.length, 1);
  const ev = agentMutations[0] as { actor: { kind: string; id: string; runId?: string }; virtualPath: string };
  assert.equal(ev.actor.kind, "agent");
  assert.equal(ev.actor.id, "tool-test-agent");
  assert.equal(ev.actor.runId, "run-1");
  assert.equal(ev.virtualPath, "tool/b.docx");

  // User path: browser route shape (no actor) must NOT trigger it.
  const userOpened = await service.open({ virtualPath: "tool/b.docx" });
  const userInspected = await service.inspect({ sessionId: userOpened.sessionId });
  const userTarget = (userInspected as { paragraphs: { id: string; text: string }[] }).paragraphs[0]!;
  await service.applyPatch({
    sessionId: userOpened.sessionId,
    baseRevision: userOpened.revision,
    ops: [
      {
        kind: "replaceParagraphText",
        paragraphId: userTarget.id,
        expectedText: userTarget.text,
        newText: "user edit",
      },
    ],
  });
  assert.equal(agentMutations.length, 1, "user-actor patch must not fire onAgentMutation");
});

// ── shim + PATH ──────────────────────────────────────────────────────────

test("shim is written idempotently with 0755 and both PATH builders prepend the bin dir", async () => {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "cabinet-doc-bin-"));
  const argv = ["/usr/bin/node", "/tmp/tool.mjs"];
  ensureDocumentToolShim({ binDir, argv });
  const shim = path.join(binDir, "cabinet-documents");
  const stat = await fs.stat(shim);
  assert.equal(stat.mode & 0o777, 0o755);
  const first = await fs.readFile(shim, "utf8");
  assert.match(first, /^#!\/bin\/sh\nexec /);
  // Idempotent — same content, no error.
  ensureDocumentToolShim({ binDir, argv });
  assert.equal(await fs.readFile(shim, "utf8"), first);

  const realBin = documentToolBinDir();
  assert.equal(getAdapterRuntimePath().split(path.delimiter)[0], realBin);
  assert.equal(getRuntimePath().split(path.delimiter)[0], realBin);
});

test("agentRunEnv stamps slug/run/cabinet without secrets", () => {
  const env = agentRunEnv({ runId: "r1", agentSlug: "editor", cabinetPath: "room" });
  assert.equal(env.CABINET_AGENT_SLUG, "editor");
  assert.equal(env.CABINET_RUN_ID, "r1");
  assert.equal(env.CABINET_CABINET_PATH, "room");
  assert.ok(!("CABINET_DAEMON_TOKEN" in env));
});

// ── chart commands ───────────────────────────────────────────────────────

test("chart-create → chart-inspect → chart-data → chart-preview → chart-export lifecycle", async () => {
  const vp = "tool/charts/revenue.chart.json";
  await fs.rm(path.join(DATA_DIR, vp), { force: true });
  await fs.rm(path.join(DATA_DIR, "tool/charts/revenue.svg"), { force: true });
  const created = (await runTool([
    "chart-create", "--path", vp, "--spec", JSON.stringify(CHART_SPEC),
  ])).json as { virtualPath: string; revision: string };
  assert.equal(created.virtualPath, vp);
  assert.match(created.revision, /^sha256:/);

  const dup = await runTool(
    ["chart-create", "--path", vp, "--spec", JSON.stringify(CHART_SPEC)],
    { expectFail: true },
  );
  assert.notEqual(dup.code, 0);
  assert.equal((dup.json as { error: { code: string } }).error.code, "conflict");

  const inspected = (await runTool(["chart-inspect", "--path", vp])).json as {
    virtualPath: string;
    revision: string;
    format: string;
    spec: { title?: string };
  };
  assert.equal(inspected.format, "chart");
  assert.equal(inspected.revision, created.revision);
  assert.equal(inspected.spec.title, "CHF revenue");

  const data = (await runTool(["chart-data", "--path", vp])).json as {
    snapshot: { id: string; sources: unknown[] };
    table: { header: unknown[]; body: unknown[][] };
  };
  assert.ok(data.snapshot.id);
  assert.equal(data.table.header.length, 3);
  assert.equal(data.table.body.length, 2);

  const preview = (await runTool([
    "chart-preview", "--path", vp, "--format", "svg", "--wait",
  ])).json as { chartArtifactKey?: string };
  assert.match(preview.chartArtifactKey ?? "", /^[0-9a-f]{64}$/);

  const exported = (await runTool([
    "chart-export", "--path", vp, "--format", "svg", "--dest", "tool/charts/revenue.svg",
  ])).json as { chartArtifactKey?: string; createdPaths?: string[]; revision?: string };
  assert.match(exported.chartArtifactKey ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(exported.createdPaths, ["tool/charts/revenue.svg"]);
  const svg = await fs.readFile(path.join(DATA_DIR, "tool/charts/revenue.svg"), "utf8");
  assert.ok(svg.includes("<svg"), svg.slice(0, 80));
});

test("chart-update requires --base-revision and conflicts on a stale one", async () => {
  const vp = "tool/charts/update-me.chart.json";
  await fs.rm(path.join(DATA_DIR, vp), { force: true });
  const created = (await runTool([
    "chart-create", "--path", vp, "--spec", JSON.stringify(CHART_SPEC),
  ])).json as { revision: string };

  const missing = await runTool(
    ["chart-update", "--path", vp, "--spec", JSON.stringify(CHART_SPEC)],
    { expectFail: true },
  );
  assert.equal((missing.json as { error: { code: string } }).error.code, "invalid");

  const stale = await runTool(
    [
      "chart-update", "--path", vp,
      "--spec", JSON.stringify(CHART_SPEC),
      "--base-revision", "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    ],
    { expectFail: true },
  );
  assert.equal((stale.json as { error: { code: string } }).error.code, "conflict");

  const nextSpec = { ...CHART_SPEC, title: "CHF revenue v2" };
  const updated = (await runTool([
    "chart-update", "--path", vp,
    "--spec", JSON.stringify(nextSpec),
    "--base-revision", created.revision,
  ])).json as { revision: string };
  assert.match(updated.revision, /^sha256:/);
  assert.notEqual(updated.revision, created.revision);
});

test("chart-insert into markdown at a heading; underscore aliases; stale revision conflict", async () => {
  await writeFixture(
    "tool/charts/report.md",
    new TextEncoder().encode("# Report\n\n## Financial summary\n\nBody text.\n"),
  );
  const inspected = (await runTool(["chart-inspect", "--path", "tool/charts/report.md"])).json as {
    revision: string;
    format: string;
    headings: { slug: string; text: string; ambiguous: boolean }[];
  };
  assert.equal(inspected.format, "md");
  const heading = inspected.headings.find((h) => h.slug === "financial-summary");
  assert.ok(heading && !heading.ambiguous);

  const inserted = (await runTool([
    "insert_chart",
    "--path", "tool/charts/report.md",
    "--chart", "tool/charts/revenue.chart.json",
    "--base-revision", inspected.revision,
    "--placement", JSON.stringify({ kind: "heading", slug: "financial-summary" }),
  ])).json as { revision: string; createdPaths: string[] };
  assert.match(inserted.revision, /^sha256:/);
  assert.deepEqual(inserted.createdPaths, ["tool/charts/report.md"]);

  const md = await fs.readFile(path.join(DATA_DIR, "tool/charts/report.md"), "utf8");
  const fenceIdx = md.indexOf("```echarts");
  assert.ok(fenceIdx > md.indexOf("## Financial summary"), md);
  assert.ok(md.includes('"src":"./revenue.chart.json"'), md);

  const stale = await runTool(
    [
      "chart-insert",
      "--path", "tool/charts/report.md",
      "--spec", JSON.stringify(CHART_SPEC),
      "--base-revision", inspected.revision,
      "--placement", JSON.stringify({ kind: "end" }),
    ],
    { expectFail: true },
  );
  assert.equal((stale.json as { error: { code: string } }).error.code, "conflict");
});

test("chart-insert places a CHF revenue line chart after the financial-summary block in docx", async () => {
  await writeFixture("tool/charts/finance.docx", await docxBytesWithHeading());
  const inspected = (await runTool(["chart-inspect", "--path", "tool/charts/finance.docx"])).json as {
    revision: string;
    format: string;
    blocks: { id: string; text: string; kind: string }[];
  };
  assert.equal(inspected.format, "docx");
  const heading = inspected.blocks.find((b) => b.text.includes("Financial summary"));
  assert.ok(heading, JSON.stringify(inspected.blocks));

  const inserted = (await runTool([
    "chart-insert",
    "--path", "tool/charts/finance.docx",
    "--spec", JSON.stringify(CHART_SPEC),
    "--base-revision", inspected.revision,
    "--placement", JSON.stringify({ kind: "docx-block", id: heading.id, side: "after" }),
    "--data-table",
  ])).json as { revision: string; snapshotId: string };
  assert.match(inserted.revision, /^sha256:/);
  assert.ok(inserted.snapshotId);

  const after = (await runTool(["inspect", "--path", "tool/charts/finance.docx"])).json as {
    paragraphs: { text: string }[];
  };
  const texts = after.paragraphs.map((p) => p.text);
  assert.ok(texts.some((t) => t.includes("Financial summary")));
  assert.ok(texts.some((t) => t.includes("Overview text")));
});

test("export-markdown --format markdown --wait returns a portable bundle artifact", async () => {
  const result = (await runTool([
    "export-markdown", "--path", "tool/charts/report.md",
    "--format", "markdown", "--source-mode", "references", "--wait",
  ])).json as { exportArtifactKey?: string; filename?: string; contentType?: string };
  assert.match(result.exportArtifactKey ?? "", /^[0-9a-f]{32,64}$/);
  assert.equal(result.contentType, "application/zip");
  assert.ok((result.filename ?? "").endsWith(".zip"), result.filename);
});

test("chart command errors never leak the absolute data dir or the daemon token", async () => {
  const res = await runTool(
    [
      "chart-insert",
      "--path", "tool/charts/report.md",
      "--spec", JSON.stringify(CHART_SPEC),
      "--base-revision", "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      "--placement", JSON.stringify({ kind: "heading", slug: "missing-heading" }),
    ],
    { expectFail: true },
  );
  assert.notEqual(res.code, 0);
  assert.ok(!res.stdout.includes(path.resolve(DATA_DIR)), res.stdout);
  assert.ok(!res.stdout.includes(TOKEN!), res.stdout);
});
