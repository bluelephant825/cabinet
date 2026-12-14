"use client";

import { useEffect, useMemo, useState } from "react";
import { Archive, Globe, RefreshCw, X } from "lucide-react";
import { useAppStore, type TaskPanelBrowserTabContext, type TaskPanelComposeContext } from "@/stores/app-store";
import { useTreeStore } from "@/stores/tree-store";
import { useBrowserStore } from "@/stores/browser-store";
import { displayDomainFor, extractTab } from "@/lib/browser/sidecar-client";
import { SiteFavicon } from "@/components/sidebar/site-favicon";
import { flattenTree } from "@/lib/tree-utils";
import { createConversation } from "@/lib/agents/conversation-client";
import { flushActiveDocument } from "@/lib/documents/document-store";
import { fetchCabinetOverviewClient } from "@/lib/cabinets/overview-client";
import { ComposerInput } from "@/components/composer/composer-input";
import { useComposerAttachments } from "@/components/composer/use-composer-attachments";
import {
  TaskRuntimePicker,
  type TaskRuntimeSelection,
} from "@/components/composer/task-runtime-picker";
import {
  AgentPicker,
  type AgentPickerOption,
} from "@/components/composer/agent-picker";
import { useComposer, type MentionableItem } from "@/hooks/use-composer";
import { useSkillMentionItems } from "@/hooks/use-skill-mention-items";
import type { AgentListItem } from "@/types/agents";

interface TaskComposeBodyProps {
  context: TaskPanelComposeContext | null;
}

/**
 * The "new task" composer that fills the drawer before a conversation
 * exists. On submit it creates the conversation and swaps the SAME drawer
 * into the live view via `swapToConversation`. Reuses the shared composer
 * stack (mentions, agent picker, runtime picker); no editor-session
 * bookkeeping (the live conversation renders through TaskConversationPage).
 */
