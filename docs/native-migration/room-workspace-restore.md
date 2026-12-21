# Phase A2a — Hardened Room Workspaces Report

- **Date:** 2026-12-21
- **Plan Revision:** Cabinet Swift Migration Plan, Revision 6 (§4 & §5 A2a)
- **Branch:** `fix/room-workspace-restore` (isolated worktree `../cabinet-a2a`)
- **Base SHA (`origin/main`):** `2d058803` (includes squash-merged A0.3)
- **Sibling Engine (`cabinet-chromium`):** `e5de198` (`Chromium 160.0.8195.35`, 20 patches `0001`–`0020`)
- **Candidate `cabinetd` SHA-256 (worktree only):** `ce6774242858e617861f31ec290e9e259bbfe743456c1c77c4e10ecba50eb068`
- **Production `/Applications/Cabinet.app`:** Untouched at `2d058803` (`4f442bbca7deabf1cd0098d96a5dcdb6c607107e077def3cb45d55d95dc45e88`)

## 1. Concurrency, Durability & Corruption Rules

Single authoritative workspace store (`useBrowserStore`) backed by per-room `<room>/.agents/.config/browser-workspace.json`. No second store and no persistent profile fields added.

1. **Optimistic Concurrency (`generation` / `expectedGeneration`):**
   - Every valid `browser-workspace.json` carries a monotonic non-negative integer `generation` (default `0` for pre-P1 files).
   - Both Rust `cabinetd` (`PUT /api/browser/workspace`, serialized via `AppState::workspace_write_lock`) and Next.js (`src/app/api/browser/workspace/route.ts`) validate `expectedGeneration` (query param or JSON body) against disk.
   - Stale writes return HTTP `409 Conflict` (`code: "conflict"`, `currentGeneration`, `workspace`) without modifying disk state.
   - Successful writes bump `generation` by `1` and write via a **unique** temp filename (`browser-workspace.json.tmp-<pid>-<nanos>-<seq>` / `randomUUID()`), `sync_all()` (Rust), and atomic `rename()`. Any write error removes the temp file so the last-good file stays intact and zero `.tmp-*` artifacts remain.
2. **Malformed JSON / Corruption Protection:**
   - `parse_durable_browser_workspace_bytes` distinguishes missing files (`NotFound` → clean `generation: 0`) from malformed JSON or non-object roots.
   - `GET` on a corrupted file returns an empty fallback flagged with `corrupted: true`, `recoveryAvailable: true`, and an actionable `error` string — **never** deleting or overwriting the file on disk.
   - `PUT` on a corrupted file without `?recover=1` is refused with HTTP `409 Conflict` (`code: "corrupted_workspace"`).
   - The client store locks out automatic saves (`workspaceCorruptedByRoom[room]`) until explicit user recovery (`recoverRoomWorkspace(room)` → `?recover=1`), which preserves a backup copy at `browser-workspace.json.corrupt-<unix_ms>` before writing the recovered file.
3. **Ephemeral Field & Privilege Hygiene:**
   - Both Rust (`sanitize_durable_browser_workspace`) and TypeScript (`stripTransientTabIds` / Next.js route) strip `tabId`, `targetId`, and transient control flags (`room`, `expectedGeneration`, `corrupted`, `recoveryAvailable`, `error`).
   - Entries marked `private: true`, `incognito: true`, or `agentOwned: true`, and non-`http(s)` / `about:blank` URLs, are dropped from durable `openTabs` and `folders[].items`.
4. **Stable Item Identity, Duplicate URLs & Restore-Once Semantics:**
   - `assignStableOpenTabIds` deterministically assigns `tab-legacy-<idx>` to pre-P1 items lacking `id` and preserves all existing IDs.
   - `mergeLiveTabsIntoOpenTabs` matches live tabs by in-memory `tabId` first, then binds to an unmatched saved slot whose `tabId` is absent or no longer live (`!liveIds.has(entry.tabId)`). Legitimate duplicate URLs with distinct item IDs remain distinct and ordered.
   - `closedWindowIds` / `markWindowClosed` reject stale events from closed windows.
   - Per-room `loadSeqByRoom` counters reject stale out-of-order fetches during rapid room switches.
   - `restoreRoomWorkspaceOnce` restores a selected room once per session without duplicating tabs on repeat restore or restart.
