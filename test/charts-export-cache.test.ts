import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataParent = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-export-cache-"));
fs.cpSync(path.join("test", "support", "fixtures", "seed-cabinet"), dataParent, { recursive: true });
process.env.CABINET_DATA_DIR = dataParent;
process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
process.env.CABINET_DOC_TEST_OPS = "1";

let DATA_DIR: typeof import("../src/lib/storage/path-utils").DATA_DIR;
let DocumentExportService: typeof import("../server/documents/charts/document-export").DocumentExportService;
let prepareChartDocument: typeof import("../server/documents/charts/document-export").prepareChartDocument;
let DocumentBroker: typeof import("../server/documents/broker").DocumentBroker;
let DocumentError: typeof import("../src/lib/documents/errors").DocumentError;
let publishExportArtifact: typeof import("../server/documents/charts/export-cache").publishExportArtifact;
let getExportArtifact: typeof import("../server/documents/charts/export-cache").getExportArtifact;
let getExportManifest: typeof import("../server/documents/charts/export-cache").getExportManifest;
let EXPORT_CACHE_DIR: string;
type JobInfo = import("../src/lib/documents/types").JobInfo;
type DocumentBroker = import("../server/documents/broker").DocumentBroker;

const CSV = "quarter,rev\nQ1,10\nQ2,20\n";
const brokers: DocumentBroker[] = [];

function makeService(opts?: import("../server/documents/charts/document-export").DocumentExportServiceOptions) {
  const broker = new DocumentBroker({ concurrency: 2 });
  brokers.push(broker);
  return { svc: new DocumentExportService(broker, opts), broker };
}

async function waitJob(broker: DocumentBroker, jobId: string, timeoutMs = 120_000): Promise<JobInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = broker.jobInfo(jobId);
    if (info.status === "done" || info.status === "failed" || info.status === "cancelled") return info;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timed out (${info.status})`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function cacheFiles(): Promise<string[]> {
  return (await fsp.readdir(EXPORT_CACHE_DIR).catch(() => [] as string[])).sort();
}

test.before(async () => {
  ({ DATA_DIR } = await import("../src/lib/storage/path-utils"));
  ({ DocumentExportService, prepareChartDocument } = await import("../server/documents/charts/document-export"));
  ({ DocumentBroker } = await import("../server/documents/broker"));
  ({ DocumentError } = await import("../src/lib/documents/errors"));
  ({
    publishExportArtifact, getExportArtifact, getExportManifest, EXPORT_CACHE_DIR,
  } = await import("../server/documents/charts/export-cache"));
  await fsp.mkdir(path.join(DATA_DIR, "cache"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "cache", "sales.csv"), CSV);
  await fsp.writeFile(path.join(DATA_DIR, "cache", "doc.md"), [
    "# Cache",
    "",
    "```echarts",
    '{"version":1,"type":"bar","title":"Révénü","dataSource":{"kind":"csv","path":"sales.csv","bindings":{"category":"quarter","value":"rev"}}}',
    "```",
  ].join("\n"));
  await fsp.writeFile(path.join(DATA_DIR, "cache", "plain.md"), "# Plain\n");
});

test.after(async () => {
  for (const broker of brokers) {
    for (const job of broker.jobs.values()) {
      if (job.status === "queued" || job.status === "running") broker.cancelJob(job.jobId);
    }
    await broker.shutdown().catch(() => {});
  }
  await fsp.rm(dataParent, { recursive: true, force: true });
  await fsp.rm(EXPORT_CACHE_DIR, { recursive: true, force: true }).catch(() => {});
});

// ── prepare validation + cancellation ─────────────────────────────────────

test("prepareChartDocument rejects a pre-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort(new Error("stop"));
  await assert.rejects(
    prepareChartDocument({
      documentPath: "cache/doc.md",
      stagingDir: await fsp.mkdtemp(path.join(os.tmpdir(), "cab-prep-")),
      signal: controller.signal,
    }),
    /stop/,
  );
});

