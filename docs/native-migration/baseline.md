# Cabinet · Phase P0 Desktop & Architecture Baseline

- **Date:** 2026-12-16
- **Branch:** `test/desktop-baseline` (branched from `main` at `53ce1136`, no production behavior changes)
- **Benchmark Artifact:** [`docs/native-migration/baseline-spa-quick.json`](./baseline-spa-quick.json)
- **Smoke Entry Point:** [`scripts/smoke-desktop-baseline.ts`](../../scripts/smoke-desktop-baseline.ts) (`npm run smoke:desktop-baseline`)

---

## 1. Environment, Revisions & Packaged Artifacts

### Repository & Engine Revisions

| Component | Branch / Tag | Revision | Notes |
|---|---|---|---|
| `cabinet` (`origin`: `bluelephant825/cabinet`) | `main` | `53ce1136` | `package.json` version `1.1.0`; Node-free Rust + Vite SPA default |
| Sibling `../cabinet-chromium` | `main` (ahead 1 of `origin/main` `d89d0b7`) | `e5de198` | Upstream `CHROMIUM_VERSION`: `160.0.8195.35`; 20 patches (`0001`–`0020` in `patches/SERIES`) |
| `../cabinet-chromium` `origin/main` | tag `cabinet-156.0.8078.73` | `d89d0b7` | Local `main` carries the Chromium 160 upgrade (`e5de198`) unpushed to `origin` |

### Machine & Toolchain

- **OS / Hardware:** macOS `27.2.1` (Build `26B131`), `arm64`, Apple M4, `16 GiB` RAM (`17179869184` bytes)
- **Toolchains:** Node `v26.8.1`, npm `12.0.2`, `rustc` / `cargo` `1.98.1`, Apple Swift `6.4.4`, Xcode `27.3` (`27C47`)
- **GN Release Flags (`../cabinet-chromium/args/mac-arm64-release.gn`):** `is_debug = false`, `is_component_build = false`, `symbol_level = 0`, `blink_symbol_level = 0`, `v8_symbol_level = 0`, `is_official_build = false`, `dcheck_always_on = false`, `target_cpu = "arm64"`, `proprietary_codecs = true`, `ffmpeg_branding = "Chrome"`, `media_use_openh264 = true` (`mac_sdk_path` injected to `MacOSX26.5.sdk` by `scripts/build.sh`).
- **Bundle Signing:** Ad-hoc signed via `codesign --force --deep --sign -` in [`scripts/package-chromium-app.mjs`](../../scripts/package-chromium-app.mjs). `dist/Cabinet.app` passes `codesign --verify --deep --strict` and reports `Chromium 160.0.8195.35`. No Developer ID signing or notarization yet.

### Existing Packaged Bundle Footprint (`dist/Cabinet.app`)

| Artifact | Size | Role |
|---|---|---|
| `dist/Cabinet.app` | `1.1 GiB` (`du -sh`) | Packaged Node-free macOS desktop bundle (`com.runcabinet.cabinet`) |
| `dist/Cabinet-1.1.0-macos-arm64.zip` | `392,074,875` bytes | Release archive (`ditto -c -k --keepParent`, xattrs stripped) |
| `Contents/MacOS/Cabinet` | `86,336` bytes | Swift AppKit protocol bridge (`launcher/cabinet-protocol-bridge.swift`) |
| `Contents/MacOS/CabinetSupervisor` | `861,488` bytes | Rust process supervisor (`crates/cabinet-supervisor`) |
| `Contents/MacOS/cabinetd` | `118,988,112` bytes | Rust HTTP/WS/CDP/SQLite/FTS5/SPA server (`crates/cabinetd`) |
| `Contents/MacOS/cabinet-analysis` | `101,585,280` bytes | Rust analysis engine binary (`crates/cabinet-analysis`) |
| `Contents/MacOS/Chromium` | `33,568` bytes | Thin `cabinet-chromium` host executable + `Chromium Framework.framework` |
| `Contents/Resources/spa` (`dist/spa`) | `272 MiB` | Compiled Vite 6 + React 19 + Tailwind v4 SPA |

---

## 2. Verified Launch Chain & Production Route Map

