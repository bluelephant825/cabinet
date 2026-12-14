import test from "node:test";
import assert from "node:assert/strict";
import { createVisiblePoller, type PollOutcome } from "@/lib/async/visible-poller";

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();

  const setTimer = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { due: now + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  const clearTimer = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as typeof clearTimeout;

  const advance = async (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, entry] of timers) {
        if (entry.due <= target && entry.due < earliestDue) {
          earliestDue = entry.due;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      now = entry.due;
      entry.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    now = target;
  };

  return { setTimer, clearTimer, advance };
}

test("slow responses never overlap per key and resume after completion", async () => {
  const clock = createFakeClock();
  let calls = 0;
  let resolveFirst!: () => void;

  const poller = createVisiblePoller({
    key: "job-1",
    intervalMs: 500,
    enabled: true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    poll: async () => {
      calls++;
      if (calls === 1) {
        await new Promise<void>((r) => {
          resolveFirst = r;
        });
      }
      return "continue";
    },
  });

  poller.start();
  assert.equal(calls, 1);
  assert.equal(poller.isInFlight(), true);

  // Even after 2000ms while first request is still pending, no second request fires.
  await clock.advance(2000);
  assert.equal(calls, 1);

  resolveFirst();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.isInFlight(), false);

  await clock.advance(500);
  assert.equal(calls, 2);

  poller.stop();
});

test("stopping or switching keys aborts in-flight reads and ignores late responses", async () => {
  const clock = createFakeClock();
  let aborted = false;
  let appliedKey: string | null = null;
  let resolveOld!: (v: PollOutcome) => void;

  const oldPoller = createVisiblePoller({
    key: "job-old",
    intervalMs: 500,
    enabled: true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    poll: (signal, key) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<PollOutcome>((resolve) => {
        resolveOld = (v) => {
          if (!signal.aborted) appliedKey = key;
          resolve(v);
        };
      });
    },
  });

  oldPoller.start();
  oldPoller.stop();
  assert.equal(aborted, true);

  // Late response from aborted job must not apply or schedule follow-up ticks
  resolveOld("continue");
  await clock.advance(2000);
  assert.equal(appliedKey, null);
});

test("pauses when hidden, refreshes immediately on return, backs off on failures, and stops on terminal state", async () => {
  const clock = createFakeClock();
  let visible = true;
  let calls = 0;
  let mode: "fail" | "ok" | "stop" = "fail";

  const poller = createVisiblePoller({
    key: "job-backoff",
    intervalMs: 500,
    maxBackoffMs: 4000,
    enabled: true,
    isVisible: () => visible,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    poll: async () => {
      calls++;
      if (mode === "fail") throw new Error("network down");
      return mode === "stop" ? "stop" : "continue";
    },
  });

  poller.start();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(poller.getFailures(), 1);

  // First backoff = 500 * 2^1 = 1000ms (so 500ms should not fire yet)
  await clock.advance(500);
  assert.equal(calls, 1);
  await clock.advance(500);
  assert.equal(calls, 2);
  assert.equal(poller.getFailures(), 2);

  // Network recovers on next tick (2000ms backoff)
  mode = "ok";
  await clock.advance(2000);
  assert.equal(calls, 3);
  assert.equal(poller.getFailures(), 0);

  // Tab hidden -> zero polls while hidden
  visible = false;
  poller.notifyHidden();
  await clock.advance(5000);
  assert.equal(calls, 3);

  // Tab becomes visible -> immediate catch-up fetch and sees terminal "stop"
  mode = "stop";
  visible = true;
  poller.notifyVisible();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 4);

  // Terminal state halts further polling
  await clock.advance(5000);
  assert.equal(calls, 4);

  poller.stop();
});
