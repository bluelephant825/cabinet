# Cabinet Rust Application Core Architecture

Cabinet retains **TypeScript + React** for its UI and **`cabinet-chromium`** as its primary desktop shell, while incrementally migrating native application core responsibilities into a transport-agnostic Rust workspace (`crates/cabinet-core` + `crates/cabinetd`).

## Architectural Decisions

1. **Desktop shell stays `cabinet-chromium` (no Tauri WebView shell):**
   - Cabinet requires real MV3 Chrome extensions, private CDP (`--remote-debugging-pipe`) for AlohaJet and `cabinet-browser`, and in-window composited tab cutouts (`window.cabinetHost.layout.setContentBounds`).
   - System WebViews (`wry` / WKWebView / WebView2 / WebKitGTK) cannot host that surface, and running Chromium as a floating sidecar reintroduces macOS window-sync/TCC regressions.
   - `src/lib/host/` remains the clean host privilege boundary across `chromium` and `web` modes.
2. **OpenAPI-first typed boundary (works identically on desktop, LAN, and `CABINET_CLOUD=1`):**
   - `cabinetd` exposes an OpenAPI 3.1 contract generated directly from Rust types (`utoipa`) at `GET /openapi.json` and via `cabinetd --print-openapi`.
   - `openapi/cabinet-core.openapi.json` is the committed source of truth; TypeScript types (`src/lib/core/generated/openapi.d.ts`) and `src/lib/core/client.ts` consume it directly.
   - Because the contract is HTTP + WebSocket over loopback/TLS rather than WebView-only IPC, the same frontend works across desktop (`Cabinet.app`), local CLI, self-hosted LAN/VPS, and `CABINET_CLOUD=1`.