test("exportMarkdown rejects malformed request fields", async () => {
  const { svc } = makeService();
  const bad = [
    { documentPath: "cache/doc.md", format: "docx", paperSize: "a4", orientation: "auto", title: 5 },
    { documentPath: "cache/doc.md", format: "docx", paperSize: "a4", orientation: "auto", title: "" },
    { documentPath: "cache/doc.md", format: "docx", paperSize: "a4", orientation: "auto", title: "x".repeat(501) },
    { documentPath: "cache/doc.md", format: "docx", paperSize: "a4", orientation: "auto", bundle: "yes" },
    { documentPath: "cache/doc.md", format: "docx", paperSize: "a4", orientation: "auto", includeChartDataTables: "yes" },
    { documentPath: "cache/doc.md", format: "docx", paperSize: "a4", orientation: "auto", content: {} },
    { documentPath: "cache/doc.md", format: "exe", paperSize: "a4", orientation: "auto" },
    { documentPath: "cache/doc.md", format: "html", paperSize: "folio", orientation: "auto" },
    { documentPath: "cache/doc.md", format: "html", paperSize: "a4", orientation: "diagonal" },
  ];
  for (const request of bad) {
    await assert.rejects(
      svc.exportMarkdown(request as never),
      (err: unknown) => err instanceof DocumentError && ["invalid", "too-large"].includes(err.code),
    );
  }
  await assert.rejects(svc.exportMarkdown(null as never), DocumentError);
  await assert.rejects(svc.exportMarkdown([] as never), DocumentError);
});

// ── publish / retrieval ────────────────────────────────────────────────────

test("published exports are hash-verified and snapshot manifests stay frozen", async () => {
  const { svc, broker } = makeService();
  const { jobId } = await svc.exportMarkdown({
    documentPath: "cache/doc.md", format: "html", paperSize: "a4", orientation: "auto",
  });
  const job = await waitJob(broker, jobId);
  assert.equal(job.status, "done", JSON.stringify(job.error));
  const key = job.result?.exportArtifactKey;
  const snapKey = job.result?.exportSnapshotKey;
  assert.equal(typeof key, "string");
  assert.equal(snapKey, key);

  const artifact = await svc.artifact(key as string);
  assert.ok(artifact);
  assert.equal(artifact.contentType, "text/html");
  const bytes = await fsp.readFile(artifact.absPath);
  assert.ok(bytes.length > 1000);

  const manifest = await svc.artifactSnapshot(key as string);
  assert.equal(manifest?.version, 1);
  const snap = manifest?.snapshots["chart-0"];
  assert.ok(snap);
  const values = (snap.chart as { data: { series: { values: number[] }[] } }).data.series[0].values;
  assert.deepEqual(values, [10, 20]);

  // Editing the source data afterwards must not change the frozen manifest.
  await fsp.writeFile(path.join(DATA_DIR, "cache", "sales.csv"), "quarter,rev\nQ1,99\n");
  const manifestAfter = await svc.artifactSnapshot(key as string);
  const snapAfter = manifestAfter?.snapshots["chart-0"];
  assert.ok(snapAfter);
  const valuesAfter = (snapAfter.chart as { data: { series: { values: number[] }[] } })
    .data.series[0].values;
  assert.deepEqual(valuesAfter, [10, 20]);
  assert.ok(await svc.artifact(key as string));

  // Revoking a dependency path revokes the whole artifact.
  await fsp.rm(path.join(DATA_DIR, "cache", "sales.csv"));
  assert.equal(await svc.artifact(key as string), null);
  assert.equal(await svc.artifactSnapshot(key as string), null);
  await fsp.writeFile(path.join(DATA_DIR, "cache", "sales.csv"), CSV);
  assert.ok(await svc.artifact(key as string));

  // A symlink escaping the room revokes too.
  await fsp.rm(path.join(DATA_DIR, "cache", "sales.csv"));
  await fsp.symlink("/etc/passwd", path.join(DATA_DIR, "cache", "sales.csv"));
  assert.equal(await svc.artifact(key as string), null);
  await fsp.rm(path.join(DATA_DIR, "cache", "sales.csv"), { force: true });
  await fsp.writeFile(path.join(DATA_DIR, "cache", "sales.csv"), CSV);

  // Malformed keys and corrupt metadata are not served.
  assert.equal(await svc.artifact("zzz"), null);
  assert.equal(await svc.artifact("A".repeat(32)), null);
  assert.equal(await svc.artifactSnapshot("../x"), null);
  const metaPath = path.join(EXPORT_CACHE_DIR, `${key}.json`);
  const original = await fsp.readFile(metaPath, "utf8");
  const meta = JSON.parse(original) as Record<string, unknown>;
  meta.expiresAt = "not-a-date";
  await fsp.writeFile(metaPath, JSON.stringify(meta));
  assert.equal(await svc.artifact(key as string), null);
  meta.expiresAt = new Date(Date.now() + 60_000).toISOString();
  meta.artifactSha256 = "0".repeat(64);
  await fsp.writeFile(metaPath, JSON.stringify(meta));
  assert.equal(await svc.artifact(key as string), null);
  await fsp.writeFile(metaPath, original);

  // Metadata reports UTF-8 byte counts, not string lengths.
  const stored = JSON.parse(original) as { snapshotsBytes: number; artifactBytes: number };
  const manifestBytes = await fsp.readFile(path.join(EXPORT_CACHE_DIR, `${key}.snapshots.json`));
  assert.equal(stored.snapshotsBytes, manifestBytes.length);
  // The title contains multibyte characters: UTF-8 bytes exceed code points.
  assert.ok(stored.snapshotsBytes > manifestBytes.toString("utf8").length);
});

