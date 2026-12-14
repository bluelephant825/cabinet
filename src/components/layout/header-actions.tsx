"use client";

import { Search, Sparkles } from "lucide-react";
import { ToolbarButton } from "@/components/layout/toolbar-button";
import { useAnalysisStore } from "@/stores/analysis-store";

/**
 * Global header actions shared across all file-type toolbars:
 * Search (⌘K) and AI Research & Knowledge Analysis drawer toggle.
 */
export function HeaderActions() {
  const isOpen = useAnalysisStore((s) => s.isOpen);
  const toggle = useAnalysisStore((s) => s.toggle);

  return (
    <>
      <ToolbarButton
        icon={Sparkles}
        label="AI Research"
        title="AI Research & Knowledge Analysis"
        active={isOpen}
        iconOnly
        onClick={toggle}
      />
      <ToolbarButton
        icon={Search}
        label="Search"
        title="Search (⌘K)"
        iconOnly
        onClick={() => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "k", metaKey: true })
          );
        }}
      />
    </>
  );
}