3. **Incremental Strangler-Fig migration:**
   - **Phase 0 (Done):** Cargo workspace (`crates/cabinet-core`, `crates/cabinetd`), OpenAPI 3.1 emission, generated TS types, and typed client.
   - **Phase 1 (Done):** Persistent SQLite FTS5 search (`rusqlite` bundled), native OS file watching (`notify` — single-stream macOS FSEvents, eliminating Chokidar v5 fd exhaustion), sidebar `TreeNode` builder + live FSEvents-invalidated `TreeCache`, room-confined atomic file CRUD + move/delete, SSRF guard, SSE event bus (`/v1/events`), bearer-token auth parity, and opt-in `/api/search` + `/api/tree` routing via `CABINET_RUST_CORE_URL`.
   - **Phase 2A (Done):** Unified `.cabinet.db` SQLite migration runner (embedded `server/migrations/001..007.sql`, WAL mode, `schema_version` parity, `GET /v1/db/status`), native cross-platform PTY session manager (`portable-pty`, `/v1/pty/sessions*` + live SSE `pty:output`/`pty:exit`), and `npm run dev:core` / `npm run dev:all:rust`.
   - **Phase 2B (Done):** NUL-framed CDP `--remote-debugging-pipe` client + isolated session routing (`crates/cabinet-core/src/cdp.rs`), 5-field cron scheduler (`/v1/scheduler/jobs*` + minute ticker), native Rust desktop supervisor (`crates/cabinet-supervisor`) replacing the Node SEA launcher without `postject`, and opt-in `scripts/package-chromium-app.mjs --rust-supervisor` packaging.
   - **Phase 3A (Done):** Binary/text asset serving and atomic writes (`GET/PUT/DELETE /v1/assets/{path}` with MIME detection, weak `ETag` / `304`, HTTP `Range` / `206`, binary document write guard, and opt-in `/api/assets/[...path]` Strangler-Fig routing) plus `CABINET_STATIC_DIR` static SPA hosting with `index.html` client-route fallback.
   - **Phase 3B (Done):** Flag-injection-safe Git operations (`crates/cabinet-core/src/git.rs`, `/v1/git/status`, `/v1/git/log`, `/v1/git/diff`, `/v1/git/commit`), `PageDocument.assetBase` parity, and end-to-end `--rust-supervisor` `Cabinet.app` macOS arm64 packaging verification (`CabinetSupervisor` 759 KB + `cabinetd` 8.6 MB vs 137 MB Node SEA, passing `codesign --verify --deep --strict`).
   - **Phase 3C (Done):** Made native Rust `CabinetSupervisor` + `cabinetd` the default desktop packaging path in `scripts/package-chromium-app.mjs` (with `--legacy-node-sea` fallback), added `GET /v1/system/info`, added `GET /api/health/core` and `src/lib/core/server.ts`, and wired opt-in Strangler-Fig routing (`CABINET_RUST_CORE_URL`) into `/api/git/log/[...path]`, `/api/git/diff/[hash]`, and `/api/git/commit`.
   - **Phase 4A (Done):** Pure-Rust PBKDF2-HMAC-SHA256 `kb-auth` verification (`crates/cabinet-core/src/auth.rs`, byte-for-byte parity with `src/lib/auth/kb-auth.ts`, `/v1/auth/status`, `/v1/auth/verify`) and browser security primitives (`crates/cabinet-core/src/browser.rs` — tab URL allowlist, loopback origin eligibility, CDP bridge method allowlist, CRX2/CRX3 header stripping, and per-run AlohaJet capability/target-ownership registry `/v1/browser/*`).
   - **Phase 4B (Done):** Rooms v3 workspace manager (`crates/cabinet-core/src/rooms.rs` — room discovery, atomic `.cabinet` manifest create/update with explicit `null` field clearing, reversible `.trash/` soft-delete, `GET/POST/PATCH/DELETE /v1/rooms`, and opt-in `/api/rooms` Strangler-Fig routing) plus fail-closed room-scoped agent persona and conversation listing (`crates/cabinet-core/src/agents.rs`, `GET /v1/agents/personas`, `GET /v1/agents/conversations`).
   - **Phase 5A (Done):** Full atomic agent persona CRUD (`GET/PUT/DELETE /v1/agents/personas/{slug}`) and multi-turn conversation store CRUD (`POST /v1/agents/conversations`, `GET/PATCH/DELETE /v1/agents/conversations/{id}`, `POST /v1/agents/conversations/{id}/turns`) with on-disk parity to `conversation-store.ts` (`meta.json` unknown-field preservation, Turn 1 `prompt.md` + `transcript.txt` synthesis, `turns/NNN-(user|agent).md` YAML frontmatter), `EventBus` broadcasts, and macOS canonical-root `room_of` fix.
   - **Phase 5B (Done):** Native WebSocket PTY streaming in `cabinetd` (`GET /v1/pty/sessions/{id}/ws` + drop-in `WebTerminal`-compatible `GET /api/daemon/pty` with atomic replay buffer + live broadcast channel, binary PTY frames, JSON `resize`, and `exit` frames), `ptyWsUrl`/`daemonPtyWsUrl` helpers in `CabinetCoreClient`, and opt-in Strangler-Fig routing in `/api/auth/check` and `/api/daemon/auth` (`CABINET_RUST_CORE_PTY_WS=1`).
   - **Phase 6A (Done):** Native Rust agent provider discovery (`GET /v1/agents/providers`), universal CLI error classifier (`cli_not_found`, `auth_expired`, `rate_limited`, `model_unavailable`, `session_expired`, `context_exceeded`, `timeout`, `transport`), and room-confined async CLI runner (`crates/cabinet-core/src/runner.rs`, `/v1/agents/runs*`) with nested-session env scrubbing (`CLAUDECODE`), timeout/cancellation support, automatic conversation turn persistence, and `EventBus` lifecycle broadcasts.
   - **Phase 6B (Done):** Connected `JobScheduler` directly to `AgentRunner` with atomic `.cabinet-state/scheduled-jobs.json` persistence across restarts so cron ticks and manual triggers autonomously execute agent runs and persist `trigger: "job"` conversations inside `cabinetd` without the Node daemon.
   - **Phase 7A (Done — Cabinet v0.7.3):** Hardened native Rust `CabinetSupervisor` (`CABINET_RUST_CORE_URL` health-gated with `CABINET_DISABLE_RUST_CORE=1` opt-out, `cabinetd.log` redirection, shared `CABINET_DAEMON_TOKEN`, `launcher.pid` cleanup), fixed Next.js standalone `outputFileTracingExcludes` (`"*"` wildcard + defense-in-depth pruning of `target/`, `crates/`, `build/`, `openapi/` in `scripts/copy-standalone-assets.mjs`), and packaged Cabinet `v0.7.3` macOS arm64 (`Cabinet-0.7.3-macos-arm64.zip` = 467.9 MB vs 626.7 MB in `v0.7.2`, saving 159 MB while shipping the full native Rust core).
   - **Phase 7B (Done):** Scaffolded the standalone Vite 6 + React 19 + Tailwind v4 SPA build (`vite.config.ts`, `index.html`, `src/spa/{main,app}.tsx`, and 4 `next/*` compatibility shims covering all 25 UI imports), compiling all 9,551 Cabinet UI modules into `dist/spa/` and verified live serving directly from `cabinetd`'s `CABINET_STATIC_DIR`.
   - **Phase 8 (Done):** Added full arbitrary-frontmatter page read/write, folder creation, rename, delete-or-dir (`crates/cabinet-core/src/files.rs`), atomic `.home/home.json` patching (`rooms.rs`), and the browser-facing `/api/*` SPA compatibility router (`crates/cabinetd/src/spa_compat.rs` — health, `kb-auth` cookie auth/login, `/api/daemon/auth`, tree, search, pages CRUD, assets/Range/ETag, rooms/active, cabinets, git, agents/providers/conversations/SSE, and bookmarks) so the Vite React 19 SPA runs Cabinet's core workspace directly against `cabinetd` without Next.js.
   - **Phase 9 (Done):** Added native document sidecar bridge (`crates/cabinet-core/src/documents.rs` — `vision-ocr`, `xlsx-sidecar`, GenOffice discovery + room-confined execution at `/v1/documents/{status,ocr,xlsx}`), native `ChromiumHostManager` (`crates/cabinet-core/src/browser.rs` — strictly `--remote-debugging-pipe`, `/v1/browser/host/{status,launch}`, drop-in `POST /browser/launch`), and remaining SPA workspace routes (`/api/upload/*`, `/api/canvas`, `/api/user/profile`, `/api/agents/skills`, `/api/history/activity`, `/api/pages/public`, `/api/telemetry`).
   - **Phase 10 (Done — Cabinet v0.8.0, 100% Node-Free Desktop):** Added Node-free runtime mode to `CabinetSupervisor` (`crates/cabinet-supervisor`) launching `cabinetd` on the stable `appPort` with `CABINET_STATIC_DIR=Resources/spa` and calling `POST /browser/launch` directly on `cabinetd` with zero Node processes; promoted Node-free Rust + Vite SPA to the default desktop packaging mode in `scripts/package-chromium-app.mjs` (with `--with-node-backend` and `--legacy-node-sea` escape hatches), dropping `bin/node`, `.next/standalone`, and `cabinet-daemon.cjs` from `Cabinet.app` (`Cabinet-0.8.0-macos-arm64.zip` = **326.5 MB**, **300.1 MB / 48% smaller** than `v0.7.2`'s 626.7 MB).

## Running & Verifying

```bash
# Build and test Rust crates
npm run core:build
npm run core:test

# Regenerate OpenAPI spec and TypeScript schema
npm run core:openapi

# Run cabinetd locally against your data directory
CABINET_DATA_DIR=./data npm run core:dev

# Route Next.js /api/search through cabinetd (opt-in Strangler-Fig mode)
CABINET_RUST_CORE_URL=http://127.0.0.1:3002 npm run dev:all
```