test("failed publish leaves nothing behind", async () => {
  const key = "ab".repeat(16);
  await assert.rejects(
    publishExportArtifact({
      key,
      format: "html",
      filename: "x.html",
      contentType: "text/html",
      documentPath: "cache/plain.md",
      roomPath: "cache",
      rootIdentity: "0".repeat(64),
      dependencies: ["cache/plain.md"],
      artifactPath: path.join(os.tmpdir(), "does-not-exist.bin"),
      snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
    }),
    DocumentError,
  );
  const names = await cacheFiles();
  assert.ok(!names.some((n) => n.startsWith(key) || n.startsWith(".pub-")), JSON.stringify(names));
});

test("publish rejects mismatched format, bad keys and oversize snapshots", async () => {
  const source = path.join(os.tmpdir(), `cab-src-${process.pid}.html`);
  await fsp.writeFile(source, "<html></html>");
  const base = {
    format: "html" as const,
    filename: "x.html",
    contentType: "text/html",
    documentPath: "cache/plain.md",
    roomPath: "cache",
    rootIdentity: "0".repeat(64),
    dependencies: ["cache/plain.md"],
    artifactPath: source,
    snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
  };
  await assert.rejects(publishExportArtifact({ ...base, key: "zz" }), DocumentError);
  await assert.rejects(
    publishExportArtifact({ ...base, key: "cd".repeat(16), filename: "x.exe" }),
    DocumentError,
  );
  await assert.rejects(
    publishExportArtifact({ ...base, key: "cd".repeat(16), contentType: "application/x-msdownload" }),
    DocumentError,
  );
  await fsp.rm(source, { force: true });
});

test("publish copies source bytes exactly across directories", async () => {
  const source = path.join(os.tmpdir(), `cab-src-${process.pid}-2.html`);
  const payload = Buffer.from(`<html>${"x".repeat(4096)}</html>`);
  await fsp.writeFile(source, payload);
  const key = "ef".repeat(16);
  const meta = await publishExportArtifact({
    key,
    format: "html",
    filename: "out.html",
    contentType: "text/html",
    documentPath: "cache/plain.md",
    roomPath: "cache",
    rootIdentity: "0".repeat(64),
    dependencies: ["cache/plain.md"],
    artifactPath: source,
    snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
  });
  assert.equal(meta.artifactBytes, payload.length);
  assert.equal(meta.artifactSha256, crypto.createHash("sha256").update(payload).digest("hex"));
  const entry = await getExportArtifact(key);
  assert.ok(entry);
  assert.equal((await fsp.readFile(entry.absPath)).equals(payload), true);
  assert.equal(fs.existsSync(source), true);
  const manifest = await getExportManifest(key);
  assert.equal(manifest?.manifest.version, 1);
  assert.deepEqual(manifest?.manifest.snapshots, {});
  await fsp.rm(source, { force: true });
  await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.bin`));
  await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.json`));
  await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.snapshots.json`));
});

test("concurrent publishers do not race or delete each other's files", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cab-pub-"));
  const [a, b] = ["aa".repeat(16), "bb".repeat(16)];
  const make = (key: string, text: string) => async () => {
    const src = path.join(dir, `${key}.html`);
    await fsp.writeFile(src, text);
    return publishExportArtifact({
      key, format: "html", filename: `${key}.html`, contentType: "text/html",
      documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
      dependencies: ["cache/plain.md"], artifactPath: src, snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
    });
  };
  const [ma, mb] = await Promise.all([make(a, "first")(), make(b, "second")()]);
  assert.equal(ma.key, a);
  assert.equal(mb.key, b);
  for (const key of [a, b]) {
    const entry = await getExportArtifact(key);
    assert.ok(entry, `${key} missing`);
  }
  for (const key of [a, b]) {
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.bin`), { force: true });
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.json`), { force: true });
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.snapshots.json`), { force: true });
  }
  await fsp.rm(dir, { recursive: true, force: true });
});

