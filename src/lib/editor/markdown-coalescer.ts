export interface MarkdownCoalescerOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  onFlush: () => void;
}

export interface MarkdownCoalescer {
  schedule: () => void;
  flush: () => void;
  cancel: () => void;
  isPending: () => boolean;
}

/**
 * Coalesces expensive ProseMirror -> HTML -> Markdown conversions during rapid
 * typing while guaranteeing a bounded maximum wait and synchronous flush on
 * explicit Save, navigation, mode switches, and teardown.
 */
export function createMarkdownCoalescer(
  options: MarkdownCoalescerOptions
): MarkdownCoalescer {
  const debounceMs = options.debounceMs ?? 180;
  const maxWaitMs = options.maxWaitMs ?? 1000;
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;

  let pending = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (debounceTimer !== undefined) {
      clearTimer(debounceTimer);
      debounceTimer = undefined;
    }
    if (maxWaitTimer !== undefined) {
      clearTimer(maxWaitTimer);
      maxWaitTimer = undefined;
    }
  };

  const flush = () => {
    if (!pending) return;
    pending = false;
    clearTimers();
    options.onFlush();
  };

  const schedule = () => {
    pending = true;
    if (debounceTimer !== undefined) {
      clearTimer(debounceTimer);
    }
    debounceTimer = setTimer(flush, debounceMs);
    if (maxWaitTimer === undefined) {
      maxWaitTimer = setTimer(flush, maxWaitMs);
    }
  };

  const cancel = () => {
    pending = false;
    clearTimers();
  };

  return {
    schedule,
    flush,
    cancel,
    isPending: () => pending,
  };
}
