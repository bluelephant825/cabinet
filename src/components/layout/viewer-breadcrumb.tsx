"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, Cloud, Copy, Home } from "lucide-react";
import { useAppStore } from "@/stores/app-store";
import { useEditorStore } from "@/stores/editor-store";
import { useTreeStore } from "@/stores/tree-store";
import { findNodeByPath } from "@/lib/cabinets/tree";
import { cn } from "@/lib/utils";
import { useLocale } from "@/i18n/use-locale";
import { decodeDrivePath } from "@/lib/google-drive/paths";

function navigateTo(segmentPath: string) {
  useTreeStore.getState().focusPath(segmentPath);
  if (useAppStore.getState().appMode === "browse") {
    useAppStore.getState().setAppMode("edit");
  }
  void useEditorStore.getState().loadPage(segmentPath).catch(() => {});
}

function CopyPathButton({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        // Copy an openable cabinet:// URL, not the bare internal path — the
        // raw data-root-relative string resolves to nothing when pasted (#029).
        void navigator.clipboard
          .writeText(`cabinet://${path}`)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          })
          .catch(() => {});
      }}
      className="ms-0.5 inline-flex shrink-0 items-center rounded p-1 text-muted-foreground/50 hover:bg-muted/60 hover:text-foreground transition-colors"
      title={copied ? "Copied" : "Copy path"}
      aria-label="Copy path"
    >
      {copied ? (
        <Check className="h-3 w-3 text-emerald-600" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </button>
  );
}

type BreadcrumbDisplayMode = "full" | "parent-path" | "parent-only";

export function pickBreadcrumbDisplayMode(args: {
  availableWidth: number;
  fullWidth: number;
  parentPathWidth: number;
  hasAncestors: boolean;
}): BreadcrumbDisplayMode {
  const { availableWidth, fullWidth, parentPathWidth, hasAncestors } = args;
  if (!hasAncestors || availableWidth <= 0) return "full";
  if (fullWidth <= availableWidth) return "full";
  if (parentPathWidth <= availableWidth) return "parent-path";
  return "parent-only";
}

