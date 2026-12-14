"use client";

import { useMemo, useState, useEffect, type ReactNode } from "react";
import { Archive, Globe, Layout, Maximize, Minimize } from "lucide-react";
import { HeaderActions } from "@/components/layout/header-actions";
import { VersionHistory } from "@/components/editor/version-history";
import { NavArrows } from "@/components/layout/nav-arrows";
import { ReturnToChip } from "@/components/layout/return-to-chip";
import { ViewerBreadcrumb } from "@/components/layout/viewer-breadcrumb";
import { NewTaskButton } from "@/components/composer/new-task-button";
import { PanelsDropdown } from "@/components/layout/panels-dropdown";
import { useAppStore } from "@/stores/app-store";
import { useTreeStore } from "@/stores/tree-store";
import { useLocale } from "@/i18n/use-locale";
import { findNodeByPath } from "@/lib/cabinets/tree";
import {
  subscribeFullscreenChange,
  toggleFullscreenFocus,
} from "@/lib/fullscreen-focus";
import { cn } from "@/lib/utils";

function ToolbarSpacer() {
  return <div className="h-4 w-px bg-border/40 shrink-0 mx-1" aria-hidden="true" />;
}

/**
 * Unified toolbar used by every file viewer (PDF, CSV, source, office, media,
 * mermaid, image, embedded website/app, and the markdown editor). Replaces the
 * former stack of ReturnToBanner + separate breadcrumb row + per-viewer title
 * chip with a single row:
 *
 *   [Back to …]  [breadcrumb > file] [BADGE] [sublabel]        [actions] [HeaderActions]
 *
 * Pass viewer-specific actions (Wrap/Copy/Download/Raw etc.) as `children` —
 * they render immediately before the global `HeaderActions`.
 */
/**
 * Fullscreen "focus" toggle shared by the viewer toolbar and the cabinet
 * dashboard header. Collapses the side panels while in focus and restores
 * them on exit.
 */
export function ViewerFocusButton() {
  const { t } = useLocale();
  const [inFullscreen, setInFullscreen] = useState(false);

  useEffect(() => subscribeFullscreenChange(setInFullscreen), []);

  const handleFocus = async () => {
    try {
      await toggleFullscreenFocus();
    } catch (error) {
      console.error(error);
    }
  };

  return (
    <button
      aria-label={inFullscreen ? t("editor:header.exitFocus") : t("editor:header.focus")}
      title={inFullscreen ? `${t("editor:header.exitFocus")} (Esc)` : t("editor:header.focus")}
      onClick={handleFocus}
      className="inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer text-foreground/80"
    >
      {inFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
    </button>
  );
}

/**
 * Edit/browse/canvas mode switcher shared by the viewer toolbar and the
 * cabinet dashboard header. Shows the two modes that are not active.
 */
export function ViewerModeButtons({ path }: { path?: string }) {
  const { t } = useLocale();
  const appMode = useAppStore((s) => s.appMode);
  const setAppMode = useAppStore((s) => s.setAppMode);
  const setSidebarDrawer = useAppStore((s) => s.setSidebarDrawer);

  const nodes = useTreeStore((s) => s.nodes);
  const selectedPath = useTreeStore((s) => s.selectedPath);
  const sourcePath = path || selectedPath;
  const sourceNode = useMemo(
    () => (sourcePath ? findNodeByPath(nodes, sourcePath) : null),
    [nodes, sourcePath]
  );

  // Only pass a file-derived URL into Browser view for content that is
  // actually hosted/previewed as a web page or browser editor (websites, apps,
  // standalone HTML, draw.io/Excalidraw, 3D models, media player). Native files
  // such as Markdown, CSV, PDF, Office docs, and Mermaid diagrams stay in their
  // dedicated viewers so switching to Browse mode preserves the user's open web
  // tabs instead of loading or downloading raw assets.
  const browseModeUrl = useMemo(() => {
    if (!sourcePath) return null;
    const lower = sourcePath.toLowerCase();
    if (lower.endsWith(".glb") || lower.endsWith(".gltf")) {
      return "/threejs-editor/index.html";
    }
    const isVideo = lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".ogg");
    const isAudio = lower.endsWith(".mp3") || lower.endsWith(".wav") || lower.endsWith(".m4a") || lower.endsWith(".aac");
    if (isVideo || isAudio) {
      const filename = sourcePath.split("/").pop() || "Media";
      return `/media-player?path=${encodeURIComponent(sourcePath)}&type=${isVideo ? "video" : "audio"}&title=${encodeURIComponent(filename)}`;
    }
    const assetUrl = `/api/assets/${sourcePath.split("/").map(encodeURIComponent).join("/")}`;
    if (sourceNode?.type === "website" || sourceNode?.type === "app") {
      return `${assetUrl}/index.html`;
    }
    if (sourceNode?.type === "drawio") {
      return `${window.location.origin}/drawio/editor.html?path=${sourcePath}`;
    }
    if (sourceNode?.type === "excalidraw") {
      return `${window.location.origin}/excalidraw/editor?path=${sourcePath}`;
    }
    if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      return assetUrl;
    }
    return null;
  }, [sourcePath, sourceNode?.type]);

  const openEditMode = () => {
    setSidebarDrawer("data");
    setAppMode("edit");
  };

  const openCanvasMode = () => {
    setSidebarDrawer("data");
    setAppMode("canvas");
  };

  const openBrowseMode = () => {
    setSidebarDrawer("tabs");
    setAppMode(
      "browse",
      useAppStore.getState().section.type === "page" ? browseModeUrl ?? undefined : undefined,
    );
  };

  return (
    <>
      {appMode === "edit" && (
        <>
          <button
            aria-label={t("editor:header.browseMode")}
            title={t("editor:header.browseMode")}
            onClick={openBrowseMode}
            className="inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
          >
            <Globe className="h-4 w-4" />
          </button>
          <button
            aria-label={t("editor:header.canvasMode")}
            title={t("editor:header.canvasMode")}
            onClick={openCanvasMode}
            className="inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
          >
            <Layout className="h-4 w-4" />
          </button>
        </>
      )}
      {appMode === "browse" && (
        <>
          <button
            aria-label={t("editor:header.editMode")}
            title={t("editor:header.editMode")}
            onClick={openEditMode}
            className="inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
          >
            <Archive className="h-4 w-4" />
          </button>
          <button
            aria-label={t("editor:header.canvasMode")}
            title={t("editor:header.canvasMode")}
            onClick={openCanvasMode}
            className="inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
          >
            <Layout className="h-4 w-4" />
          </button>
        </>
      )}
      {appMode === "canvas" && (
        <>
          <button
            aria-label={t("editor:header.editMode")}
            title={t("editor:header.editMode")}
            onClick={openEditMode}
            className="inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
          >
            <Archive className="h-4 w-4" />
          </button>
          <button
            aria-label={t("editor:header.browseMode")}
            title={t("editor:header.browseMode")}
            onClick={openBrowseMode}
            className="inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
          >
            <Globe className="h-4 w-4" />
          </button>
        </>
      )}
    </>
  );
}

