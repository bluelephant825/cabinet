"use client";

import React, { Suspense, lazy } from "react";

type Loader<P> = () => Promise<{ default: React.ComponentType<P> } | React.ComponentType<P>>;

interface DynamicOptions {
  ssr?: boolean;
  loading?: () => React.ReactNode;
}

export default function dynamic<P extends object = Record<string, unknown>>(
  loader: Loader<P>,
  options?: DynamicOptions,
): React.ComponentType<P> {
  const LazyComp = lazy(async () => {
    const mod = await loader();
    if (typeof mod === "function") {
      return { default: mod };
    }
    return mod;
  });

  const Loading = options?.loading;

  return function DynamicComponent(props: P) {
    return (
      <Suspense fallback={Loading ? <Loading /> : null}>
        <LazyComp {...props} />
      </Suspense>
    );
  };
}