export function TaskComposeBody({ context }: TaskComposeBodyProps) {
  const swapToConversation = useAppStore((s) => s.swapToConversation);
  const treeNodes = useTreeStore((s) => s.nodes);
  const [agents, setAgents] = useState<AgentListItem[]>([]);

  const pinnedPagePath = context?.pinnedPagePath ?? null;
  const pinnedPagePaths = context?.pinnedPagePaths ?? (pinnedPagePath ? [pinnedPagePath] : []);
  const editorScoped = context?.source === "editor";
  const browserScoped = context?.source === "browser";
  const defaultAgentSlug = context?.defaultAgentSlug ?? (editorScoped ? "editor" : "");

  const appMode = useAppStore((s) => s.appMode);
  const activeRoom = useBrowserStore((s) => s.activeRoom);
  const liveTabs = useBrowserStore((s) => s.tabs);
  const liveActiveTab = useMemo(
    () => liveTabs.find((t) => t.active && /^https?:\/\//i.test(t.url)) ?? null,
    [liveTabs],
  );

  const [attachedTab, setAttachedTab] = useState<TaskPanelBrowserTabContext | null>(() => {
    if (context?.browserTab) return context.browserTab;
    if (appMode === "browse" && liveActiveTab) {
      return {
        tabId: liveActiveTab.id,
        url: liveActiveTab.url,
        title: liveActiveTab.title || displayDomainFor(liveActiveTab.url),
      };
    }
    return null;
  });

  useEffect(() => {
    if (context?.browserTab) {
      setAttachedTab(context.browserTab);
    }
  }, [context?.browserTab]);

  const tabOutOfSync =
    Boolean(liveActiveTab) &&
    Boolean(attachedTab) &&
    (liveActiveTab!.id !== attachedTab!.tabId || liveActiveTab!.url !== attachedTab!.url);

  const skillItems = useSkillMentionItems({ enabled: true });

  const mentionItems: MentionableItem[] = useMemo(
    () => [
      ...agents
        .filter((a) => a.slug !== "editor")
        .map((a) => ({
          type: "agent" as const,
          id: a.slug,
          label: a.name,
          sublabel: a.role || "",
          icon: a.emoji,
        })),
      ...skillItems,
      ...flattenTree(treeNodes).map((p) => ({
        type: "page" as const,
        id: p.path,
        label: p.title,
        sublabel: p.path,
      })),
    ],
    [agents, skillItems, treeNodes]
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const roomPath = activeRoom || ".";
        const data = await fetchCabinetOverviewClient(roomPath, "own");
        if (!data || cancelled) return;
        const nextAgents = (data.agents || []).map((a) => ({
          name: a.name,
          slug: a.slug,
          emoji: a.emoji || "",
          role: a.role || "",
          active: a.active,
        })) as AgentListItem[];
        setAgents(nextAgents);
      } catch {
        /* non-fatal — picker just shows fewer agents */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeRoom]);

  const defaultTeamAgent = useMemo(
    () =>
      agents.find((a) => a.slug !== "editor" && a.active) ??
      agents.find((a) => a.slug !== "editor") ??
      null,
    [agents],
  );

  const [taskRuntime, setTaskRuntime] = useState<TaskRuntimeSelection>({});
  const [pickedAgentSlug, setPickedAgentSlug] = useState<string>(defaultAgentSlug);

  // For non-editor tasks (including browser "Ask AI"), default to the room's
  // active Team agent (e.g. `assistant`) instead of the hidden `editor` agent.
  useEffect(() => {
    if (!editorScoped && !pickedAgentSlug && defaultTeamAgent?.slug) {
      setPickedAgentSlug(defaultTeamAgent.slug);
    }
  }, [editorScoped, pickedAgentSlug, defaultTeamAgent]);

  const agentPickerOptions = useMemo<AgentPickerOption[]>(() => {
    const others = agents
      .filter((a) => a.slug !== "editor")
      .map((a) => ({
        slug: a.slug,
        name: a.name,
        role: a.role,
        cabinetPath: a.cabinetPath,
        iconKey: (a as { iconKey?: string | null }).iconKey,
        color: (a as { color?: string | null }).color,
        avatar: (a as { avatar?: string | null }).avatar,
        avatarExt: (a as { avatarExt?: string | null }).avatarExt,
      }));
    if (editorScoped) {
      const lead: AgentPickerOption = {
        slug: "editor",
        name: "Editor",
        role: "Edits the current page",
      };
      return [lead, ...others];
    }
    if (others.length > 0) {
      return others;
    }
    return [{ slug: "assistant", name: "Assistant", role: "Default agent" }];
  }, [agents, editorScoped]);

  // No cabinet context in this drawer — mirror the home composer and stage
  // attachments under the root cabinet's _pending/<uuid> dir until submit
  // hands them to the new conversation. Lazy useState (not useMemo): the
  // initializer runs once per mount, so the impure id generation never
  // re-executes on re-render.
  const [stagingClientUuid] = useState(() =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `c-${Date.now()}`
  );
  const attachments = useComposerAttachments({
    cabinetPath: undefined,
    clientAttachmentId: stagingClientUuid,
  });

  const composer = useComposer({
    items: mentionItems,
    pinnedPagePath,
    pinnedPagePaths,
    attachments,
    stagingClientUuid,
    onSubmit: async ({
      message,
      mentionedPaths,
      mentionedAgents,
      mentionedSkills,
      attachmentPaths,
      stagingClientUuid: turnStagingUuid,
    }) => {
      // @-mention wins; otherwise the picker (empty slug = Auto = editor
      // fallback, mirroring the home composer).
      const mentionTarget = mentionedAgents.length > 0 ? mentionedAgents[0] : null;
      const pickedTarget =
        pickedAgentSlug && pickedAgentSlug !== "editor" ? pickedAgentSlug : null;
      const targetAgent = mentionTarget ?? pickedTarget;

      // If the active document is a dirty DOCX/PDF editor frame, flush its
      // edits to disk first so the dispatched agent sees current bytes.
      // No-op for markdown and clean documents.
      if (editorScoped) {
        await flushActiveDocument();
      }

      // Extract fresh page content from the attached browser tab (if any)
      // so the chosen Cabinet agent answers with live webpage context.
      let browserContext:
        | {
            tabId?: string;
            url: string;
            title: string;
            text: string;
            selection?: string;
            metaDescription?: string;
          }
        | undefined;
      if (attachedTab?.url) {
        let extractedText = "";
        let extractedTitle = attachedTab.title;
        let extractedUrl = attachedTab.url;
        let extractedSelection: string | undefined;
        let extractedMeta: string | undefined;
        if (attachedTab.tabId) {
          try {
            const extracted = await extractTab(attachedTab.tabId);
            if (extracted.url) extractedUrl = extracted.url;
            if (extracted.title) extractedTitle = extracted.title;
            extractedText = extracted.text || "";
            extractedSelection = extracted.selection;
            extractedMeta = extracted.metaDescription;
          } catch {
            // Fall back to URL + title if page extraction fails on a restricted tab
          }
        }
        browserContext = {
          tabId: attachedTab.tabId || undefined,
          url: extractedUrl,
          title: extractedTitle,
          text: extractedText,
          selection: extractedSelection,
          metaDescription: extractedMeta,
        };
      }

      const data = await createConversation(
        editorScoped && pinnedPagePath && !targetAgent
          ? {
              source: "editor",
              pagePath: pinnedPagePath,
              userMessage: message,
              mentionedPaths,
              mentionedSkills,
              attachmentPaths,
              stagingClientUuid: turnStagingUuid,
              ...taskRuntime,
            }
          : {
              source: browserContext ? "browser" : "manual",
              agentSlug: targetAgent || defaultTeamAgent?.slug || (editorScoped ? "editor" : "assistant"),
              cabinetPath: activeRoom !== "." ? activeRoom : undefined,
              userMessage: message,
              mentionedPaths,
              mentionedSkills,
              attachmentPaths,
              stagingClientUuid: turnStagingUuid,
              browserContext,
              ...taskRuntime,
            }
      );

      // The user may have closed the drawer mid-create; retain the conversation
      // without reopening it. The conversation is also reachable from Tasks.
      const panelState = useAppStore.getState();
      if (panelState.taskPanelMode === "compose" && panelState.taskPanelComposeContext === context) {
        swapToConversation(data.conversation);
      }
    },
  });

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        {browserScoped || attachedTab ? (
          <Globe className="h-8 w-8 text-amber-700/60 dark:text-amber-400/60" />
        ) : (
          <Archive className="h-8 w-8 text-muted-foreground/40" />
        )}
        <p className="text-[13px] text-muted-foreground">
          {context?.greeting
            ? context.greeting
            : attachedTab
              ? "Ask a Cabinet agent anything about this webpage."
              : editorScoped
                ? "Tell me how you'd like to edit this page."
                : "Describe a new task to start."}
        </p>
      </div>

      <div className="shrink-0 p-3 space-y-2">
        {attachedTab ? (
          <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/60 px-2.5 py-1.5 text-xs">
            <SiteFavicon url={attachedTab.url} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium text-foreground">
                {attachedTab.title || displayDomainFor(attachedTab.url)}
              </div>
              <div className="truncate text-[10px] text-muted-foreground">
                {displayDomainFor(attachedTab.url)}
              </div>
            </div>
            {tabOutOfSync && liveActiveTab && (
              <button
                type="button"
                onClick={() =>
                  setAttachedTab({
                    tabId: liveActiveTab.id,
                    url: liveActiveTab.url,
                    title: liveActiveTab.title || displayDomainFor(liveActiveTab.url),
                  })
                }
                title="Sync context to currently viewed tab"
                aria-label="Sync context to currently viewed tab"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300 bg-amber-500/15 hover:bg-amber-500/25"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                Sync
              </button>
            )}
            <button
              type="button"
              onClick={() => setAttachedTab(null)}
              title="Remove webpage context"
              aria-label="Remove webpage context"
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : appMode === "browse" && liveActiveTab ? (
          <button
            type="button"
            onClick={() =>
              setAttachedTab({
                tabId: liveActiveTab.id,
                url: liveActiveTab.url,
                title: liveActiveTab.title || displayDomainFor(liveActiveTab.url),
              })
            }
            className="flex w-full items-center gap-2 rounded-lg border border-dashed border-border/70 px-2.5 py-1.5 text-xs text-muted-foreground hover:border-border hover:bg-muted/40 hover:text-foreground transition-colors"
          >
            <SiteFavicon url={liveActiveTab.url} size="sm" />
            <span className="truncate">
              Attach active tab: {liveActiveTab.title || displayDomainFor(liveActiveTab.url)}
            </span>
          </button>
        ) : null}
        <div className="rounded-2xl bg-muted/50 ring-1 ring-border/50">
          <ComposerInput
            composer={composer}
            placeholder="use @ to mention agents, skills & pages"
            variant="inline"
            minHeight="56px"
            items={mentionItems}
            showKeyHint={false}
            autoFocus
            attachments={attachments}
            actionsStart={
              <>
                <AgentPicker
                  agents={agentPickerOptions}
                  selectedSlug={pickedAgentSlug}
                  onSelect={setPickedAgentSlug}
                />
                <TaskRuntimePicker value={taskRuntime} onChange={setTaskRuntime} />
              </>
            }
          />
        </div>
      </div>
    </div>
  );
}
