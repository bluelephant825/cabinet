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
   - **Phase 0:** Cargo workspace (`crates/cabinet-core`, `crates/cabinetd`), OpenAPI 3.1 emission, generated TS types, and typed client.
   - **Phase 1 (Current):** Persistent SQLite FTS5 search (`rusqlite` bundled), native OS file watching (`notify` — single-stream macOS FSEvents, eliminating Chokidar v5 fd exhaustion), room-confined atomic file operations, bearer-token auth parity, and opt-in `/api/search` routing via `CABINET_RUST_CORE_URL`.
   - **Phase 2:** Absorb remaining `server/` daemon services (`portable-pty`, cron scheduler, WebSocket event bus, CDP/AlohaJet bridge, SSRF-guarded downloads, linked `xlsx-engine` crate) and retire `better-sqlite3`/`node-pty`.
   - **Phase 3:** Migrate remaining Next.js API routes into `cabinetd` and serve the React 19 UI as a static Vite SPA directly from `cabinetd`.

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
