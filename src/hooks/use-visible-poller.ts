import { useEffect, useRef } from "react";
import { createVisiblePoller, type PollOutcome } from "@/lib/async/visible-poller";

export interface UseVisiblePollerOptions {
  /** Logical identity of the polled resource. Changing key aborts stale reads and restarts polling. */
  key: string;
  /** Base polling cadence in milliseconds. */
  intervalMs: number;
  /** Maximum backoff interval in milliseconds on consecutive failures. */
  maxBackoffMs?: number;
  /** Enable/disable polling (e.g. pause while drawer is closed or job is terminal). */
  enabled: boolean;
  /** Whether to poll immediately when enabled or when tab becomes visible. Defaults to `true`. */
  fireImmediately?: boolean;
  /** Async poll callback. Return `"stop"` on terminal state (e.g., completed or 404). */
  poll: (signal: AbortSignal, key: string) => Promise<PollOutcome | void>;
}

/**
 * React hook for single-flight, visibility-aware, abort-safe async polling
 * with exponential backoff and immediate catch-up on return.
 */
export function useVisiblePoller({
  key,
  intervalMs,
  maxBackoffMs,
  enabled,
  fireImmediately = true,
  poll,
}: UseVisiblePollerOptions): void {
  const pollRef = useRef(poll);
  useEffect(() => {
    pollRef.current = poll;
  });

  useEffect(() => {
    if (typeof window === "undefined" || !enabled) return;

    const poller = createVisiblePoller({
      key,
      intervalMs,
      maxBackoffMs,
      enabled: true,
      fireImmediately,
      poll: (signal, currentKey) => pollRef.current(signal, currentKey),
    });

    poller.start();

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        poller.notifyVisible();
      } else {
        poller.notifyHidden();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      poller.stop();
    };
  }, [key, intervalMs, maxBackoffMs, enabled, fireImmediately]);
}
