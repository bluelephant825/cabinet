import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataParent = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-charts-svc-"));
fs.cpSync(path.join("test", "support", "fixtures", "seed-cabinet"), dataParent, { recursive: true });
process.env.CABINET_DATA_DIR = dataParent;
process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
process.env.CABINET_DOC_TEST_OPS = "1";

let DATA_DIR: typeof import("../src/lib/storage/path-utils").DATA_DIR;
let CABINET_INTERNAL_DIR: typeof import("../src/lib/storage/path-utils").CABINET_INTERNAL_DIR;
let ChartService: typeof import("../server/documents/charts/service").ChartService;
let DocumentBroker: typeof import("../server/documents/broker").DocumentBroker;
let DocumentError: typeof import("../src/lib/documents/errors").DocumentError;
type ChartInput = import("../src/lib/charts/types").ChartInput;
type DocumentBroker = import("../server/documents/broker").DocumentBroker;
type ChartService = import("../server/documents/charts/service").ChartService;
type DocumentError = import("../src/lib/documents/errors").DocumentError;
type DocumentChangeEvent = import("../server/documents/service").DocumentChangeEvent;
type JobInfo = import("../src/lib/documents/types").JobInfo;

const INLINE_SPEC: ChartInput = {
  version: 1,
  type: "bar",
  title: "Svc chart",
  data: { categories: ["A", "B"], series: [{ name: "s", values: [1, 2] }] },
};
const CSV = "quarter,rev\nQ1,10\nQ2,20\n";

const brokers: DocumentBroker[] = [];
const services: ChartService[] = [];
function makeService(opts: ConstructorParameters<typeof ChartService>[2] = {}) {
  const broker = new DocumentBroker({ concurrency: 2 });
  brokers.push(broker);
  const events: DocumentChangeEvent[] = [];
  const svc = new ChartService(broker, (e) => events.push(e), opts);
  services.push(svc);
  return { svc, broker, events };
}

