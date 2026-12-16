# Cabinet · Phase P1 Vertical Host Contracts

- **Branch:** `refactor/shared-host-contracts`
- **OpenAPI Source of Truth:** [`openapi/cabinet-core.openapi.json`](../../openapi/cabinet-core.openapi.json) (`100` paths, `206` schemas)
- **Generated TypeScript Types & Client:** [`src/lib/core/generated/types.ts`](../../src/lib/core/generated/types.ts), [`src/lib/core/client.ts`](../../src/lib/core/client.ts)
- **Shared Fixtures:** [`test/fixtures/host-contracts/`](../../test/fixtures/host-contracts)

---

## 1. Vertical-Path Contract Inventory

Every client (React SPA, future Swift macOS shell, CLI tools) talks to Rust `cabinetd` over loopback HTTP (`Authorization: Bearer <token>` on `/v1/*`) using these additive, version-tolerant contracts:

| Domain | Endpoints | Request / Response Schemas | Conflict / Error / Timeout Semantics |
|---|---|---|---|
| **Workspaces (Rooms)** | `GET /v1/rooms` | `RoomsListResponse` (`defaultRoom`, `home: HomeConfig`, `rooms: RoomMeta[]`) | `401` (`unauthorized`) when bearer token missing/wrong |
| **Documents (Read / Save)** | `GET /v1/files/page?path=...`, `PUT /v1/files/page` | `PageDocument` (`modified`), `WritePageRequest` (`expectedModified?`), `WritePageResponse` (`modified?`) | Omitting `expectedModified` preserves unconditional atomic save. Passing a stale `expectedModified` returns **`409 Conflict`** (`ApiErrorBody` `code: "conflict"`) without touching disk. |
| **Browser Tabs** | `GET /v1/browser/tabs`, `POST /v1/browser/tabs`, `POST /v1/browser/tabs/{id}/activate`, `POST /v1/browser/tabs/{id}/close`, `POST /v1/browser/tabs/{id}/navigate`, `GET /v1/browser/tabs/{id}/extract` | `BrowserTabsResponse`, `OpenTabRequest`, `NavigateTabRequest`, `BrowserTabResponse`, `BrowserOkResponse`, `ExtractedTabContent` | `GET /v1/browser/tabs` returns `{ tabs: [] }` when Chromium is stopped. `open`/`navigate` validate URLs via `validate_tab_url` and reject disallowed schemes (`javascript:`, `file:`, `data:`) with **`400`** (`invalid_path`). CDP pipe requests time out at `15s` in `CdpPipeHandle`. |
| **Durable Tab Workspace** | `GET/PUT /api/browser/workspace?room=...` | `BrowserWorkspace` (`version: 1`, `favorites`, `folders`, `openTabs`, `lastActiveUrl`) | Ephemeral CDP `targetId` (`tabId`) is stripped by both [`stripTransientTabIds`](../../src/lib/browser/sidecar-client.ts) and Rust [`sanitize_durable_browser_workspace`](../../crates/cabinet-core/src/browser.rs) before disk writes; unknown top-level and item fields are preserved. |
| **Agents & Automation Runs** | `GET /v1/agents/runs`, `GET /v1/agents/runs/{id}`, `POST /v1/agents/runs/{id}/cancel`, `GET/POST /v1/browser/automation/runs`, `DELETE /v1/browser/automation/runs/{run_id}` | `AgentRunInfo`, `AutomationRunInfo`, `SchedulerOkResponse` | Default-deny capability isolation; cancelling/releasing unknown run returns **`404`** (`not_found`). |
| **Event Stream** | `GET /v1/events?channel=*` (SSE) | `CoreEvent` (`channel`, `eventType`, `path?`, `timestamp`) | Broadcast channel (`tokio::sync::broadcast`); clients must tolerate duplicate deliveries (`dedupeCoreEvents` by `(channel, eventType, path, timestamp)`), reconnect on stream drop, and re-fetch authoritative state (`GET /v1/rooms`, `GET /v1/browser/tabs`, `GET /v1/files/page`). |

---

## 2. Host-Local Boundary (`window.cabinetHost` vs `cabinetd`)

Operations that depend on OS windows, AppKit/Chromium view hierarchies, or local shell chrome remain strictly local to the active host adapter ([`src/lib/host/types.ts`](../../src/lib/host/types.ts)):
- **Host-local (`CabinetHost` / future Swift shell):** `layout.setContentBounds` (in-window tab bounds, exclusion holes, corner radii), `windows.{open,focus,relaunch,onFullscreenChanged}`, `system.{openExternal,openPath,preferredLanguages,showToast,onOpenUrl}`, `extensions.triggerAction` (anchored popup), and `pdf.save`.
- **Daemon-owned (`cabinetd` HTTP + SSE):** durable rooms/files/tree/search/git, browser tab lifecycle (`ChromiumHostManager`), browser workspace/bookmarks/history persistence, agent runs, and AlohaJet capability isolation.

---

## 3. Compatibility, Downgrade & Backup Guarantees

- **No graph or `.cabinet.db` schema changes:** P1 makes zero changes to SQLite migrations or `cabinet-analysis` graph stores.
- **Additive `browser-workspace.json` compatibility:** Removing `tabId` from persisted JSON keeps `version: 1` intact. Older clients/builds reading a `tabId`-free workspace treat `tabId` as optional (`tabId?: string`) and match by normalized URL cleanly (`mergeLiveTabsIntoOpenTabs`). Unknown fields added by newer versions are preserved across `sanitize_durable_browser_workspace` round-trips.
- **Backup/rollback:** `browser-workspace.json` lives per-room at `<room>/.agents/.config/browser-workspace.json`; copying that file backs up all favorites, folders, and saved vertical tabs before testing.
- **No mandatory Swift tooling:** [`scripts/verify-swift-contracts.swift`](../../scripts/verify-swift-contracts.swift) is an optional standalone verifier; ordinary Rust and TypeScript/SPA workflows (`cargo test`, `npm test`, `npm run spa:build`, `npm run test:e2e:desktop`) never invoke Swift or Xcode.
