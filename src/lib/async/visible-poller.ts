export type PollOutcome = "continue" | "stop" | "error";

export interface VisiblePollerOptions {
  /** Logical identity of the polled resource (e.g. jobId + room). Changing key aborts any in-flight request. */
  key: string;
  /** Base polling cadence in milliseconds. */
  intervalMs: number;
  /** Maximum backoff interval in milliseconds after consecutive errors. Defaults to `Math.max(intervalMs * 8, 30_000)`. */
  maxBackoffMs?: number;
  /** Whether polling is currently enabled (e.g. drawer open & job active). */
  enabled: boolean;
  /** Run immediately when enabled or when becoming visible. Defaults to `true`. */
  fireImmediately?: boolean;
  /** Optional visibility probe (defaults to `document.visibilityState === "visible"`). */
  isVisible?: () => boolean;
  /** Async poll action. Returning `"stop"` halts polling cleanly; throwing or returning `"error"` triggers backoff. */
  poll: (signal: AbortSignal, key: string) => Promise<PollOutcome | void>;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

export interface VisiblePoller {
  start: () => void;
  stop: () => void;
  notifyVisible: () => void;
  notifyHidden: () => void;
  triggerNow: () => void;
  isInFlight: () => boolean;
  getFailures: () => number;
}

/**
 * Single-flight, abort-safe, visibility-aware async poller with exponential
 * backoff and strict key ownership. Slow responses never overlap per key,
 * stale keys are aborted and ignored, and paused UI polling resumes with an
 * immediate catch-up fetch on return.
 */
export function createVisiblePoller(options: VisiblePollerOptions): VisiblePoller {
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;
  const maxBackoffMs = options.maxBackoffMs ?? Math.max(options.intervalMs * 8, 30_000);
  const fireImmediately = options.fireImmediately ?? true;
  const isVisible =
    options.isVisible ??
    (() => (typeof document === "undefined" ? true : document.visibilityState === "visible"));

  let active = false;
  let halted = false;
  let inFlight = false;
  let failures = 0;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;

  const clearScheduled = () => {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  };

  const nextDelay = () => {
    if (failures <= 0) return options.intervalMs;
    const factor = Math.pow(2, Math.min(failures, 6));
    return Math.min(maxBackoffMs, options.intervalMs * factor);
  };

  const scheduleNext = () => {
    clearScheduled();
    if (!active || halted || !options.enabled || !isVisible()) return;
    timer = setTimer(() => {
      timer = undefined;
      void tick();
    }, nextDelay());
  };

  const tick = async () => {
    if (!active || halted || !options.enabled || !isVisible()) return;
    if (inFlight) return;
    clearScheduled();

    const currentGen = ++generation;
    const abortCtrl = new AbortController();
    controller = abortCtrl;
    inFlight = true;

    let outcome: PollOutcome = "continue";
    try {
      const res = await options.poll(abortCtrl.signal, options.key);
      if (abortCtrl.signal.aborted || currentGen !== generation || !active) return;
      outcome = res ?? "continue";
      if (outcome === "error") {
        failures++;
      } else {
        failures = 0;
      }
    } catch {
      if (abortCtrl.signal.aborted || currentGen !== generation || !active) return;
      outcome = "error";
      failures++;
    } finally {
      if (controller === abortCtrl) {
        controller = undefined;
        inFlight = false;
      }
    }

    if (currentGen !== generation || !active) return;
    if (outcome === "stop") {
      halted = true;
      clearScheduled();
      return;
    }
    scheduleNext();
  };

  const start = () => {
    if (active || !options.enabled) return;
    active = true;
    halted = false;
    if (!isVisible()) return;
    if (fireImmediately) {
      void tick();
    } else {
      scheduleNext();
    }
  };

  const stop = () => {
    active = false;
    generation++;
    clearScheduled();
    controller?.abort();
    controller = undefined;
    inFlight = false;
  };

  const notifyHidden = () => {
    clearScheduled();
  };

  const notifyVisible = () => {
    if (!active || halted || !options.enabled || !isVisible()) return;
    if (!inFlight) {
      void tick();
    }
  };

  const triggerNow = () => {
    if (!active || !options.enabled || !isVisible()) return;
    halted = false;
    if (!inFlight) {
      void tick();
    }
  };

  return {
    start,
    stop,
    notifyVisible,
    notifyHidden,
    triggerNow,
    isInFlight: () => inFlight,
    getFailures: () => failures,
  };
}