### Verified Default Launch Chain (Zero Node.js Processes)

```text
macOS LaunchServices / kAEGetURL (cabinet://new)
  └─▶ Contents/MacOS/Cabinet (Swift AppKit, .prohibited activation policy)
        └─ spawns with CABINET_PROTOCOL_BRIDGE=1 + stdin JSON {"uri":...} pipe
        └─▶ Contents/MacOS/CabinetSupervisor (Rust, single-instance launcher.pid)
              ├─ resolves managedDataDir, stable appPort, 64-char daemon-token
              ├─ node_free_mode = true (cabinetd + Resources/spa present, no server.js)
              ├─ registers clipper native-messaging manifests
              └─▶ Contents/MacOS/cabinetd (127.0.0.1:<appPort>, CABINET_STATIC_DIR=Resources/spa)
                    └─ POST /browser/launch (bearer token)
                    └─▶ Contents/MacOS/Chromium (--remote-debugging-pipe on child FDs 3/4,
                                                  --cabinet-ui-url=http://127.0.0.1:<appPort>,
                                                  --user-data-dir=<userData>/Browser/Profile)
                          ├─ Shell WebContents -> http://127.0.0.1:<appPort>/ (window.cabinetHost)
                          └─ Tab WebContents -> positioned via host.layout.setContentBounds()
```

### Verified Production Route Ownership

| Workflow | Default Packaged Path (`Cabinet.app`) | Status in Node-Free `cabinetd` |
|---|---|---|
| Open / edit / save note | `GET/PUT /api/pages/{*path}` (`crates/cabinetd/src/spa_compat.rs` + `crates/cabinet-core/src/files.rs`) | **Verified live** |
| Create typed file (MD/MDX/LaTeX/Typst/etc.) | `POST /api/system/create-file` (`crates/cabinet-core/src/create_file.rs`) | **Verified live** |
| Import / upload PDF or asset | `POST/PUT /api/upload/{*path}`, `GET/PUT/DELETE /api/assets/{*path}` (`assets.rs`) | **Verified live** |
| Tree refresh & FTS5 search | `GET /api/tree`, `GET /api/search`, `/v1/tree`, `/v1/search` (`tree.rs`, `search.rs`) | **Verified live** |
| Git history & commit | `GET /api/history/{activity,file}`, `/v1/git/{status,log,diff,commit}` (`git.rs`) | **Verified live** |
| Open / navigate / extract / focus tab | `ChromiumHostManager` over `--remote-debugging-pipe` (`crates/cabinet-core/src/browser.rs`) + `/api/browser/tabs*` + `window.cabinetHost.layout.setContentBounds` | **Verified live** |
| Extensions (list / install / enable / popup) | `GET /api/browser/extensions` returns `{ "extensions": [] }` stub (`spa_compat.rs:4954-4960`); `POST`/`DELETE`/`enable`/`pin` unimplemented in `cabinetd`; popup UI bridge `extensions.triggerAction` implemented in `cabinet-chromium` patch `0008` | **Stubbed in `cabinetd`** (full logic only in legacy Node `server/browser/extension-manager.ts`) |
| AlohaJet agent browser automation | `GET /api/browser/automation/status` returns hardcoded disabled stub (`spa_compat.rs:4962-4978`); `/v1/browser/automation/runs*` holds in-memory run/target registry; `CdpPipeClient` has `claim_isolated_session` | **Stubbed in `cabinetd`** (live WebSocket bridge, binary manager, `cabinet-browser` CLI shim, and SSRF downloads only in legacy Node `server/browser/`) |

---

## 3. Plan Assumptions Verification

