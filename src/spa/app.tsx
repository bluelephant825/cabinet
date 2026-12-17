"use client";

import React, { Component, Suspense, lazy, useEffect, type ReactNode } from "react";
import { ThemeProvider } from "@/components/theme-provider";
import { ThemeInitializer } from "@/components/layout/theme-initializer";
import { RoomThemeSync } from "@/components/layout/room-theme-sync";
import { LocaleInitializer } from "@/components/layout/locale-initializer";
import { LocaleDirectionProvider } from "@/components/layout/locale-direction-provider";
import { PostHogProvider } from "@/components/analytics/posthog-provider";
import { usePathname, useSearchParams } from "./shims/next-navigation";

const PRELOAD_RELOADED_KEY = "cabinet.spa.preloadReloaded";

function tryOneShotReload(): boolean {
  try {
    if (window.sessionStorage.getItem(PRELOAD_RELOADED_KEY) === "1") {
      return false;
    }
    window.sessionStorage.setItem(PRELOAD_RELOADED_KEY, "1");
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

function clearReloadFlag(): void {
  try {
    window.sessionStorage.removeItem(PRELOAD_RELOADED_KEY);
  } catch {
    // ignore storage failures
  }
}

function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const lower = message.toLowerCase();
  return (
    lower.includes("failed to fetch dynamically imported module") ||
    lower.includes("loading chunk") ||
    lower.includes("importing a module script failed")
  );
}

interface SpaRootErrorBoundaryState {
  error: Error | null;
}

class SpaRootErrorBoundary extends Component<
  { children: ReactNode },
  SpaRootErrorBoundaryState
> {
  state: SpaRootErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): SpaRootErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error): void {
    if (isChunkLoadError(error)) {
      tryOneShotReload();
    }
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="flex min-h-screen items-center justify-center p-6">
          <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 text-card-foreground shadow-lg">
            <h1 className="text-base font-semibold tracking-tight">
              Cabinet ran into a startup error
            </h1>
            <p className="mt-2 break-words text-sm text-muted-foreground">
              {this.state.error.message || "Unable to finish loading the application."}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 inline-flex items-center justify-center rounded-md bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              Reload Cabinet
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const AppShell = lazy(() =>
  import("@/components/layout/app-shell").then((m) => ({ default: m.AppShell })),
);
const TasksBoard = lazy(() =>
  import("@/components/tasks/board").then((m) => ({ default: m.TasksBoard })),
);
const TaskConversationPage = lazy(() =>
  import("@/components/tasks/conversation/task-conversation-page").then((m) => ({
    default: m.TaskConversationPage,
  })),
);
const LoginPage = lazy(() => import("@/app/login/page"));
const DocumentEditorPage = lazy(() => import("@/app/document-editor/page"));
const ExcalidrawEditorPage = lazy(() => import("@/app/excalidraw/editor/page"));
const MediaPlayerPage = lazy(() => import("@/app/media-player/page"));

function SpaRouteView() {
  const pathname = usePathname();
  const searchParams = useSearchParams();

  useEffect(() => {
    clearReloadFlag();
  }, []);

  if (pathname === "/login") {
    return <LoginPage />;
  }
  if (pathname === "/tasks") {
    return (
      <div className="h-screen">
        <TasksBoard cabinetPath={searchParams.get("cabinet") ?? "."} standalone />
      </div>
    );
  }
  const taskMatch = pathname.match(/^\/tasks\/([^/]+)$/);
  if (taskMatch) {
    return <TaskConversationPage taskId={decodeURIComponent(taskMatch[1])} />;
  }
  if (pathname === "/document-editor") {
    return <DocumentEditorPage />;
  }
  if (pathname === "/excalidraw/editor") {
    return <ExcalidrawEditorPage />;
  }
  if (pathname === "/media-player") {
    return <MediaPlayerPage />;
  }
  return <AppShell />;
}

export function CabinetSpaApp() {
  useEffect(() => {
    const onPreloadError = (event: Event) => {
      event.preventDefault();
      tryOneShotReload();
    };
    window.addEventListener("vite:preloadError", onPreloadError);
    return () => {
      window.removeEventListener("vite:preloadError", onPreloadError);
    };
  }, []);

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="light"
      enableSystem
      disableTransitionOnChange
    >
      <LocaleInitializer />
      <ThemeInitializer />
      <RoomThemeSync />
      <LocaleDirectionProvider>
        <PostHogProvider>
          <SpaRootErrorBoundary>
            <Suspense
              fallback={
                <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
                  Loading Cabinet…
                </div>
              }
            >
              <SpaRouteView />
            </Suspense>
          </SpaRootErrorBoundary>
        </PostHogProvider>
      </LocaleDirectionProvider>
    </ThemeProvider>
  );
}
