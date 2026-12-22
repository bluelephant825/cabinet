# Phase A1 — Agent Visibility and User Control

**Branch:** `feat/agent-tab-controls`  
**Base commit:** `979c33a8`  
**Status:** Verified on branch (not merged)

## Overview

Phase A1 adds daemon-enforced visibility and immediate human control over browser automation runs in Cabinet without adding any new Cargo or npm dependencies and without introducing any remote debugging port.

When browser automation is disabled or no agent runs exist (normal browsing), the UI renders **zero** extra chrome inside `BrowserView` or `BrowserTabsDrawer`.

## Architecture

### 1. Shared Contracts (`cabinet-core`)
- `crates/cabinet-core/src/automation.rs` defines:
  - `AgentRunState`: `active | paused | revoked | completed | failed`
  - `AgentTabControlInfo`: compact per-tab ownership metadata (`runId`, `agentSlug`, `state`, `room`, `allowedOrigins`, `inFlightAction`, `grantGeneration`)
  - `AgentRunSummary`: run status, counters (`dispatchedCount`, `canceledQueuedCount`), timestamps, owned targets, sanitized `inFlightAction` / `lastAction` / `lastError`
  - `AgentApprovalRequest` & `AgentApprovalStatus`: `pending | approved | denied | expired` with origin-scoped, query/fragment-stripped `sanitizedUrl`
  - Request/response envelopes for takeover, stop, resume, human-input pause, and approval creation/decision
  - `normalize_allowed_origin` and `sanitize_action_label` helpers
- `crates/cabinet-core/src/browser.rs` extends `BrowserTab` with optional `agentOwned` and `agentControl` fields (`skip_serializing_if = "Option::is_none"`).

### 2. Daemon-Owned Control & Enforcement (`cabinetd`)
- `crates/cabinetd/src/cdp_bridge.rs`:
  - `BridgeControlState` holds atomic pause/revocation flags, shared `owned_targets`, `origin_violated_targets`, `allowed_origins`, and target-change callbacks.
  - Pre-command and pre-dispatch checks reject any call when paused or revoked.
  - Origin-scope, hidden-origin, and protected-scheme checks enforce boundaries across `Target.createTarget`, `Page.navigate`, redirects (`Target.targetInfoChanged`), popups (`Target.targetCreated`), and session commands (such as `Page.captureScreenshot`).
- `crates/cabinetd/src/automation_service.rs`:
  - Upgrades run tracking to `RunRecord` with `state`, monotonic `grant_generation`, `allowed_origins`, `BridgeControlState`, a serialized per-run async gate, and a `watch::Sender<u64>` queue-cancellation channel.
  - **Takeover** (`takeover_run`) pauses immediately, increments the cancel token to abort queued actions via `tokio::select!`, sets `freshGrantRequired: true`, and reports any already-dispatched in-flight action honestly.
  - **Stop** (`stop_run`) permanently transitions the run to `revoked` (and `cancel_agent_run_v1` invokes `stop_run`); revoked runs cannot be resumed.
  - **Resume** (`resume_run`) requires an explicit user request, validates target/origin preconditions, and issues a fresh `grant_generation`. Stale grant generations are rejected.
  - **Approvals** validate targets/URLs, strip query strings and fragments from `sanitizedUrl`, enforce expiry, and reject re-decisions.
  - Terminal history is bounded (`MAX_RETAINED_TERMINAL_RUNS = 50`).
  - **Fail-closed restart:** All active runs, grants, and pending approvals are strictly in-memory; restarting `cabinetd` clears every grant and approval.
- HTTP routes are registered behind existing auth + `require_loopback_browser_automation`:
  - `GET /v1/browser/automation/control/runs` (preserving legacy `GET/POST /v1/browser/automation/runs`), plus `GET /api/browser/automation/runs` and `GET /browser/automation/runs`
  - `POST /runs/{run_id}/takeover` (`/api`, `/browser` use `{id}`; `/v1` uses `{run_id}` to match existing `matchit` param names)
  - `POST /runs/{run_id}/stop`
  - `POST /runs/{run_id}/resume`
  - `POST /targets/{id}/human-input`
  - `POST /approvals`
  - `POST /approvals/{id}/decide`
- `/api/browser/tabs` and `/v1/browser/tabs` enrich live tabs from `tab_control_map()`. Closing a tab notifies `automation_service.notify_target_closed(&id)`.