| Plan Assumption | Verified Codebase Reality | Impact |
|---|---|---|
| "Trace the packaged build... does the default package still serve the Vite SPA through Rust `cabinetd` with zero Node processes?" | **Confirmed.** Since v0.8.0 (`docs/RUST_CORE_ARCHITECTURE.md`), `scripts/package-chromium-app.mjs` defaults to Node-free `CabinetSupervisor` + `cabinetd` + `dist/spa` (verified in `dist/Cabinet.app`: no `bin/node` or `server.js`). `--with-node-backend` and `--legacy-node-sea` are opt-out flags only. | Do not test or target Next.js/Electron as the desktop baseline; browser gaps must be closed in Rust `cabinetd`. |
| "`AGENTS.md`, `docs/AGENTS.md` and applicable nested instructions" | **`docs/AGENTS.md` does not exist.** Its subsystem rules live in [`docs/CLAUDE.md`](../CLAUDE.md), which still documents the older Next.js + Electron + Node daemon architecture. | Update documentation references in P1/cleanup; use `AGENTS.md` + `docs/RUST_CORE_ARCHITECTURE.md` + `docs/DESKTOP_TESTING.md` as current truth. |
| "The sibling Chromium patch set was unavailable when drafting this plan." | **Available locally** at `../cabinet-chromium` (`e5de198`), with 20 exported patches (`0001`–`0020`), GN args, build scripts, and `CHROMIUM_VERSION = 160.0.8195.35`. | Engine capabilities (`window.cabinetHost`, exclusion holes, `extensions.triggerAction`, `cabinet://` deep links, hardware `cornerRadius`) are concrete and auditable. |
| "Known limitation: cold start drops `cabinet://` deep links via Node launcher" (`docs/CHROMIUM_HOST.md`) | **Already fixed in code.** `launcher/cabinet-protocol-bridge.swift` catches `kAEGetURL` Apple Events at cold start and pipes them to `CabinetSupervisor`, which launches Chromium with them once ready (`crates/cabinet-supervisor/src/main.rs`). | Update stale docs; do not re-implement cold-start deep links. |
| "`npm run test:unit` is insufficient; run isolated `seed-cabinet` tests via `npm test`" | **Confirmed.** `package.json` `test:unit` runs only `test/update-system.test.ts`; `npm test` runs `scripts/run-unit-tests.mjs` against a temp copy of `test/support/fixtures/seed-cabinet`. | Keep using `npm test` and note `seed-cabinet` lacks `.agents/.config/workspace.json` (which triggers first-run onboarding in SPA UI tests unless seeded). |
| "`window.cabinetHost` calls, bounds, and `web` mode fallback" | **Confirmed.** `src/lib/host/{index,types,chromium-host,web-host}.ts` cleanly separates `chromium` vs `web` capabilities; `BrowserView` uses `getHost()` + `/api/browser/*` + `useDaemonChannel("browser")`. | Boundary is already clean; P1 should align `/api/browser/*` and `/v1/browser/*` contracts without breaking web mode. |

---

## 4. Already-Implemented Functionality (Do Not Rebuild)

- **Node-free desktop packaging & Swift cold-start bridge:** `launcher/cabinet-protocol-bridge.swift`, `crates/cabinet-supervisor`, `crates/cabinetd`, `scripts/package-chromium-app.mjs`.
- **Isolated desktop SPA Playwright & perf harness:** [`test/support/desktop-spa-harness.ts`](../../test/support/desktop-spa-harness.ts), [`e2e-desktop/desktop-spa.spec.ts`](../../e2e-desktop/desktop-spa.spec.ts), [`playwright.desktop.config.ts`](../../playwright.desktop.config.ts), [`scripts/bench-desktop-baseline.ts`](../../scripts/bench-desktop-baseline.ts), [`docs/DESKTOP_TESTING.md`](../DESKTOP_TESTING.md).
- **Mock-keychain isolated Chromium test launcher:** [`test/support/test-chromium-launcher.ts`](../../test/support/test-chromium-launcher.ts) (enforces temp profile containment, `--use-mock-keychain`, and rejects TCP debug ports).
- **OpenAPI 3.1 contract & TS client generation:** `npm run core:openapi` -> `openapi/cabinet-core.openapi.json` (`95` paths, `197` schemas) + `src/lib/core/generated/types.ts` + `src/lib/core/client.ts`.
- **Per-room browser workspace & SQLite history:** `GET/PUT /api/browser/workspace` (`browser-workspace.json`), `GET/POST/DELETE /api/browser/history` (`.cabinet.db`), `src/stores/browser-store.ts`.
- **Agent cancellation & browser run-ownership primitives:** `/v1/agents/runs/{id}/cancel`, `/v1/analysis/runs/{id}/cancel`, `AutomationRunRegistry` (`/v1/browser/automation/runs*`), `validate_tab_url`, `is_loopback_origin`, `is_allowed_bridge_cdp_method`, `CdpPipeClient::claim_isolated_session`.
- **`CabinetHost` seam & unit tests:** `src/lib/host/*`, `test/host-detection.test.ts`, `test/host-web-adapter.test.ts`.