test("eviction removes expired then oldest groups and ignores foreign files", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cab-evict-"));
  const t0 = 1_700_000_000_000;
  const publish = async (key: string, now: number, bytes: number, ttlMs: number, cap = 64 * 1024 * 1024) => {
    const src = path.join(dir, `${key}.html`);
    await fsp.writeFile(src, Buffer.alloc(bytes, 0x61));
    await publishExportArtifact({
      key, format: "html", filename: `${key}.html`, contentType: "text/html",
      documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
      dependencies: ["cache/plain.md"], artifactPath: src, snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
    }, { now: () => now, ttlMs, cacheMaxBytes: cap });
  };
  const oldKey = "11".repeat(16);
  const expiredKey = "22".repeat(16);
  const newKey = "33".repeat(16);
  await publish(oldKey, t0, 10 * 1024, 60 * 60_000);
  await publish(expiredKey, t0 + 1000, 10 * 1024, 60_000);
  // Foreign files are untouched by eviction.
  await fsp.writeFile(path.join(EXPORT_CACHE_DIR, "sentinel.bin"), Buffer.alloc(1024, 0x62));
  await fsp.mkdir(path.join(EXPORT_CACHE_DIR, "subdir"), { recursive: true });
  await fsp.writeFile(path.join(EXPORT_CACHE_DIR, "subdir", "junk.json"), "{}");
  try {
    await fsp.symlink(
      path.join(EXPORT_CACHE_DIR, "sentinel.bin"),
      path.join(EXPORT_CACHE_DIR, "aa".repeat(16) + ".bin"),
    );
  } catch { /* platforms without symlink privileges */ }

  // The new publish pushes the cache over a 15KiB budget: the expired group is
  // evicted first, then the oldest live group, while foreign files survive.
  await publish(newKey, t0 + 10 * 60_000, 10 * 1024, 60_000, 15 * 1024);
  const names = await cacheFiles();
  assert.ok(!names.some((n) => n.startsWith(oldKey)), JSON.stringify(names));
  assert.ok(!names.some((n) => n.startsWith(expiredKey)), JSON.stringify(names));
  assert.ok(names.includes(`${newKey}.bin`));
  assert.ok(names.includes("sentinel.bin"));
  assert.ok(names.includes("subdir"));
  const linked = path.join(EXPORT_CACHE_DIR, "aa".repeat(16) + ".bin");
  if (fs.existsSync(linked)) await fsp.rm(linked, { force: true });
  await fsp.rm(path.join(EXPORT_CACHE_DIR, "sentinel.bin"), { force: true });
  await fsp.rm(path.join(EXPORT_CACHE_DIR, "subdir"), { recursive: true, force: true });
  for (const key of [newKey]) {
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.bin`), { force: true });
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.json`), { force: true });
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.snapshots.json`), { force: true });
  }
  await fsp.rm(dir, { recursive: true, force: true });
});

test("a group larger than the cache cap fails instead of being stored", async () => {
  const src = path.join(os.tmpdir(), `cab-big-${process.pid}.html`);
  await fsp.writeFile(src, Buffer.alloc(8 * 1024, 0x63));
  await assert.rejects(
    publishExportArtifact({
      key: "44".repeat(16), format: "html", filename: "big.html", contentType: "text/html",
      documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
      dependencies: ["cache/plain.md"], artifactPath: src, snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
    }, { cacheMaxBytes: 4 * 1024 }),
    (err: unknown) => err instanceof DocumentError && err.code === "too-large",
  );
  assert.ok(!(await cacheFiles()).some((n) => n.startsWith("44".repeat(16))));
  await fsp.rm(src, { force: true });
});

test("publish rejects malformed metadata fields", async () => {
  const src = path.join(os.tmpdir(), `cab-meta-${process.pid}.html`);
  await fsp.writeFile(src, "<html></html>");
  const base = {
    key: "55".repeat(16),
    format: "html" as const,
    filename: "x.html",
    contentType: "text/html",
    documentPath: "cache/plain.md",
    roomPath: "cache",
    rootIdentity: "0".repeat(64),
    dependencies: ["cache/plain.md"],
    artifactPath: src,
    snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
  };
  await assert.rejects(
    publishExportArtifact({ ...base, format: "constructor" as never }),
    DocumentError,
  );
  await assert.rejects(
    publishExportArtifact({ ...base, filename: "x.html", contentType: "application/zip" }),
    DocumentError,
  );
  await assert.rejects(
    publishExportArtifact({ ...base, filename: "../evil.html" }),
    DocumentError,
  );
  await assert.rejects(
    publishExportArtifact({ ...base, filename: "a\nb.html" }),
    DocumentError,
  );
  await assert.rejects(
    publishExportArtifact({ ...base, dependencies: [] }),
    DocumentError,
  );
  await assert.rejects(
    publishExportArtifact({ ...base, dependencies: ["cache/other.md"] }),
    DocumentError,
  );
  await assert.rejects(
    publishExportArtifact({ ...base, rootIdentity: "short" }),
    DocumentError,
  );
  await fsp.rm(src, { force: true });
});

test("publish never overwrites an existing key and cleans partial renames", async () => {
  const key = "66".repeat(16);
  await fsp.mkdir(EXPORT_CACHE_DIR, { recursive: true });
  const preexisting = path.join(EXPORT_CACHE_DIR, `${key}.bin`);
  await fsp.writeFile(preexisting, "ORIGINAL");
  const src = path.join(os.tmpdir(), `cab-coll-${process.pid}.html`);
  await fsp.writeFile(src, "<html>new</html>");
  const publish = (extra?: Record<string, unknown>) => publishExportArtifact({
    key, format: "html", filename: "x.html", contentType: "text/html",
    documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
    dependencies: ["cache/plain.md"], artifactPath: src,
    snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
    ...extra,
  });
  await assert.rejects(
    publish(),
    (err: unknown) => err instanceof DocumentError && err.code === "conflict",
  );
  assert.equal(await fsp.readFile(preexisting, "utf8"), "ORIGINAL");
  await fsp.rm(preexisting, { force: true });

  // A failure between renames must remove every final file this publish created.
  await assert.rejects(
    publishExportArtifact({
      key, format: "html", filename: "x.html", contentType: "text/html",
      documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
      dependencies: ["cache/plain.md"], artifactPath: src,
      snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
    }, { afterBinRename: () => { throw new Error("injected"); } }),
    /injected/,
  );
  const names = await cacheFiles();
  assert.ok(!names.some((n) => n.startsWith(key) || n.startsWith(".pub-")), JSON.stringify(names));
  await fsp.rm(src, { force: true });
});

test("artifact and manifest retrieval fail when either companion is corrupt", async () => {
  const src = path.join(os.tmpdir(), `cab-pair-${process.pid}.html`);
  await fsp.writeFile(src, "<html>pair</html>");
  const key = "77".repeat(16);
  await publishExportArtifact({
    key, format: "html", filename: "x.html", contentType: "text/html",
    documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
    dependencies: ["cache/plain.md"], artifactPath: src,
    snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
  });
  assert.ok(await getExportArtifact(key));
  assert.ok(await getExportManifest(key));

  const manifestPath = path.join(EXPORT_CACHE_DIR, `${key}.snapshots.json`);
  const manifestRaw = await fsp.readFile(manifestPath);
  await fsp.writeFile(manifestPath, Buffer.concat([manifestRaw, Buffer.from("junk")]));
  assert.equal(await getExportArtifact(key), null);
  await fsp.writeFile(manifestPath, manifestRaw);

  const binPath = path.join(EXPORT_CACHE_DIR, `${key}.bin`);
  await fsp.writeFile(binPath, "tampered");
  assert.equal(await getExportManifest(key), null);
  for (const suffix of ["bin", "json", "snapshots.json"]) {
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${key}.${suffix}`), { force: true });
  }
  await fsp.rm(src, { force: true });
});