export function ViewerToolbar({
  path,
  badge,
  sublabel,
  showBreadcrumb = true,
  leading,
  children,
  className,
  showModeButtons = true,
}: {
  path?: string;
  badge?: string;
  sublabel?: string;
  showBreadcrumb?: boolean;
  /** Extra leading element (e.g. a viewer's own Back button for full-screen mode). */
  leading?: ReactNode;
  children?: ReactNode;
  className?: string;
  showModeButtons?: boolean;
}) {
  return (
    <header
      className={cn(
        "viewer-toolbar font-ui flex shrink-0 items-center justify-between gap-x-3 gap-y-2 px-3 py-1.5 text-xs transition-[padding] duration-200 md:h-10 md:py-0 bg-(--gutter)",
        className
      )}
      style={{ paddingInlineStart: `calc(1rem + var(--sidebar-toggle-offset, 0px))` }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <ReturnToChip />
        {leading}
        {showBreadcrumb && path ? <ViewerBreadcrumb path={path} /> : null}
        {badge && (
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground/50">
            {badge}
          </span>
        )}
        {sublabel && (
          <span className="hidden shrink-0 text-xs text-muted-foreground/40 sm:inline">
            {sublabel}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {/* Navigation icons group */}
        <NavArrows />

        {/* Spacer between Navigation and Document groups */}
        <ToolbarSpacer />

        {/* Document icons group (Download, Fullscreen, History) */}
        {children}
        {path && <ViewerFocusButton />}
        {path ? <VersionHistory path={path} /> : null}

        {/* Spacer between Document and Workspace groups */}
        <ToolbarSpacer />

        {/* Workspace icons group (Browser, Canvas, Search) */}
        {showModeButtons ? <ViewerModeButtons path={path} /> : null}
        <HeaderActions />

        {/* Spacer between Workspace and Panels/Actions groups */}
        <ToolbarSpacer />

        {/* Panels / Actions group (+ ▾ Create menu, Sidebars ▾ Panels dropdown) */}
        <NewTaskButton />
        <ToolbarSpacer />
        <PanelsDropdown />
      </div>
    </header>
  );
}