5. **Document API Conflict Parity:**
   - Verified two-client `409 Conflict` with stale `expectedModified`: Client B's `v2` survives on disk and Client A retains its pending draft text intact.

## 2. Shared Fixtures & Swift Round-Trip

Added two fixtures under `test/fixtures/host-contracts/`:

- `browser-workspace-pre-p1.json` — legacy `tabId`s, no `id` on `openTabs`, no `generation`, duplicate URLs.
- `browser-workspace-future.json` — `generation: 4`, `windowId`, `lastActiveItemId`, unknown fields at root/favorite/folder/item/openTab levels, duplicate URLs with distinct IDs, and transient `tabId`/`targetId`.

Updated `scripts/verify-swift-contracts.swift` to decode all **9** fixtures and execute a Swift `JSONSerialization` round-trip updating `lastActiveUrl` while preserving every unknown field, duplicate URL, item order, and stripping `tabId`/`targetId`.

## 3. Melon §5 Room / Profile Identity Test Double

Exercised in `test/room-workspace-restore.test.ts` strictly via an in-memory test double (no persistent profile fields added to `browser-workspace.json`):

- Two rooms (`room-alpha`, `room-beta`) reference the exact same URL with distinct item IDs (`item-alpha-1`, `item-beta-1`).
- Shared profile mapping shares Chromium site cookies only as designed — **never** room files, Cabinet per-room history, or agent grants.
- Chromium profile browsing history is kept distinct from Cabinet per-room records.
- A missing/deleted explicit profile mapping returns `action: "prompt-recovery"` instead of silently falling back to another login context.

## 4. Verification Results

| Check | Result |
|---|---|
| `cargo test --workspace --offline` | **142/142 PASS** (`cabinet_analysis` 12, `cabinet_core` 96, `cabinet_supervisor` 11, `cabinetd` 23 incl. `browser_workspace_routes_enforce_generation_corruption_and_atomic_write`) |
| `swift -module-cache-path /tmp/swift-module-cache scripts/verify-swift-contracts.swift` | **PASS** (9/9 fixtures + Swift unknown-field round-trip) |
| `npx tsx --test test/room-workspace-restore.test.ts test/host-contracts-parity.test.ts test/browser-sidebar-history.test.ts test/ui-browser-bugfixes.test.ts` | **20/20 PASS** |
| `npx eslint` (5 touched TS files) | **0 errors, 0 warnings** |
| `npx tsc --noEmit` | **0 errors** |
| `npm run spa:build` | **PASS** (`9,866` modules, `28.83s`) |
| `npm run test:e2e:desktop` | **9/9 PASS** (`23.3s`) |
| `npm run smoke:desktop-baseline -- --live-chromium` | **3/3 PASS** (`boot1Ms: 114.39`, `boot2Ms: 112.94`, `cabinetdRssMiB: 21.22`, `chromiumHelperCount: 8`, `codesign: strict-ok`) |

## 5. Migration Milestone Checklist

| Milestone | Status | Notes |
|---|---|---|
| **P0** — Architecture audit & baseline (`f4870dca`) | merged | Historical baseline preserved |
| **P1** — Shared host contracts (`031c689e`) | merged | 7 fixtures, typed tabs, `409` save conflict |
| **A0.1** — Rust ExtensionManager (`3356882c`) | merged | Live verified |
| **A0.2** — Rust AlohaJet & private CDP bridge (`0278952b`) | merged | Live verified & hardened |
| **Startup fix** — Shell readiness & recovery (`31d6b9d8`) | merged | Ownership regression fixed in A0.3 |
| **A0.3** — Live browser parity (`2d058803`) | merged | Pushed to `origin/main` & installed to `/Applications/Cabinet.app` |
| **A2a** — Harden room workspaces (`fix/room-workspace-restore`) | verified | Awaiting user merge approval |
| **PDF0–PDF4** — Darkline PDF evaluation & replacement | pending | Ready to start after A2a review |
| **A2b** — Optional research session recovery | pending | Optional after A2a |
| **A1** — Agent visibility & user control | pending | Ready to start after A2a review |
| **B0a** — Swift host contract spike | pending | Ready to start after A2a review |
| **B0b / E0 / A3 / B1 / B2 / R1 / R2** | pending | Deferred until prerequisites pass |