function LocalViewerBreadcrumb({
  path,
  className,
}: {
  path: string;
  className?: string;
}) {
  const navRef = useRef<HTMLElement>(null);
  const fullMeasureRef = useRef<HTMLDivElement>(null);
  const parentMeasureRef = useRef<HTMLDivElement>(null);
  const [displayMode, setDisplayMode] = useState<BreadcrumbDisplayMode>("full");

  const segments = path.split("/").filter(Boolean);
  const nodes = useTreeStore((s) => s.nodes);

  const labelFor = (segPath: string, seg: string) => {
    const node = findNodeByPath(nodes, segPath);
    return node?.frontmatter?.title || node?.name || seg;
  };

  const leafNode = segments.length > 0 ? findNodeByPath(nodes, path) : null;
  const leafTitle =
    leafNode?.frontmatter?.title ||
    leafNode?.name ||
    segments[segments.length - 1] ||
    "";

  // Ancestors = every segment except the leaf. A deep path collapses its middle
  // into a single "…" (jumping to the grandparent, tooltip lists what's hidden)
  // so an overloaded breadcrumb stays one tidy line instead of wrapping.
  const ancestors = segments.slice(0, -1);
  type Crumb =
    | { kind: "seg"; key: string; path: string; label: string }
    | { kind: "gap"; key: string; hiddenLabel: string; jumpPath: string };
  let crumbs: Crumb[];
  if (ancestors.length > 3) {
    const firstPath = segments[0];
    const parentPath = ancestors.join("/");
    const jumpPath = segments.slice(0, ancestors.length - 1).join("/");
    const hiddenLabel = ancestors
      .slice(1, -1)
      .map((seg, i) => labelFor(segments.slice(0, i + 2).join("/"), seg))
      .join(" / ");
    crumbs = [
      { kind: "seg", key: firstPath, path: firstPath, label: labelFor(firstPath, segments[0]) },
      { kind: "gap", key: "__gap", hiddenLabel, jumpPath },
      { kind: "seg", key: parentPath, path: parentPath, label: labelFor(parentPath, ancestors[ancestors.length - 1]) },
    ];
  } else {
    crumbs = ancestors.map((seg, i) => {
      const p = segments.slice(0, i + 1).join("/");
      return { kind: "seg" as const, key: p, path: p, label: labelFor(p, seg) };
    });
  }

  const parentCrumb =
    ancestors.length > 0
      ? {
          path: ancestors.join("/"),
          label: labelFor(ancestors.join("/"), ancestors[ancestors.length - 1]),
        }
      : null;

  const fullPathTooltip = [...ancestors.map((seg, i) => labelFor(segments.slice(0, i + 1).join("/"), seg)), leafTitle]
    .filter(Boolean)
    .join(" / ");

  const measureKey = `${path}|${fullPathTooltip}`;

  useLayoutEffect(() => {
    const nav = navRef.current;
    const fullEl = fullMeasureRef.current;
    const parentEl = parentMeasureRef.current;
    if (!nav || !fullEl) return;

    const evaluate = () => {
      const container = nav.parentElement;
      if (!container) return;
      const cs = getComputedStyle(container);
      const gap = parseFloat(cs.columnGap || cs.gap || "0") || 0;
      const children = Array.from(container.children) as HTMLElement[];
      let siblingsWidth = 0;
      let visibleSiblings = 0;
      for (const child of children) {
        if (child === nav) continue;
        const rect = child.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) continue;
        siblingsWidth += rect.width;
        visibleSiblings += 1;
      }
      const totalGap = visibleSiblings > 0 ? gap * visibleSiblings : 0;
      const availableWidth = Math.max(0, container.clientWidth - siblingsWidth - totalGap - 2);
      const fullWidth = fullEl.scrollWidth;
      const parentPathWidth = parentEl ? parentEl.scrollWidth : fullWidth;
      const nextMode = pickBreadcrumbDisplayMode({
        availableWidth,
        fullWidth,
        parentPathWidth,
        hasAncestors: ancestors.length > 0,
      });
      setDisplayMode((prev) => (prev === nextMode ? prev : nextMode));
    };

    evaluate();
    const ro = new ResizeObserver(evaluate);
    if (nav.parentElement) ro.observe(nav.parentElement);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [measureKey, ancestors.length]);

  if (segments.length === 0) return null;

  const renderCrumbs = (list: Crumb[]) =>
    list.map((c, i) => (
      <li key={c.key} className="flex min-w-0 items-center gap-1">
        {i > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-40" />}
        {c.kind === "gap" ? (
          <button
            type="button"
            onClick={() => navigateTo(c.jumpPath)}
            className="shrink-0 rounded px-1.5 py-0.5 hover:bg-muted/60 hover:text-foreground"
            title={c.hiddenLabel}
          >
            …
          </button>
        ) : (
          <button
            type="button"
            onClick={() => navigateTo(c.path)}
            className="max-w-[12rem] truncate rounded px-1 py-0.5 hover:bg-muted/60 hover:text-foreground"
            title={`Open ${c.label}`}
          >
            {c.label}
          </button>
        )}
      </li>
    ));

  // No standalone Home icon here: the first crumb already resolves to the
  // cabinet root, so a leading Home glyph read as a duplicate "go home"
  // affordance (the app-home dashboard stays reachable from the sidebar) (#030).
  return (
    <nav
      ref={navRef}
      aria-label="Breadcrumb"
      className={cn(
        "font-ui relative flex min-w-0 max-w-full items-center gap-1 overflow-hidden text-xs font-medium text-muted-foreground",
        className,
      )}
    >
      {/* Off-flow intrinsic-width probes so collapsing never oscillates. */}
      <div
        ref={fullMeasureRef}
        aria-hidden="true"
        className="pointer-events-none invisible fixed -top-[9999px] left-0 flex items-center gap-1 whitespace-nowrap"
      >
        <span className="flex items-center gap-1">
          {crumbs.map((c, i) => (
            <span key={c.key} className="inline-flex items-center gap-1">
              {i > 0 && <ChevronRight className="h-3 w-3" />}
              <span className="px-1 py-0.5">{c.kind === "gap" ? "…" : c.label}</span>
            </span>
          ))}
          {crumbs.length > 0 && <ChevronRight className="h-3 w-3" />}
          <span className="font-semibold">{leafTitle}</span>
        </span>
        <span className="ms-0.5 inline-block h-5 w-5" />
      </div>
      {ancestors.length > 0 && (
        <div
          ref={parentMeasureRef}
          aria-hidden="true"
          className="pointer-events-none invisible fixed -top-[9999px] left-0 flex items-center gap-1 whitespace-nowrap"
        >
          <span className="flex items-center gap-1">
            {crumbs.map((c, i) => (
              <span key={c.key} className="inline-flex items-center gap-1">
                {i > 0 && <ChevronRight className="h-3 w-3" />}
                <span className="px-1 py-0.5">{c.kind === "gap" ? "…" : c.label}</span>
              </span>
            ))}
          </span>
          <span className="ms-0.5 inline-block h-5 w-5" />
        </div>
      )}

      {displayMode === "parent-only" && parentCrumb ? (
        <ol className="flex min-w-0 items-center gap-1 overflow-hidden">
          <li className="flex min-w-0 items-center gap-1">
            <button
              type="button"
              onClick={() => navigateTo(parentCrumb.path)}
              className="min-w-0 truncate rounded px-1 py-0.5 font-medium text-foreground/85 hover:bg-muted/60 hover:text-foreground"
              title={fullPathTooltip}
            >
              {parentCrumb.label}
            </button>
          </li>
        </ol>
      ) : displayMode === "parent-path" && ancestors.length > 0 ? (
        <ol className="flex min-w-0 items-center gap-1 overflow-hidden" title={fullPathTooltip}>
          {renderCrumbs(crumbs)}
        </ol>
      ) : (
        <ol className="flex min-w-0 items-center gap-1 overflow-hidden">
          {renderCrumbs(crumbs)}
          <li className="flex min-w-0 items-center gap-1">
            {crumbs.length > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-40" />}
            <span
              aria-current="page"
              className="min-w-0 truncate font-semibold text-foreground"
              title={fullPathTooltip}
            >
              {leafTitle}
            </span>
          </li>
        </ol>
      )}
      <CopyPathButton path={path} />
    </nav>
  );
}

/**
 * Inline breadcrumb for use inside a viewer toolbar. Renders Home + clickable
 * ancestor segments, with the leaf as non-clickable emphasized text.
 * No outer chrome — the toolbar supplies its own border/padding.
 */
export function ViewerBreadcrumb({
  path,
  className,
}: {
  path: string;
  className?: string;
}) {
  const { t } = useLocale();

  const goHome = () => {
    const appState = useAppStore.getState();
    if (appState.appMode === "browse") {
      appState.setAppMode("edit");
    }
    appState.setSection({ type: "home" });
  };

  // Google Drive file: show a simple "Google Drive > filename" breadcrumb
  // instead of exploding the full absolute path into segments.
  const driveAbsPath = decodeDrivePath(path);
  if (driveAbsPath !== null) {
    const driveNode = useTreeStore.getState().driveNode;
    const filename =
      driveNode?.frontmatter?.title ||
      driveNode?.name ||
      // basename, handling both POSIX (/) and Windows (\) separators
      driveAbsPath.split(/[\\/]/).pop() ||
      "File";
    return (
      <nav
        aria-label="Breadcrumb"
        className={cn("font-ui flex min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground", className)}
      >
        <ol className="flex min-w-0 items-center gap-1">
          <li className="flex shrink-0 items-center">
            <button
              type="button"
              onClick={goHome}
              className="inline-flex shrink-0 items-center rounded px-1 py-0.5 hover:bg-muted/60 hover:text-foreground"
              title={t("tinyExtras:home")}
            >
              <Home className="h-3 w-3" />
            </button>
          </li>
          <li className="flex shrink-0 items-center gap-1">
            <ChevronRight className="h-3 w-3 shrink-0 opacity-40" />
            <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground/70">
              <Cloud className="h-3 w-3 shrink-0 text-blue-400" />
              Google Drive
            </span>
          </li>
          <li className="flex min-w-0 items-center gap-1">
            <ChevronRight className="h-3 w-3 shrink-0 opacity-40" />
            <span
              aria-current="page"
              className="truncate font-semibold text-foreground"
              title={filename}
            >
              {filename}
            </span>
          </li>
        </ol>
      </nav>
    );
  }

  return <LocalViewerBreadcrumb path={path} className={className} />;
}