async function waitJob(broker: DocumentBroker, jobId: string, timeoutMs = 120_000): Promise<JobInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = broker.jobInfo(jobId);
    if (info.status === "done" || info.status === "failed" || info.status === "cancelled") return info;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timed out (${info.status})`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

test.before(async () => {
  ({ DATA_DIR, CABINET_INTERNAL_DIR } = await import("../src/lib/storage/path-utils"));
  ({ ChartService } = await import("../server/documents/charts/service"));
  ({ DocumentBroker } = await import("../server/documents/broker"));
  ({ DocumentError } = await import("../src/lib/documents/errors"));
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "report.mdx"), "# R\n");
  await fsp.mkdir(path.join(DATA_DIR, "data"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "data", "sales.csv"), CSV);
});

test.after(async () => {
  for (const svc of services) {
    for (const job of (svc as unknown as { broker: DocumentBroker }).broker.jobs.values()) {
      if (job.status === "queued" || job.status === "running") {
        (svc as unknown as { broker: DocumentBroker }).broker.cancelJob(job.jobId);
      }
    }
  }
  for (const b of brokers) await b.shutdown().catch(() => {});
  await fsp.rm(dataParent, { recursive: true, force: true });
  await fsp.rm(path.join(CABINET_INTERNAL_DIR, "documents", "charts"), { recursive: true, force: true });
});

test("create writes .chart.json and never overwrites", async () => {
  const { svc } = makeService();
  const created = await svc.create({ virtualPath: "charts/new.chart.json", spec: INLINE_SPEC });
  assert.ok(created.revision);
  const written = JSON.parse(
    await fsp.readFile(path.join(DATA_DIR, "charts", "new.chart.json"), "utf8"),
  );
  assert.equal(written.type, "bar");
  await assert.rejects(
    svc.create({ virtualPath: "charts/new.chart.json", spec: INLINE_SPEC }),
    (e: unknown) => e instanceof DocumentError && e.code === "conflict",
  );
  await assert.rejects(
    svc.create({ virtualPath: "charts/bad.png", spec: INLINE_SPEC }),
    (e: unknown) => e instanceof DocumentError && e.code === "invalid",
  );
  await assert.rejects(
    svc.create({ virtualPath: "charts/ref.chart.json", spec: { version: 1, src: "other.chart.json" } }),
    (e: unknown) => e instanceof DocumentError && e.code === "invalid",
  );
});

test("update requires baseRevision and an existing file", async () => {
  const { svc } = makeService();
  await assert.rejects(
    svc.update({ virtualPath: "charts/new.chart.json", spec: INLINE_SPEC, baseRevision: "" }),
    (e: unknown) => e instanceof DocumentError && e.code === "invalid",
  );
  await assert.rejects(
    svc.update({ virtualPath: "charts/missing.chart.json", spec: INLINE_SPEC, baseRevision: "sha256:x" }),
    (e: unknown) => e instanceof DocumentError && e.code === "not-found",
  );
  const created = await svc.create({ virtualPath: "charts/up.chart.json", spec: INLINE_SPEC });
  await assert.rejects(
    svc.update({ virtualPath: "charts/up.chart.json", spec: INLINE_SPEC, baseRevision: "sha256:stale" }),
    (e: unknown) => e instanceof DocumentError && e.code === "conflict",
  );
  const updated = await svc.update({
    virtualPath: "charts/up.chart.json",
    spec: { ...INLINE_SPEC, title: "Updated" } as ChartInput,
    baseRevision: created.revision,
  });
  assert.notEqual(updated.revision, created.revision);
});

test("failed create validates before commit and fires no change event", async () => {
  const { svc, events } = makeService();
  await assert.rejects(
    svc.create({ virtualPath: "charts/bad.chart.json", spec: { version: 1, type: "bar" } as ChartInput }),
    (e: unknown) => e instanceof DocumentError,
  );
  assert.equal(events.length, 0);
  assert.equal(await fsp.access(path.join(DATA_DIR, "charts", "bad.chart.json")).then(() => true, () => false), false);
});

test("svg render produces a cached artifact + snapshot", async () => {
  const { svc, broker } = makeService();
  const { jobId } = await svc.render({
    input: INLINE_SPEC, documentPath: "report.mdx", format: "svg", width: 640, height: 360,
  });
  const info = await waitJob(broker, jobId);
  assert.equal(info.status, "done", JSON.stringify(info.error));
  const key = info.result?.chartArtifactKey;
  assert.ok(key && /^[a-f0-9]{64}$/.test(key));
  assert.equal(info.result?.snapshotId?.length, 64);
  assert.equal(info.result?.format, "svg");
  const artifact = await svc.artifact(key!);
  assert.equal(artifact.contentType, "image/svg+xml");
  const bytes = await fsp.readFile(artifact.absPath);
  assert.ok(bytes.toString("utf8").includes("<svg"));
  const snap = await svc.artifactSnapshot(key!);
  assert.deepEqual(snap.chart.data, INLINE_SPEC.data);
  assert.equal(snap.id, info.result?.snapshotId);
});

test("png render produces png artifact bytes", async () => {
  const { svc, broker } = makeService();
  const { jobId } = await svc.render({
    input: INLINE_SPEC, documentPath: "report.mdx", format: "png", width: 640, height: 360,
  });
  const info = await waitJob(broker, jobId);
  assert.equal(info.status, "done", JSON.stringify(info.error));
  const artifact = await svc.artifact(info.result!.chartArtifactKey!);
  assert.equal(artifact.contentType, "image/png");
  const bytes = await fsp.readFile(artifact.absPath);
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test("artifact key guard rejects malformed keys", async () => {
  const { svc } = makeService();
  await assert.rejects(svc.artifact("not-a-key"), (e: unknown) => e instanceof DocumentError && e.code === "invalid");
  await assert.rejects(svc.artifact("../etc/passwd"), (e: unknown) => e instanceof DocumentError && e.code === "invalid");
  await assert.rejects(
    svc.artifact("a".repeat(64)),
    (e: unknown) => e instanceof DocumentError && e.code === "not-found",
  );
});

test("render job result carries metadata only, no image bytes over IPC", async () => {
  const { svc, broker } = makeService();
  const { jobId } = await svc.render({ input: INLINE_SPEC, documentPath: "report.mdx", format: "svg" });
  const info = await waitJob(broker, jobId);
  assert.equal(info.status, "done", JSON.stringify(info.error));
  for (const key of Object.keys(info.result ?? {})) {
    assert.ok(
      ["chartArtifactKey", "snapshotId", "format", "width", "height", "size", "cached"].includes(key),
      `unexpected result field ${key}`,
    );
  }
});

test("job cancel kills the render mid-flight and writes nothing", async () => {
  const { svc, broker } = makeService({ testDelayMs: 8_000 });
  const { jobId } = await svc.render({
    input: INLINE_SPEC, documentPath: "report.mdx", format: "svg", width: 641, height: 361,
  });
  broker.cancelJob(jobId);
  const info = await waitJob(broker, jobId, 30_000);
  assert.equal(info.status, "cancelled");
  assert.equal(info.result, undefined);
});

test("deadline seam cancels an over-time render", async () => {
  const { svc, broker } = makeService({ renderDeadlineMs: 120, testDelayMs: 8_000 });
  const { jobId } = await svc.render({
    input: INLINE_SPEC, documentPath: "report.mdx", format: "svg", width: 642, height: 362,
  });
  const info = await waitJob(broker, jobId, 30_000);
  assert.equal(info.status, "cancelled");
});

test("export commits sanitized bytes, respects revision, records change", async () => {
  const { svc, broker, events } = makeService();
  const { jobId } = await svc.export({
    input: INLINE_SPEC,
    documentPath: "report.mdx",
    format: "svg",
    destinationVirtualPath: "out/chart.svg",
  });
  const info = await waitJob(broker, jobId);
  assert.equal(info.status, "done", JSON.stringify(info.error));
  assert.deepEqual(info.result?.createdPaths, ["out/chart.svg"]);
  assert.ok(info.result?.revision);
  const dest = path.join(DATA_DIR, "out", "chart.svg");
  assert.ok((await fsp.readFile(dest, "utf8")).includes("<svg"));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.op, "generate");

  const again = await svc.export({
    input: INLINE_SPEC,
    documentPath: "report.mdx",
    format: "svg",
    destinationVirtualPath: "out/chart.svg",
  });
  const second = await waitJob(broker, again.jobId);
  assert.equal(second.status, "failed");
  assert.equal(second.error?.code, "conflict");

  const withRev = await svc.export({
    input: INLINE_SPEC,
    documentPath: "report.mdx",
    format: "svg",
    destinationVirtualPath: "out/chart.svg",
    baseRevision: info.result!.revision!,
  });
  const third = await waitJob(broker, withRev.jobId);
  assert.equal(third.status, "done", JSON.stringify(third.error));
});

test("export destination must stay in the source document's room", async () => {
  await fsp.mkdir(path.join(DATA_DIR, "roomA"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "roomA", ".cabinet"), "kind: room\nname: A\n");
  await fsp.writeFile(path.join(DATA_DIR, "roomA", "doc.md"), "# A\n");
  const { svc } = makeService();
  await assert.rejects(
    svc.export({
      input: INLINE_SPEC,
      documentPath: "roomA/doc.md",
      format: "svg",
      destinationVirtualPath: "out/chart2.svg",
    }),
    (e: unknown) => e instanceof DocumentError && e.code === "unauthorized",
  );
});

test("identical inline charts under different documents do not share artifact scope", async () => {
  await fsp.writeFile(path.join(DATA_DIR, "other.mdx"), "# O\n");
  const { svc, broker } = makeService();
  const a = await svc.render({
    input: INLINE_SPEC, documentPath: "report.mdx", format: "svg", width: 700, height: 400,
  });
  const b = await svc.render({
    input: INLINE_SPEC, documentPath: "other.mdx", format: "svg", width: 700, height: 400,
  });
  const [ia, ib] = await Promise.all([waitJob(broker, a.jobId), waitJob(broker, b.jobId)]);
  assert.equal(ia.status, "done", JSON.stringify(ia.error));
  assert.equal(ib.status, "done", JSON.stringify(ib.error));
  assert.notEqual(ia.result?.chartArtifactKey, ib.result?.chartArtifactKey);
});

test("create validates dataSource parse and bindings against the prospective file", async () => {
  const { svc, events } = makeService();
  const good = await svc.create({
    virtualPath: "charts/with-data.chart.json",
    spec: {
      version: 1,
      type: "bar",
      dataSource: { kind: "csv", path: "../data/sales.csv", bindings: { category: "quarter", value: "rev" } },
    },
  });
  assert.ok(good.revision);
  await assert.rejects(
    svc.create({
      virtualPath: "charts/badbind.chart.json",
      spec: {
        version: 1,
        type: "bar",
        dataSource: { kind: "csv", path: "../data/sales.csv", bindings: { category: "quarter", value: "nope" } },
      },
    }),
    (e: unknown) => e instanceof DocumentError && (e.code === "invalid" || e.code === "not-found"),
  );
  await assert.rejects(
    svc.create({
      virtualPath: "charts/missingsrc.chart.json",
      spec: {
        version: 1,
        type: "bar",
        dataSource: { kind: "csv", path: "../data/missing.csv", bindings: { category: "a", value: "b" } },
      },
    }),
    (e: unknown) => e instanceof DocumentError && e.code === "not-found",
  );
  const writes = events.filter((e) => e.op === "save");
  assert.equal(writes.length, 1);
});

test("destinations symlinked into a named room are rejected for root callers", async () => {
  await fsp.mkdir(path.join(DATA_DIR, "roomS"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "roomS", ".cabinet"), "kind: room\nname: S\n");
  await fsp.writeFile(path.join(DATA_DIR, "roomS", "target.chart.json"), "{}\n");
  await fsp.writeFile(path.join(DATA_DIR, "roomS", "target.svg"), "<svg/>\n");
  await fsp.symlink(
    path.join(DATA_DIR, "roomS", "target.chart.json"),
    path.join(DATA_DIR, "charts", "linked.chart.json"),
  );
  await fsp.symlink(
    path.join(DATA_DIR, "roomS", "target.svg"),
    path.join(DATA_DIR, "linked-export.svg"),
  );
  const { svc } = makeService();
  await assert.rejects(
    svc.create({ virtualPath: "charts/linked.chart.json", spec: INLINE_SPEC }),
    (e: unknown) => e instanceof DocumentError && e.code === "unauthorized",
  );
  await assert.rejects(
    svc.update({ virtualPath: "charts/linked.chart.json", spec: INLINE_SPEC, baseRevision: "sha256:x" }),
    (e: unknown) => e instanceof DocumentError && e.code === "unauthorized",
  );
  await assert.rejects(
    svc.export({
      input: INLINE_SPEC,
      documentPath: "report.mdx",
      format: "svg",
      destinationVirtualPath: "linked-export.svg",
    }),
    (e: unknown) => e instanceof DocumentError && e.code === "unauthorized",
  );
});

test("cancel while the export waits on the destination lock commits nothing", async () => {
  const { svc, broker, events } = makeService();
  await fsp.mkdir(path.join(DATA_DIR, "out"), { recursive: true });
  const destAbs = path.join(await fsp.realpath(path.join(DATA_DIR, "out")), "locked.svg");
  let release!: () => void;
  const hold = new Promise<void>((r) => {
    release = r;
  });
  const lockHeld = broker.withPathLock(destAbs, () => hold);
  const { jobId } = await svc.export({
    input: INLINE_SPEC,
    documentPath: "report.mdx",
    format: "svg",
    destinationVirtualPath: "out/locked.svg",
  });
  await new Promise((r) => setTimeout(r, 2_500));
  broker.cancelJob(jobId);
  release();
  await lockHeld;
  const info = await waitJob(broker, jobId, 30_000);
  assert.equal(info.status, "cancelled");
  assert.equal(await fsp.stat(destAbs).then(() => true, () => false), false);
  assert.equal(events.length, 0);
});

test("cancel during the commit boundary cannot cancel a committing job", async () => {
  let cancelInfo: JobInfo | undefined;
  const { svc, broker, events } = makeService({
    commitHook: async (job) => {
      cancelInfo = broker.cancelJob(job.jobId);
    },
  });
  const { jobId } = await svc.export({
    input: INLINE_SPEC,
    documentPath: "report.mdx",
    format: "svg",
    destinationVirtualPath: "out/committed.svg",
  });
  const info = await waitJob(broker, jobId);
  assert.equal(info.status, "done", JSON.stringify(info.error));
  assert.ok(cancelInfo, "commitHook ran");
  assert.notEqual(cancelInfo!.status, "cancelled");
  assert.equal(events.length, 1);
  assert.ok(info.result?.revision);
  assert.ok(await fsp.stat(path.join(DATA_DIR, "out", "committed.svg")).catch(() => null));
});

test("cache publication failure never loses a committed export", async () => {
  const { svc, broker, events } = makeService({
    publishHook: async () => {
      throw new Error("cache fs wedged");
    },
  });
  const { jobId } = await svc.export({
    input: INLINE_SPEC,
    documentPath: "report.mdx",
    format: "svg",
    width: 733,
    height: 421,
    destinationVirtualPath: "out/nocache.svg",
  });
  const info = await waitJob(broker, jobId);
  assert.equal(info.status, "done", JSON.stringify(info.error));
  assert.ok(info.result?.revision);
  assert.ok(await fsp.stat(path.join(DATA_DIR, "out", "nocache.svg")).catch(() => null));
  assert.equal(events.length, 1);
  await assert.rejects(
    svc.artifact(info.result!.chartArtifactKey!),
    (e: unknown) => e instanceof DocumentError && e.code === "not-found",
  );
});

test("artifact reauthorization applies full chart room policy to recorded sources", async () => {
  const { svc } = makeService();
  const key = "c".repeat(64);
  const dir = path.join(CABINET_INTERNAL_DIR, "documents", "charts");
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${key}.svg`), "<svg/>");
  await fsp.writeFile(path.join(dir, `${key}.snapshot.json`), "{}");
  await fsp.writeFile(
    path.join(dir, `${key}.json`),
    JSON.stringify({
      version: 1,
      key,
      format: "svg",
      snapshotId: "d".repeat(64),
      width: 10,
      height: 10,
      documentPath: "report.mdx",
      sources: [{ path: "roomS/data/y.csv", sha256: "e".repeat(64) }],
      createdAt: new Date().toISOString(),
    }),
  );
  await assert.rejects(
    svc.artifact(key),
    (e: unknown) => e instanceof DocumentError && e.code === "unauthorized",
  );
  const malformed = "f".repeat(64);
  await fsp.writeFile(path.join(dir, `${malformed}.svg`), "<svg/>");
  await fsp.writeFile(path.join(dir, `${malformed}.snapshot.json`), "{}");
  await fsp.writeFile(
    path.join(dir, `${malformed}.json`),
    JSON.stringify({ version: 1, key: malformed, format: "svg", sources: "oops" }),
  );
  await assert.rejects(
    svc.artifact(malformed),
    (e: unknown) => e instanceof DocumentError && e.code === "invalid",
  );
});
