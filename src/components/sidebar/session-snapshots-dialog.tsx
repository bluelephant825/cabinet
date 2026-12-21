"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Archive, CheckSquare, Loader2, RotateCcw, Square, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBrowserStore } from "@/stores/browser-store";
import type {
  ResearchSessionSnapshot,
  SessionSnapshotPreview,
} from "@/lib/browser/session-snapshots";
import { collectRoomSnapshotCandidates } from "@/lib/browser/session-candidates";
import { displayDomainFor } from "@/lib/browser/sidecar-client";

const EMPTY_SNAPSHOTS: ResearchSessionSnapshot[] = [];

export type SessionSnapshotsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  room: string;
  onRestored?: () => void;
};

export function SessionSnapshotsDialog({
  open,
  onOpenChange,
  room,
  onRestored,
}: SessionSnapshotsDialogProps) {
  const tabs = useBrowserStore((s) => s.tabs);
  const tabRoomMap = useBrowserStore((s) => s.tabRoomMap);
  const workspace = useBrowserStore((s) => s.workspaceByRoom[room]);
  const sessionSettings = useBrowserStore((s) => s.sessionSettings);
  const snapshots = useBrowserStore((s) => s.sessionSnapshotsByRoom[room] ?? EMPTY_SNAPSHOTS);
  const corruptedMessage = useBrowserStore((s) => s.sessionsCorruptedByRoom[room] ?? null);
  const loadWorkspace = useBrowserStore((s) => s.loadWorkspace);
  const loadRoomSessionSnapshots = useBrowserStore((s) => s.loadRoomSessionSnapshots);
  const saveRoomSessionSnapshot = useBrowserStore((s) => s.saveRoomSessionSnapshot);
  const previewRoomSessionSnapshot = useBrowserStore((s) => s.previewRoomSessionSnapshot);
  const deleteRoomSessionSnapshot = useBrowserStore((s) => s.deleteRoomSessionSnapshot);
  const recoverRoomSessionSnapshots = useBrowserStore((s) => s.recoverRoomSessionSnapshots);
  const restoreResearchSessionSnapshot = useBrowserStore((s) => s.restoreResearchSessionSnapshot);

  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SessionSnapshotPreview | null>(null);
  const [loadingPreviewId, setLoadingPreviewId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [skipAlreadyOpen, setSkipAlreadyOpen] = useState(true);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (!useBrowserStore.getState().workspaceLoadedRooms[room]) {
      void loadWorkspace(room);
    }
    void loadRoomSessionSnapshots(room);
  }, [open, room, loadWorkspace, loadRoomSessionSnapshots]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setPreview(null);
        setError(null);
      }
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );

  const roomTabs = useMemo(
    () => tabs.filter((t) => (tabRoomMap[t.id] ?? room) === room),
    [tabs, tabRoomMap, room],
  );

  const { candidates, excludedCount, activeItemId } = useMemo(
    () => collectRoomSnapshotCandidates(roomTabs, workspace),
    [roomTabs, workspace],
  );
  const captureEnabled = sessionSettings?.enabled === true;

  const handleSave = useCallback(async () => {
    if (!captureEnabled || candidates.length === 0) return;
    setSaving(true);
    setError(null);
    const res = await saveRoomSessionSnapshot(
      {
        name: name.trim() || `Session ${new Date().toLocaleString()}`,
        activeItemId,
        items: candidates.map((c) => ({
          id: c.id,
          url: c.url,
          title: c.title,
          ...(c.group ? { group: c.group } : {}),
        })),
      },
      room,
    );
    setSaving(false);
    if (!res.ok) {
      setError(res.error ?? "Failed to save snapshot");
      return;
    }
    setName("");
  }, [captureEnabled, candidates, activeItemId, name, room, saveRoomSessionSnapshot]);

  const handleOpenPreview = useCallback(
    async (snapshotId: string) => {
      setLoadingPreviewId(snapshotId);
      setError(null);
      const data = await previewRoomSessionSnapshot(snapshotId, room);
      setLoadingPreviewId(null);
      if (!data) {
        setError("Unable to load snapshot preview (it may have been deleted or expired).");
        void loadRoomSessionSnapshots(room);
        return;
      }
      setPreview(data);
      setSelectedIds(new Set(data.items.map((item) => item.id)));
    },
    [room, previewRoomSessionSnapshot, loadRoomSessionSnapshots],
  );

  const toggleItem = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const countToRestore = preview
    ? preview.items.filter(
        (item) => selectedIds.has(item.id) && !(skipAlreadyOpen && item.alreadyOpen),
      ).length
    : 0;

  const handleRestore = useCallback(async () => {
    if (!preview || countToRestore === 0) return;
    setRestoring(true);
    setError(null);
    await restoreResearchSessionSnapshot(room, preview.snapshotId, {
      selectedItemIds: Array.from(selectedIds),
      skipAlreadyOpen,
    });
    setRestoring(false);
    setPreview(null);
    onRestored?.();
    onOpenChange(false);
  }, [
    preview,
    countToRestore,
    room,
    selectedIds,
    skipAlreadyOpen,
    restoreResearchSessionSnapshot,
    onRestored,
    onOpenChange,
  ]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] overflow-x-hidden sm:max-w-xl">
        <DialogHeader className="min-w-0 pr-8">
          <DialogTitle className="flex min-w-0 items-center gap-2 break-words leading-snug">
            <Archive className="h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words">
              {preview ? `Preview: ${preview.name}` : "Research Session Snapshots"}
            </span>
          </DialogTitle>
          <DialogDescription className="break-words">
            {preview
              ? "Review the sanitized URLs below before reopening. Restoring never reactivates agent automation."
              : "Explicitly save or restore sanitized http(s) tabs for this room. Private tabs, credentials, fragments, and sensitive query parameters are excluded."}
          </DialogDescription>
        </DialogHeader>

        {error && (
          <div className="min-w-0 break-words rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {corruptedMessage && !preview && (
          <div className="flex min-w-0 items-start justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="min-w-0 break-words">{corruptedMessage}</span>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={() => void recoverRoomSessionSnapshots(room)}
            >
              Recover
            </Button>
          </div>
        )}

        {preview ? (
          <div className="min-w-0 space-y-3">
            {preview.skippedUnsafeCount > 0 && (
              <div className="break-words rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                Skipped {preview.skippedUnsafeCount} unsafe URL(s) during validation.
              </div>
            )}
            <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
              <input
                type="checkbox"
                checked={skipAlreadyOpen}
                onChange={(e) => setSkipAlreadyOpen(e.target.checked)}
                className="rounded border-border"
              />
              Skip tabs that are already open
            </label>
            <div className="max-h-64 overflow-x-hidden overflow-y-auto rounded-md border divide-y">
              {preview.items.map((item) => {
                const checked = selectedIds.has(item.id);
                const skipped = skipAlreadyOpen && item.alreadyOpen;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => toggleItem(item.id)}
                    className="flex w-full min-w-0 items-start gap-2.5 px-3 py-2 text-left text-xs hover:bg-accent/50"
                  >
                    {checked ? (
                      <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                    ) : (
                      <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="min-w-0 break-words font-medium leading-snug">
                          {item.title || displayDomainFor(item.url)}
                        </span>
                        {item.isActive && (
                          <span className="shrink-0 rounded bg-primary/15 px-1 py-0.5 text-[10px] text-primary">
                            active
                          </span>
                        )}
                        {item.alreadyOpen && (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                            {skipped ? "already open (skip)" : "already open"}
                          </span>
                        )}
                        {item.duplicateInSnapshot && (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                            duplicate
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 break-all font-mono text-[10px] leading-relaxed text-muted-foreground">
                        {item.url}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
            <DialogFooter className="gap-2 sm:justify-between">
              <Button variant="outline" onClick={() => setPreview(null)} disabled={restoring}>
                Back
              </Button>
              <Button onClick={() => void handleRestore()} disabled={restoring || countToRestore === 0}>
                {restoring ? (
                  <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="mr-2 h-3.5 w-3.5" />
                )}
                Reopen {countToRestore} tab{countToRestore === 1 ? "" : "s"}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="min-w-0 space-y-4">
            {captureEnabled ? (
              <div className="min-w-0 space-y-2.5 rounded-lg border p-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Input
                    className="min-w-0 flex-1"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Snapshot name (e.g. Literature review)"
                    disabled={saving}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && candidates.length > 0 && !saving) {
                        e.preventDefault();
                        void handleSave();
                      }
                    }}
                  />
                  <Button
                    className="shrink-0"
                    onClick={() => void handleSave()}
                    disabled={saving || candidates.length === 0 || Boolean(corruptedMessage)}
                  >
                    {saving && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
                    Save
                  </Button>
                </div>
                <p className="break-words text-[11px] text-muted-foreground">
                  {candidates.length} eligible tab{candidates.length === 1 ? "" : "s"} will be sanitized and saved
                  {excludedCount > 0 ? ` (${excludedCount} private/agent/internal excluded)` : ""}.
                </p>
                {candidates.length > 0 && (
                  <div className="max-h-48 overflow-x-hidden overflow-y-auto rounded-md border bg-muted/20 divide-y">
                    {candidates.map((item) => (
                      <div key={item.id} className="min-w-0 px-2.5 py-2 text-[11px]">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="min-w-0 break-words font-medium leading-snug">
                            {item.title || displayDomainFor(item.url)}
                          </span>
                          {item.group && (
                            <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] text-muted-foreground">
                              {item.group}
                            </span>
                          )}
                          {(item.active || item.id === activeItemId) && (
                            <span className="shrink-0 rounded bg-primary/15 px-1 py-0.5 text-[9px] text-primary">
                              active
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 break-all font-mono text-[10px] leading-relaxed text-muted-foreground">
                          {item.url}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <p className="break-words rounded-md border bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
                Snapshot capture is disabled in Settings → Extensions. You can still review and delete previously saved snapshots below.
              </p>
            )}

            <div className="max-h-60 overflow-x-hidden overflow-y-auto rounded-md border divide-y">
              {snapshots.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  No saved snapshots for this room.
                </div>
              ) : (
                snapshots.map((snap) => (
                  <div key={snap.id} className="flex min-w-0 items-center justify-between gap-2 px-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-xs font-medium leading-snug">{snap.name}</div>
                      <div className="mt-0.5 break-words text-[10px] text-muted-foreground">
                        {snap.items.length} tab{snap.items.length === 1 ? "" : "s"} · Saved{" "}
                        {new Date(snap.createdAt).toLocaleString()} · Expires{" "}
                        {new Date(snap.expiresAt).toLocaleDateString()}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={loadingPreviewId === snap.id}
                        onClick={() => void handleOpenPreview(snap.id)}
                      >
                        {loadingPreviewId === snap.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          "Preview"
                        )}
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8 text-destructive hover:text-destructive hover:bg-destructive/10"
                        title="Delete snapshot"
                        aria-label={`Delete snapshot ${snap.name}`}
                        onClick={() => void deleteRoomSessionSnapshot(snap.id, room)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => handleOpenChange(false)}>
                Close
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