---

## 5. Architectural Conflicts, Gaps & Unnecessary Work

1. **Blocker for A1 & B0 browser tests in Node-free `Cabinet.app`:** `cabinetd` currently stubs `GET /api/browser/extensions` (`[]`) and `GET /api/browser/automation/status` (`enabled: false`), and lacks `ExtensionManager`, AlohaJet binary management, the loopback WebSocket CDP capability bridge, `cabinet-browser` CLI parity, and SSRF-safe `browser_download`/`browser_save_page`/`browser_import_pdf`. Until ported from `server/browser/` into `crates/cabinet-core` + `crates/cabinetd`, extension-matrix and live AlohaJet tests only work against the legacy Node daemon.
2. **Dual API surface (`/v1/*` typed OpenAPI vs `/api/browser/*` untyped `spa_compat.rs`):** `openapi/cabinet-core.openapi.json` covers `/v1/browser/host/*`, `/v1/browser/policy/validate-url`, and `/v1/browser/automation/runs*`, while all active tab, history, bookmark, and workspace endpoints live in untyped `spa_compat.rs` returning raw `serde_json::Value`.
3. **Ephemeral CDP `targetId` persisted as workspace `tabId`:** `src/stores/browser-store.ts:132` writes `tabId: live.id` (which equals CDP `target_id` in `crates/cabinet-core/src/browser.rs:1491`) to `browser-workspace.json`, violating the architecture decision to never persist CDP target IDs as durable identity.
4. **Proprietary codec redistribution check before R1:** `../cabinet-chromium/args/mac-arm64-release.gn` sets `proprietary_codecs = true`, `ffmpeg_branding = "Chrome"`, `media_use_openh264 = true`. Binary redistribution and codec licensing must be audited before public release.
5. **Unnecessary work to skip:** Do not rebuild `bench-desktop-baseline.ts` or `desktop-spa-harness.ts`, do not design A2 from scratch (harden existing `browser-workspace.json`), and do not target Electron or floating CfT sidecars.

---

## 6. Recommended Revisions to the Implementation Plan

1. **P1 (Smallest Next Diff):** Do not duplicate existing `/v1/*` OpenAPI models (`files`, `tree`, `search`, `rooms`, `agents/runs`). Limit P1 to:
   - Adding typed OpenAPI schemas/routes (or shared JSON contract fixtures) for `/v1/browser/tabs*` and `browser:*` events aligned with `src/lib/browser/sidecar-client.ts`;
   - Removing `targetId` persistence from `browser-workspace.json` (`src/stores/browser-store.ts`) in favor of stable Cabinet item IDs mapped transiently to live targets;
   - Fixing stale documentation references (`docs/AGENTS.md` -> `docs/CLAUDE.md`, cold-start deep link status in `docs/CHROMIUM_HOST.md`).
