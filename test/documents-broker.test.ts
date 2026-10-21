import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dataParent = fs.mkdtempSync(path.join(os.tmpdir(), "cabinet-broker-"));
fs.cpSync(path.join("test", "support", "fixtures", "seed-cabinet"), dataParent, { recursive: true });
process.env.CABINET_DATA_DIR = dataParent;
process.env.CABINET_DAEMON_TOKEN ??= "test-doc-token";
process.env.CABINET_DOC_TEST_OPS = "1";

let DocumentBroker: typeof import("../server/documents/broker").DocumentBroker;
type DocumentBroker = import("../server/documents/broker").DocumentBroker;
type DocumentJob = import("../server/documents/broker").DocumentJob;

const brokers: DocumentBroker[] = [];

function makeBroker() {
  const broker = new DocumentBroker({ concurrency: 1 });
  brokers.push(broker);
  return broker;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function internalJob(broker: DocumentBroker, jobId: string): DocumentJob {
  const job = broker.jobs.get(jobId);
  assert.ok(job);
  return job;
}

test.before(async () => {
  ({ DocumentBroker } = await import("../server/documents/broker"));
  const { DATA_DIR } = await import("../src/lib/storage/path-utils");
  await fsp.mkdir(path.join(DATA_DIR, "exp"), { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, "exp", "plain.md"), "# Plain\n\nNo charts.\n");
});

test.after(async () => {
  for (const b of brokers) await b.shutdown().catch(() => {});
  await fsp.rm(dataParent, { recursive: true, force: true });
});

test("cancelling a job kills the worker process group including grandchildren", { timeout: 60_000 }, async () => {
  const broker = makeBroker();
  const job = broker.createJob("test-grandchild");
  const running = broker.run("__grandchild", {}, job).catch((err) => err);

  let grandchildPid = 0;
  let workerPid = 0;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const p = broker.jobInfo(job.jobId).progress;
    if (p && p.page > 0) {
      grandchildPid = p.page;
      workerPid = internalJob(broker, job.jobId).worker?.child.pid ?? 0;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(grandchildPid > 0, "worker should report the grandchild pid");
  assert.ok(workerPid > 0, "job should have a worker");
  assert.ok(alive(grandchildPid));
  assert.ok(alive(workerPid));

  const info = broker.cancelJob(job.jobId);
  assert.equal(info.status, "cancelled");
  await running;

  const goneDeadline = Date.now() + 15_000;
  while (Date.now() < goneDeadline && (alive(grandchildPid) || alive(workerPid))) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(alive(workerPid), false, "worker process must be gone");
  assert.equal(alive(grandchildPid), false, "grandchild process must be gone");
});

test("documentExport jobs recycle the worker on completion", { timeout: 60_000 }, async () => {
  const { DocumentExportService } = await import("../server/documents/charts/document-export");
  const broker = makeBroker();
  const svc = new DocumentExportService(broker);
  const { jobId } = await svc.exportMarkdown({
    documentPath: "exp/plain.md",
    format: "markdown",
    paperSize: "a4",
    orientation: "auto",
  } as never);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const info = broker.jobInfo(jobId);
    if (info.status === "done" || info.status === "failed" || info.status === "cancelled") break;
    if (Date.now() > deadline) throw new Error("export job timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
  const info = broker.jobInfo(jobId);
  assert.equal(info.status, "done", JSON.stringify(info.error));
  assert.equal(broker.stats().workers, 0, "export worker must be recycled");
});
