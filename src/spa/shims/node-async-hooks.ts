/**
 * Minimal browser shim for `node:async_hooks` (`AsyncLocalStorage`) used by
 * vendored `pdfcn` `theme-provider.tsx` when running `takumi-pdf` WASM in the
 * Vite SPA without Node.js.
 */
export class AsyncLocalStorage<T> {
  private current: T | undefined = undefined;

  getStore(): T | undefined {
    return this.current;
  }

  run<R>(store: T, callback: () => R): R {
    const prev = this.current;
    this.current = store;
    try {
      const result = callback();
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
        return (result as unknown as Promise<unknown>).finally(() => {
          this.current = prev;
        }) as unknown as R;
      }
      this.current = prev;
      return result;
    } catch (err) {
      this.current = prev;
      throw err;
    }
  }
}