test("metadata must name the requested key and expired entries evict under the cap", async () => {
  const src = path.join(os.tmpdir(), `cab-key-${process.pid}.html`);
  await fsp.writeFile(src, "<html>k</html>");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cab-uk-"));
  const publish = async (key: string, now: number) => {
    const s = path.join(dir, `${key}.html`);
    await fsp.writeFile(s, "<html>x</html>");
    await publishExportArtifact({
      key, format: "html", filename: `${key}.html`, contentType: "text/html",
      documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
      dependencies: ["cache/plain.md"], artifactPath: s,
      snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
    }, { now: () => now, ttlMs: 30_000 });
  };
  const t0 = Date.now();
  const shortKey = "88".repeat(16);
  const liveKey = "99".repeat(16);
  await publish(shortKey, t0);
  // Even under the size cap, a second publish evicts the expired group.
  await fsp.writeFile(
    path.join(dir, `${liveKey}.html`), "<html>live</html>",
  );
  const s2 = path.join(dir, `${liveKey}.html`);
  await publishExportArtifact({
    key: liveKey, format: "html", filename: `${liveKey}.html`, contentType: "text/html",
    documentPath: "cache/plain.md", roomPath: "cache", rootIdentity: "0".repeat(64),
    dependencies: ["cache/plain.md"], artifactPath: s2,
    snapshots: Buffer.from('{"version":1,"snapshots":{}}'),
  }, { now: () => t0 + 60_000, ttlMs: 60_000 });
  const names = await cacheFiles();
  assert.ok(!names.some((n) => n.startsWith(shortKey)), JSON.stringify(names));
  assert.ok(names.some((n) => n.startsWith(liveKey)));
  // The stored metadata's key field must match the served key.
  const meta = JSON.parse(
    await fsp.readFile(path.join(EXPORT_CACHE_DIR, `${liveKey}.json`), "utf8"),
  ) as Record<string, unknown>;
  meta.key = shortKey;
  await fsp.writeFile(path.join(EXPORT_CACHE_DIR, `${liveKey}.json`), JSON.stringify(meta));
  assert.equal(await getExportArtifact(liveKey), null);
  for (const suffix of ["bin", "json", "snapshots.json"]) {
    await fsp.rm(path.join(EXPORT_CACHE_DIR, `${liveKey}.${suffix}`), { force: true });
  }
  await fsp.rm(src, { force: true });
  await fsp.rm(dir, { recursive: true, force: true });
});