2. **Insert Prerequisite `A0` (or `P1b`) before `A1` & `B0`:** Port `ExtensionManager` (CRX unpack + `Extensions.loadUnpacked` on launch + enable/disable/pin/unpacked) and `BrowserAutomationService` (AlohaJet binary manager + loopback WebSocket CDP capability bridge wired to `ChromiumHostManager`'s `CdpPipeHandle` + `cabinet-browser` CLI parity) into Rust `cabinet-core` / `cabinetd` so the Node-free desktop build passes extension and agent-takeover acceptance tests.
3. **A2 Scope Adjustment:** Build A2 by evolving existing per-room `browser-workspace.json` (strip `tabId`, sanitize query strings/fragments/tokens, add named snapshots, private-mode exclusion, retention/expiry, and pre-restore preview).
4. **B0 Note:** `launcher/cabinet-protocol-bridge.swift` already proves Swift/AppKit compilation inside `scripts/package-chromium-app.mjs`. Keep B0 in a separate worktree and evaluate whether an AppKit/NSView host wrapper around `cabinet-chromium` or Cra's bridge is cleaner before adopting a second engine bridge.

---

## 7. Baseline Verification, Smoke Test & Benchmark Results

### Verification Runs (Sequential on Apple M4 / 16 GiB)

| Check | Command | Outcome | Notes |
|---|---|---|---|
| Smoke script lint | `npx eslint scripts/smoke-desktop-baseline.ts` | **Passed** (`0` errors, `0` warnings) | Clean |
| Rust workspace tests | `cargo test --workspace --offline` | **115 passed, 0 failed** | `cabinet-analysis` 12/12, `cabinet-core` 79/79, `cabinet-supervisor` 8/8 lib + 2/2 `clipper_native_host`, `cabinetd` 14/14. Note: `live_loopback_http_health_fetch_parses_json` fails in network-restricted sandbox and passes with loopback permitted. |
| OpenAPI idempotency | `npm run core:openapi` (x2) | **Passed** (`197` schemas, `95` paths, `0` git diff) | Reproducible & clean |
| Repo ESLint | `npm run lint` | **Exited 0** (`0` errors, `308` pre-existing warnings) | No new warnings introduced |
| Isolated JS/TS unit suite | `npm test` | **1817 passed, 18 failed, 4 skipped** (`1839` total, `13` suites) | Pre-existing failures on `main` (`53ce1136`); sandboxed run stalls on `test/browser-cdp-bridge.test.ts` loopback WS, ran with loopback permitted. |
| Desktop SPA E2E | `npm run test:e2e:desktop` | **4 passed** (`12.3s`) | Timed out in sandbox on loopback `fetch`; passed with loopback permitted. |
| P0 smoke test | `npm run smoke:desktop-baseline -- --out /tmp/cabinet-p0-smoke.json` | **2 passed, 1 skipped** | `packaged-bundle-and-supervisor-isolation` (`1382.13 ms`), `vertical-spa-note-article-pdf-history-restart` (`7536.93 ms`, `cabinetd` boot `109.21 ms`/`109.67 ms`, RSS `20.58 MiB`, `0` child PIDs, `1` PDF persisted across restart); `live-chromium-host-pipe` skipped unless `--live-chromium`. |
| P0 live Chromium probe | `npm run smoke:desktop-baseline -- --live-chromium` | **Passed (interactive GUI, `3/3`)** | Run outside sandbox on macOS (`2026-12-16T16:44:19.597Z`): `packaged-bundle-and-supervisor-isolation` (`1618.74 ms`), `vertical-spa-note-article-pdf-history-restart` (`7880.67 ms`, `boot1Ms: 114.07`, `boot2Ms: 109.82`, `cabinetdRssMiB: 20.66`), `live-chromium-host-pipe` (`3471.69 ms`, `chromiumPidPresent: true`, `chromiumHelperCount: 8`). Note: blocked inside network/GUI-restricted agent sandbox. |
| Quick SPA benchmark | `npm run bench:desktop -- --quick --out /tmp/cabinet-p0-bench-quick.json` | **Passed** (`19s`, loopback permitted) | Saved sanitized to `docs/native-migration/baseline-spa-quick.json`. |

### Pre-Existing `npm test` Failures Recorded on `main` (`53ce1136`)

18 failures across 10 files (all pre-existing; none introduced by P0):
- `src/lib/agents/provider-runtime.test.ts` (1): fallback to enabled default when requested provider disabled
- `src/lib/llm-wiki/normalizers.test.ts` (1): zip central directory error on format dispatch test
- `src/lib/llm-wiki/workflow.test.ts` (2): connected watcher and `reprocess-all` filter assertions
- `test/antigravity-models-parse.test.ts` (2): fallback to static list on empty/noise output
- `test/browser-session-open.test.ts` (1): `close()` listener notification when `targetDestroyed` arrives later
- `test/cabinet-v2.test.ts` (4): `StaleProcessError` (`active cabinet changed on disk`)
- `test/rust-core.test.ts` (1): `12 !== 9` end-to-end event/item count assertion
- `test/search-params-suspense.test.ts` (1): flags `spa/shims/next-navigation.ts` reading `useSearchParams()` without `<Suspense>`
- `test/side-drawer-lifecycle.test.ts` (5): `ReferenceError: safeReadDrawerWidth is not defined`

### Quick SPA Baseline Metrics (`docs/native-migration/baseline-spa-quick.json`, Seed `20261214`)

| Metric | Median | Min – Max / P95 | Raw / Scope |
|---|---|---|---|
| `cabinetd` cold boot (`/api/health`) | `106.67 ms` | `106.67 – 114.35 ms` | 2 cold runs (`114.35`, `106.67 ms`) |
| Page-to-editable (`.ProseMirror` visible) | `990.45 ms` | `990.45 – 1083.15 ms` | 2 cold runs (`1083.15`, `990.45 ms`), `7,842,027` JS bytes |
| `cabinetd` cold RSS | `33.81 MiB` | `33.81 – 35.31 MiB` | `cabinetd` process only (`35.31`, `33.81 MiB`) |
| Markdown 10 KB input-to-paint | `16.56 ms` | `16.45 – 16.91 ms` (p95 `16.91`) | 10 warm keystrokes |
| Markdown 500 KB input-to-paint | `16.66 ms` | `16.52 – 21.53 ms` (p95 `21.53`) | 10 warm keystrokes |
| Search API (`/api/search?scope=pages`) | `1.60 ms` | `0.45 – 3.62 ms` (p95 `3.62`) | `1,131` corpus pages; boot w/ index `205.32 ms`; RSS `22.34 MiB` |
| CSV 1k rows x 20 cols | `16.66 ms` input | `16.40 – 51.14 ms` (p95 `51.14`) | First table `951.80 ms`; `36` mounted rows / `736` cells |
| 32 MiB asset delivery (2x parallel + range) | `2.86 ms` range TTFB | `/api/health` median `0.99 ms` (max `4.13`) | Parallel dl `60.58 ms`; RSS `19.55 MiB` -> peak `24.94 MiB` |

### Verified vs Pending Hardware / GUI Baseline

- **Verified:** `Cabinet.app` Node-free bundle layout & strict signature, isolated `CabinetSupervisor`, `cabinetd` + `dist/spa` cold boot/RSS/typing/search/CSV/asset streaming, document edit/save/local-article/PDF-import/git-history/restart persistence, URL policy allowlist, default-deny automation, `AutomationRunRegistry` isolation, and live `cabinet-chromium` host-mode `--remote-debugging-pipe` launch/tab-open/extract/shutdown (`npm run smoke:desktop-baseline -- --live-chromium`, `3/3` passed, `3471.69 ms` live pipe check, `8` Chromium helpers).
- **Pending interactive macOS GUI / multi-trial hardware baseline:**
  1. Full benchmark (`npm run bench:desktop -- --out /tmp/cabinet-p0-bench-full.json`: 5 cold runs, 30 warm samples, 10k pages, 256 MiB asset);
  2. Full Chromium process-tree settled memory after 60s at `0`, `10`, and `25` tabs, tab-switch latency, and 5-minute background CPU across 5–10 paired trials;
  3. Extension popup & live AlohaJet automation matrix (blocked in Node-free `cabinetd` until Rust `cabinetd` implements extension & AlohaJet parity).

---

## 8. Rollback & P0 Gate

- **Worktree / branch isolation:** All P0 changes live solely on `test/desktop-baseline`. `main` remains untouched at `53ce1136`. User data (`~/Documents/Cabinet`, `~/Library/Application Support/Cabinet`) and `/Applications/Cabinet.app` were never modified.
- **Rollback:**
  ```sh
  git checkout main
  git branch -D test/desktop-baseline
  ```
- **P0 Gate:** Reproducible smoke script (`npm run smoke:desktop-baseline`), quick benchmark artifact (`docs/native-migration/baseline-spa-quick.json`), and architecture audit (`docs/native-migration/baseline.md`) are complete with zero production runtime changes.
