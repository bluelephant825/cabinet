import test from "node:test";
import assert from "node:assert/strict";
import {
  createLibraryLoadCoordinator,
  type LibrarySyncIssue,
} from "@/vendor/ebook-reader/library-loader";
import type { LibraryItemRecord } from "@/vendor/ebook-reader/types";

function makeBook(id: string, roomPath: string, title: string): LibraryItemRecord {
  return {
    id,
    kind: "epub",
    roomPath,
    virtualPath: `${roomPath}/${id}.epub`,
    title,
    author: "Author",
    status: "unread",
    favorite: false,
    tags: [],
    addedAt: "2026-12-14T00:00:00Z",
    updatedAt: "2026-12-14T00:00:00Z",
    shelfIds: [],
    annotationCount: 0,
  };
}

test("cached items paint before a deliberately delayed disk sync completes", async () => {
  const cachedBook = makeBook("cached-1", "study", "Cached Meditations");
  const syncedBook = makeBook("new-2", "study", "Newly Scanned Letters");
  let resolveSync!: (v: { items: LibraryItemRecord[]; shelves: []; sync: { complete: boolean; indexed: number; pruned: number; failedPaths: string[]; itemErrors: [] } }) => void;

  const events: string[] = [];
  let items: LibraryItemRecord[] = [];
  let loading = false;
  let syncing = false;
  let issue: LibrarySyncIssue = null;

  const coordinator = createLibraryLoadCoordinator(
    {
      listLibrary: async (opts) => {
        if (opts?.sync === false) {
          return { items: [cachedBook], shelves: [] };
        }
        return new Promise((resolve) => {
          resolveSync = resolve;
        });
      },
      listAnnotations: async () => [],
      listVocabulary: async () => [],
    },
    {
      onItems: (next) => {
        items = next;
        events.push(`items:${next.map((b) => b.id).join(",")}`);
      },
      onSyncIssue: (next) => {
        issue = next;
      },
      onLoadingChange: (v) => {
        loading = v;
      },
      onSyncingChange: (v) => {
        syncing = v;
      },
    }
  );

  const loadPromise = coordinator.loadLibrary("study");
  // Let cached promise settle while sync is still blocked
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(loading, false, "initial loading must clear as soon as cached items arrive");
  assert.equal(syncing, true, "background sync should still be running");
  assert.deepEqual(items.map((b) => b.id), ["cached-1"]);

  resolveSync({
    items: [cachedBook, syncedBook],
    shelves: [],
    sync: { complete: true, indexed: 2, pruned: 0, failedPaths: [], itemErrors: [] },
  });
  await loadPromise;

  assert.equal(syncing, false);
  assert.equal(issue, null);
  assert.deepEqual(items.map((b) => b.id), ["cached-1", "new-2"]);
  assert.deepEqual(events, ["items:cached-1", "items:cached-1,new-2"]);
});

test("switching rooms discards stale room responses and sync failures retain cached items", async () => {
  const roomABook = makeBook("a-1", "room-a", "Room A Book");
  const roomBBook = makeBook("b-1", "room-b", "Room B Book");

  let resolveRoomASync!: (v: { items: LibraryItemRecord[]; shelves: [] }) => void;
  let failRoomBSync = true;

  let currentItems: LibraryItemRecord[] = [];
  let issue: LibrarySyncIssue = null;

  const coordinator = createLibraryLoadCoordinator(
    {
      listLibrary: async (opts) => {
        if (opts?.room === "room-a" && opts?.sync === false) {
          return { items: [roomABook], shelves: [] };
        }
        if (opts?.room === "room-a" && opts?.sync === true) {
          return new Promise((resolve) => {
            resolveRoomASync = resolve;
          });
        }
        if (opts?.room === "room-b" && opts?.sync === false) {
          return { items: [roomBBook], shelves: [] };
        }
        if (opts?.room === "room-b" && opts?.sync === true && failRoomBSync) {
          throw new Error("disk temporarily offline");
        }
        return { items: [roomBBook], shelves: [] };
      },
      listAnnotations: async () => [],
      listVocabulary: async () => [],
    },
    {
      onItems: (next) => {
        currentItems = next;
      },
      onSyncIssue: (next) => {
        issue = next;
      },
      onLoadingChange: () => {},
    }
  );

  // Start room-a (cached resolves, sync stays in-flight)
  const roomAPromise = coordinator.loadLibrary("room-a");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(currentItems.map((b) => b.id), ["a-1"]);

  // Switch to room-b while room-a sync is still pending
  const roomBPromise = coordinator.loadLibrary("room-b");
  await roomBPromise;

  // Room-b's cached book stays visible even though room-b's sync failed!
  assert.deepEqual(currentItems.map((b) => b.id), ["b-1"]);
  assert.equal(issue, "failed");

  // Late room-a sync resolves — MUST NOT overwrite room-b!
  resolveRoomASync({ items: [roomABook], shelves: [] });
  await roomAPromise;
  assert.deepEqual(currentItems.map((b) => b.id), ["b-1"]);

  // Retry succeeds cleanly
  failRoomBSync = false;
  await coordinator.loadLibrary("room-b", { forceSyncOnly: true });
  assert.equal(issue, null);
  assert.deepEqual(currentItems.map((b) => b.id), ["b-1"]);
});