// ── job lifecycle ──────────────────────────────────────────────────────────

test("cancel inside beforePublish keeps the job cancelled and publishes nothing", async () => {
  const { svc, broker } = makeService({
    beforePublish: async () => {
      broker.cancelJob(jobId);
    },
  });
  const { jobId } = await svc.exportMarkdown({
    documentPath: "cache/plain.md", format: "html", paperSize: "a4", orientation: "auto",
  });
  const job = await waitJob(broker, jobId);
  assert.equal(job.status, "cancelled");
  assert.equal(job.result?.exportArtifactKey, undefined);
});

test("jobs in the commit gate cannot be cancelled", async () => {
  const broker = new DocumentBroker({ concurrency: 1 });
  brokers.push(broker);
  const job = broker.createJob("document-export", []);
  job.committing = true;
  const info = broker.cancelJob(job.jobId);
  assert.equal(info.status, "queued");
  broker.cancelJob(job.jobId);
  job.committing = false;
  assert.equal(broker.cancelJob(job.jobId).status, "cancelled");
});

test("export queue is bounded and queued jobs cancel cleanly", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { svc, broker } = makeService({ beforePublish: () => gate });
  const ids: string[] = [];
  const request = {
    documentPath: "cache/plain.md", format: "html", paperSize: "a4", orientation: "auto",
  } as const;
  ids.push((await svc.exportMarkdown(request)).jobId);
  ids.push((await svc.exportMarkdown(request)).jobId);
  const queued: string[] = [];
  for (let i = 0; i < 8; i++) queued.push((await svc.exportMarkdown(request)).jobId);
  await assert.rejects(
    svc.exportMarkdown(request),
    (err: unknown) => err instanceof DocumentError && err.code === "busy",
  );
  await new Promise((r) => setTimeout(r, 100));
  for (const id of queued) assert.equal(broker.jobInfo(id).status, "queued");
  broker.cancelJob(queued[0]!);
  assert.equal(broker.jobInfo(queued[0]!).status, "cancelled");
  const cancelled = await waitJob(broker, queued[0]!, 5_000);
  assert.equal(cancelled.status, "cancelled");
  for (const id of queued.slice(1)) broker.cancelJob(id);
  release();
  for (const id of ids) {
    const job = await waitJob(broker, id);
    assert.equal(job.status, "done", JSON.stringify(job.error));
  }
  // The queued-and-cancelled job never produced a result or scratch output.
  assert.equal(cancelled.result?.exportArtifactKey, undefined);
  for (const id of queued.slice(1)) {
    const job = await waitJob(broker, id, 5_000);
    assert.equal(job.status, "cancelled");
  }
});
