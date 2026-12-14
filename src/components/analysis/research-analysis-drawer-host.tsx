"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { useAnalysisStore } from "@/stores/analysis-store";

const LazyResearchAnalysisDrawer = dynamic(
  () =>
    import("@/components/analysis/research-analysis-drawer").then((mod) => ({
      default: mod.ResearchAnalysisDrawer,
    })),
  { ssr: false }
);

/**
 * Defers loading and mounting the Research Analysis drawer until it is opened
 * for the first time, keeping initial SPA boot and closed-drawer idle work at
 * zero. Once opened, the drawer stays mounted so draft, session, job, and
 * close-animation state persist across close/reopen.
 */
export function ResearchAnalysisDrawerHost() {
  const isOpen = useAnalysisStore((s) => s.isOpen);
  const [mounted, setMounted] = useState(isOpen);

  useEffect(() => {
    if (isOpen && !mounted) {
      setMounted(true);
    }
  }, [isOpen, mounted]);

  if (!mounted) return null;
  return <LazyResearchAnalysisDrawer />;
}
