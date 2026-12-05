"use client";

import React, { Suspense, lazy } from "react";
import { ThemeProvider } from "@/components/theme-provider";
import { ThemeInitializer } from "@/components/layout/theme-initializer";
import { RoomThemeSync } from "@/components/layout/room-theme-sync";
import { LocaleInitializer } from "@/components/layout/locale-initializer";
import { LocaleDirectionProvider } from "@/components/layout/locale-direction-provider";
import { PostHogProvider } from "@/components/analytics/posthog-provider";
import { usePathname, useSearchParams } from "./shims/next-navigation";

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
          <Suspense
            fallback={
              <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
                Loading Cabinet…
              </div>
            }
          >
            <SpaRouteView />
          </Suspense>
        </PostHogProvider>
      </LocaleDirectionProvider>
    </ThemeProvider>
  );
}