### 3. Frontend Store & Accessible UI
- `src/lib/browser/automation-types.ts` & `src/lib/browser/sidecar-client.ts` mirror the daemon contracts and add client helpers.
- `src/stores/browser-store.ts` stores `automationRuns`, `automationApprovals`, and `lastControlNotice`, using module-level empty array constants (`EMPTY_AGENT_RUNS`, `EMPTY_AGENT_APPROVALS`) to keep Zustand selectors referentially stable.
- `src/components/layout/agent-control-bar.tsx`:
  - Renders `role="region" aria-label="Agent browser control"` with an `aria-live="polite"` status announcer **only** when the active tab has `agentControl`, an active/paused run exists, a pending approval exists, or a control notice is present.
  - Shows agent slug, state badge (`Active`, `Paused — You have control`, `Revoked`), allowed scope summary, **Take Control**, **Resume**, **Stop**, and distinct **Approve** / **Deny** approval cards.
  - Registers a global `Cmd+Shift+Escape` (macOS) / `Ctrl+Shift+Escape` (non-macOS) stop shortcut while an active or paused run is visible.
- `src/components/sidebar/browser-tabs-drawer.tsx`:
  - Adds a compact agent badge + status dot, hover **Stop** button, and **Take Control** / **Stop Agent** context menu items on agent-controlled tabs only. Normal tabs are unchanged.
- `src/components/layout/browser-view.tsx` and `src/components/sidebar/tree-view.tsx`:
  - Subscribe to `browser:automation` daemon events and reconcile on `focus`/`online` events.
  - Browser-chrome user navigation actions (address bar Enter, Back, Forward, Reload) call `notifyHumanInput(active.id, kind)` when `active.agentControl?.state === "active"`.

## Dew Architectural Reference Mapping

No external code or dependency from Dew was imported. A1 adapts the following supervision concepts natively within Cabinet's MIT Rust/TypeScript codebase:

| Concept (Dew reference) | Cabinet A1 implementation |
|---|---|
| Explicit human ownership state machine | `AgentRunState` (`active`, `paused`, `revoked`, `completed`, `failed`) with monotonic `grantGeneration` |
| Immediate human takeover & cancellation | `takeover_run` / `stop_run` with atomic bridge flags and `watch` cancellation of queued actions |
| Scoped authority & pending approvals | Per-run `allowedOrigins` enforcement in `cdp_bridge.rs` and `AgentApprovalRequest` cards with sanitized URLs |
| Always-reachable emergency stop | Visible **Stop** button in control bar and tab row plus `Cmd/Ctrl+Shift+Escape` shortcut |
| Honest reporting of in-flight actions | `TakeoverResponse.alreadyDispatched` surfaces actions already sent before pause/stop |

## Known Gap: In-Page Input Attribution (Deferred to B0b)

Chromium renders tabs inside an out-of-process `WebContents` overlay, so raw in-page mouse clicks, scrolls, and keystrokes inside web content are **not** directly observable by the React shell in A1.

- **Active in A1:** Explicit **Take Control**, **Stop** (button + `Cmd/Ctrl+Shift+Escape`), tab-row **Take Control** / **Stop Agent**, and browser-chrome navigation hooks (address bar Enter, Back, Forward, Reload calling `notifyHumanInput`).
- **Deferred to B0b:** Raw in-page input attribution via native Swift/AppKit view input hooks once Cabinet embeds the native browser host.

## Security Properties

- Zero `--remote-debugging-port` or user-global browser MCP configuration.
- All automation control routes enforce `require_loopback_browser_automation` (remote `Origin` rejected with `403`).
- Action labels and approval URLs strip query strings, fragments, and secret-like parameters.
- Fail-closed on daemon restart: no active run grants or pending approvals persist across restarts.
- Default-off normal browsing stays completely unaffected.

## Verification Matrix

- Rust unit & integration tests: `cargo test --workspace --offline` (incl. `normalize_allowed_origin_and_sanitize_action_label`, `bridge_enforces_pause_revocation_origin_scope_and_protected_captures`, `a1_takeover_stop_resume_queued_cancel_approvals_and_secret_hygiene`).
- Node daemon integration tests: `test/agent-tab-controls.test.ts` and `test/rust-browser-automation.test.ts` (real isolated `cabinetd`).
- Frontend lint/typecheck/build: `npx eslint`, `npx tsc --noEmit`, `npm run spa:build`.
- Desktop SPA E2E tests: `e2e-desktop/agent-tab-controls.spec.ts` and `e2e-desktop/browser-tabs-sessions.spec.ts`.

## Rollback

A1 lives exclusively on `feat/agent-tab-controls` in `/Users/odebroqueville/Developer/cabinet-a1` and does not modify `main` or `/Applications/Cabinet.app`. To abandon or revert:

```bash
git -C /Users/odebroqueville/Developer/cabinet worktree remove /Users/odebroqueville/Developer/cabinet-a1
git -C /Users/odebroqueville/Developer/cabinet branch -D feat/agent-tab-controls
```
