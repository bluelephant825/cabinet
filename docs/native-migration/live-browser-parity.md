# Phase A0.3 — Live Browser Parity Report

- **Date:** 2026-12-21
- **Plan Revision:** Cabinet Swift Migration Plan, Revision 6
- **Branch:** `test/live-browser-parity` (isolated worktree `../cabinet-live-parity`)
- **Base SHA (`origin/main`):** `31d6b9d8ccfeed56b5d7bb115b54bf1b01fb4be6`
- **Sibling Engine (`cabinet-chromium`):** `e5de198` (`Chromium 160.0.8195.35`, 20 patches `0001`–`0020`)
- **Production `/Applications/Cabinet.app`:** Untouched (verified below)

## 1. Environment & Binary Digests

- **Host:** macOS `darwin 27.3.0 (arm64)` (Apple Silicon M4 Mac mini, 16 GB unified memory)
- **Toolchains:** `rustc 1.98.1`, `cargo 1.98.1`, `node v26.8.1`, `Apple Swift 6.4.4`
- **Engine:** `Chromium 160.0.8195.35` (no Chromium rebuild performed)

| Binary | SHA-256 | Notes |
|---|---|---|
| `dist/Cabinet.app/Contents/MacOS/Cabinet` | `bcd032b024d7f9324d3c944425d1cdfaf9efa2f9d22e65894937706c2d67bd31` | Unchanged from `31d6b9d8` |
| `dist/Cabinet.app/Contents/MacOS/CabinetSupervisor` | `0dc7fc1194f40b742977751f7b9aecd6ddad8a7c38b100dc8f1b316229506658` | Unchanged from `31d6b9d8` |
| `dist/Cabinet.app/Contents/MacOS/cabinetd` (baseline) | `8a32a05b24053646b1d747ea07c99009e805142e821da7f733744c495a792b61` | Matches `31d6b9d8` & `/Applications/Cabinet.app` |
| `dist/Cabinet.app/Contents/MacOS/cabinetd` (candidate) | `daad6de52667d4fb81e82b3691f79db885aebe1750ccef0ae382b76d1e7a3ffb` | Built from `7319f655`, staged only in worktree `dist/Cabinet.app` |
| `dist/Cabinet.app/Contents/MacOS/Chromium` | `ed5c6312aeee898694870cd2f40a646fb6afa15881db188e251c539d40998923` | Unchanged from `31d6b9d8` |
| `Chromium Framework` | `0b096eb409691f7658751b7f528baf92c609f6e88a6d2612f3aeb184d1633539` | Unchanged from `31d6b9d8` |
| `alohajet 0.4.4` (extracted binary) | `345d1a787ffa8bf5198ee162eb1d57c45b09a7c56f99df7aa060b4b5725e0aab` | Read-only copy from local Cabinet support dir |

## 2. Commits on `test/live-browser-parity`

| Commit | Purpose |
|---|---|
| `b5384cc6` | Failing ownership regression test reproducing erroneous closing of human `/welcome` and `/thank-you` tabs |
| `3a5eb766` | Minimal attribution-based fix (`select_attributable_extension_onboarding_targets`) + focus restoration |
| `5c3e0590` | Probe detach guarantee test, `DeepLinkQueue` once-delivery test, and `e2e-desktop/startup-recovery.spec.ts` |
| `e2d8d155` | Deterministic MV3 fixture lifecycle test in `test/rust-browser-extensions.test.ts` |
| `1dce8c74` | Strict per-run `owned_targets` CDP target/event isolation + grant TTL expiry & cancel/disconnect revocation |
| `7319f655` | Git history commit on `browser_import_pdf` + post-fetch run-active guard + read-only write failure test |

## 3. Discrepancies Found vs Revision 6 & Shipped Code

1. **Stale `docs/BROWSER.md`:** Still documents legacy Next.js + Electron + Chrome for Testing (`153.0.8010.47`) rather than the Node-free `CabinetSupervisor` -> `cabinetd` -> `cabinet-chromium` (`160.0.8195.35`) stack. Preserved historical P0 docs; flag `docs/BROWSER.md` for a separate doc-refresh PR.
2. **Extension onboarding sweep ownership bug (fixed in `3a5eb766`):** At `31d6b9d8`, `sweep_new_extension_tabs_blocking` closed any newly opened `page` target matching `is_extension_onboarding_url(url)` (`/welcome`, `/thank-you`, `/onboarding`, etc.). Reproduced cleanly in `b5384cc6` (`must preserve human-welcome, but closed: ["human-welcome", "human-thanks", ...]`). Fixed by requiring attributable ownership (`chrome-extension://<loaded_rid>/...` or `openerId` matching a live target of a loaded extension), protecting pre-existing/restored tabs, the shell origin, and the last remaining page, and restoring focus to the prior active non-extension page.
3. **Per-run CDP target & event isolation gap (fixed in `1dce8c74`):** At `31d6b9d8`, `crates/cabinetd/src/cdp_bridge.rs` allowed `Target.getTargets`, `Target.attachToTarget`, and `Target.activateTarget` on any non-hidden `page` target (only `Target.closeTarget` checked `owned_targets`). Fixed so every bridge exposes, attaches, activates, closes, and forwards events strictly for its own `owned_targets` (plus opener-attributed popups), and detaches all child sessions on teardown.
4. **Grant expiry, cancellation & disconnect gap (fixed in `1dce8c74`):** `BrowserRunContext` had no TTL expiry, `cancel_agent_run_v1` / `release_browser_run_v1` did not call `browser_automation.release_run()`, and `scripts/browser-tool.ts` did not release its run on MCP stdio disconnect. All three are now wired (`CABINET_AUTOMATION_RUN_TTL_MS` configurable; default 30 min).
5. **PDF import history gap (fixed in `7319f655`):** `GET /api/history/file` reads `git_log`, while `browser_import_pdf` wrote the PDF and provenance JSON without recording a git commit. Added explicit-path `git_commit` when `.git` is present, plus post-fetch run-active check and provenance-failure rollback so cancelled/expired/failed imports leave zero partial files.
6. **Live AlohaJet `Target.getTargets` compatibility:** Verified that real `alohajet 0.4.4` handles an empty initial `Target.getTargets` list cleanly and operates normally on its own created tab under strict `owned_targets` isolation.
7. **Extracted vs archive AlohaJet hash:** `crates/cabinet-core/src/automation.rs` pins the macOS universal tarball SHA-256 (`6ba31017...`), while the extracted `alohajet` binary SHA-256 is `345d1a78...`. Both are consistent with `alohajet 0.4.4`.

## 4. Per-Case Verification Matrix

| Case ID | Revision | Expected Outcome | Observed Outcome | Status | Reproducible Command |
|---|---|---|---|---|---|
| `baseline-smoke-live` | `31d6b9d8` | 3/3 pass with live Chromium host pipe | 3/3 pass (`boot1Ms: 114.11`, `boot2Ms: 113.62`, `cabinetdRssMiB: 21.19`, `chromiumHelperCount: 8`, `codesign: strict-ok`) | pass | `npm run smoke:desktop-baseline -- --live-chromium` |
| `baseline-desktop-e2e` | `31d6b9d8` | 4/4 SPA flows pass | 4/4 pass (12.4s) | pass | `npm run test:e2e:desktop` |
| `candidate-smoke-live` | `7319f655` | 3/3 pass with candidate `cabinetd` | 3/3 pass (`boot1Ms: 628.1` cold post-resign, `boot2Ms: 112.25`, `cabinetdRssMiB: 21.31`, `chromiumHelperCount: 8`, `codesign: strict-ok`) | pass | `npm run smoke:desktop-baseline -- --live-chromium` |
| `candidate-desktop-e2e` | `7319f655` | 9/9 pass (`desktop-spa` + `startup-recovery`) | 9/9 pass (20.0s) | pass | `npm run test:e2e:desktop` |
| `ownership-regression-fail` | `b5384cc6` | Reproduce closing of human `/welcome` & `/thank-you` | Failed as expected: closed `human-welcome` & `human-thanks` | pass (repro) | `cargo test -p cabinet-core --offline --lib startup_sweep_preserves_user_welcome_and_thank_you_tabs` |
| `ownership-regression-fix` | `3a5eb766` | Close attributable extension tabs; preserve human/restored/shell/last page | 9/9 `extensions::tests` passed | pass | `cargo test -p cabinet-core --offline --lib extensions::tests` |
| `probe-detach-guarantee` | `5c3e0590` | Detach probe & reload CDP sessions even on eval error | Passed (`probe-sid-1`, `probe-sid-2` detached) | pass | `cargo test -p cabinet-core --offline --lib host_shell_probe_and_reload_always_detach_sessions_even_on_eval_error` |
| `deep-link-once-delivery` | `5c3e0590` | Queued `cabinet://` link runs once after browser confirm | Passed | pass | `cargo test -p cabinet-supervisor --offline --bin cabinet-supervisor deep_link_queued_during_startup_dispatches_exactly_once_after_confirm` |
| `startup-chunk-recovery` | `5c3e0590` | `404` `/assets/nonexistent.js`, `200` `/room/notes/data.csv`, slow/transient/permanent chunk handling | 5/5 passed (bounded 1-reload cap, actionable Recovery UI) | pass | `npx playwright test --config playwright.desktop.config.ts e2e-desktop/startup-recovery.spec.ts` |
| `workspace-rust-tests` | `7319f655` | All workspace unit & integration tests pass | 141/141 passed (`cabinet_analysis` 12, `cabinet_core` 96, `cabinet_supervisor` 11, `cabinetd` 22) | pass | `cargo test --workspace --offline` |
| `offline-ts-browser-tests` | `7319f655` | Extension MV3 fixture + automation defaults/SSRF/release | 3/3 passed | pass | `npx tsx --test test/rust-browser-extensions.test.ts test/rust-browser-automation.test.ts` |
| `typecheck-and-spa-build` | `7319f655` | Zero TS errors and clean Vite SPA bundle | Both exited 0 | pass | `npx tsc --noEmit && npm run spa:build` |
| `case-a-b-live-ownership-and-mv3-lifecycle` | `7319f655` | Live delayed onboarding, preserved human/restored tabs, popup/sidepanel/worker/commands, restart, unpacked safety | Passed (10.5s; runtime ID `liglgmoplelldkpekfjgjhkddnppkkip` persisted across restart) | pass | `npx tsx scripts/test-a03-live-browser-parity.ts` |
| `case-c-real-extensions-isolated-profile` | `7319f655` | Load 3 real extensions in isolated profile, persist across restart, preserve `/welcome` | Passed (9.6s; all 3 loaded & persisted) | pass | `npx tsx scripts/test-a03-live-browser-parity.ts` |
| `case-d-real-alohajet-mcp-isolation-and-revocation` | `7319f655` | Disabled default, real `alohajet 0.4.4` mutates visible page, cross-run & user-tab denial, cancel/disconnect/TTL/restart revocation, 0 orphans, no debug port/global MCP edits | Passed (23.3s) | pass | `npx tsx scripts/test-a03-live-browser-parity.ts` |
| `case-e-pdf-import-round-trip-and-safeguards` | `7319f655` | Public HTTPS PDF import (1 file, 1 history entry, refreshed tree, survives restart), SSRF `403`, revoked run blocked, read-only dir leaves 0 files | Passed (1.4s; `dummy.pdf`, 13,264 B, SHA-256 `3df79d34...`) | pass | `npx tsx scripts/test-a03-live-browser-parity.ts` |

## 5. Extension Compatibility Matrix (Isolated Profile, Read-Only Copies)

| Extension | Version | Loaded Runtime ID | Restart Runtime ID | Onboarding Behavior | Source Folder Safety |
|---|---|---|---|---|---|
| Cabinet Live MV3 Fixture | `1.0.0` → `1.1.0` | `liglgmoplelldkpekfjgjhkddnppkkip` | `liglgmoplelldkpekfjgjhkddnppkkip` | Delayed `chrome-extension://` tab closed; user `/welcome`, `/thank-you`, restored `/welcome` preserved | Unpacked folder intact after uninstall |
| Cabinet Web Clipper | `1.7.2` | `bbddlgefpahcbpcaikiacdpghikifabf` | `bbddlgefpahcbpcaikiacdpghikifabf` | Clean startup; user `/welcome` preserved | Read-only copy tested |
| SingleFile | `1.26.5` | `dnbjnlhelfapbafbhehgadgdlbakkhla` | `dnbjnlhelfapbafbhehgadgdlbakkhla` | Clean startup; user `/welcome` preserved | Read-only copy tested |
| Wikiwand - Wikipedia Modernized | `11.0.0` | `apkkmahbfmnglkgeaddgpbbhadfkgeip` | `apkkmahbfmnglkgeaddgpbbhadfkgeip` | Clean startup; user `/welcome` preserved | Read-only copy tested |

*(Note: Unkeyed unpacked extensions derive runtime IDs from path inside the disposable temp directory, so IDs are stable within a given isolated profile restart.)*

## 6. CRX Archive Safety vs Publisher Authenticity

In `crates/cabinet-core/src/extensions.rs`:

- **What IS verified today (Archive safety & ID validation):**
  - Chrome Web Store ID syntax (`is_valid_extension_id`: exactly 32 lowercase ASCII chars in `[a-p]`).
  - HTTPS download exclusively from `https://clients2.google.com/service/update2/crx` via `/usr/bin/curl` with redirect limit (`5`), timeout (`60s`), and download size cap (`MAX_CRX_DOWNLOAD_BYTES`).
  - Header magic check (`Cr24`) for CRX2/CRX3 framing (or raw ZIP payload).
  - Extraction bounds (`MAX_UNPACK_ENTRIES`, `MAX_UNPACK_BYTES`), staging inside a temporary directory with atomic rename, and **Zip-Slip rejection** via `entry.enclosed_name()`.
  - Traversal-guarded `_locales` and icon loading.
- **What is NOT yet cryptographically verified (Publisher authenticity):**
  - The CRX3 protobuf `signed_header_data` RSA/ECDSA publisher signature and proof of key ownership matching the requested 32-char extension ID are **not** independently verified after download today. Cabinet currently relies on HTTPS transport trust to `clients2.google.com` plus local archive safety checks. Full CRX3 signature verification should be tracked as a separate hardening task before trusting arbitrary external CRX sources.

## 7. Baseline vs Candidate Measurements

| Metric | Baseline (`31d6b9d8`) | Candidate (`7319f655`) | Delta / Notes |
|---|---|---|---|
| `boot1Ms` (cold `cabinetd`) | `114.11 ms` | `628.10 ms` | First-exec scan immediately after ad-hoc `codesign --force --sign -`; warm `boot2Ms` unaffected |
| `boot2Ms` (restart `cabinetd`) | `113.62 ms` | `112.25 ms` | `-1.37 ms` (noise / parity) |
| `cabinetdRssMiB` | `21.19 MiB` | `21.31 MiB` | `+0.12 MiB` (+0.57%) |
| `chromiumHelperCount` | `8` | `8` | Identical |
| `desktop-spa` E2E | 4/4 (12.4s) | 4/4 (5.4s) | Parity (9/9 incl. 5 new `startup-recovery` tests in 20.0s) |

## 8. Migration Milestone Checklist

| Milestone | Status | Notes |
|---|---|---|
| **P0** — Architecture audit & baseline (`f4870dca`) | merged | Historical baseline preserved |
| **P1** — Shared host contracts (`031c689e`) | merged | Typed tabs, `409` conflicts, 7 fixtures, Swift decoder |
| **A0.1** — Rust ExtensionManager (`3356882c`) | merged | Verified live in A0.3 |
| **A0.2** — Rust AlohaJet & private CDP bridge (`0278952b`) | merged | Hardened & verified live in A0.3 |
| **Startup fix** — Shell readiness & recovery (`31d6b9d8`) | merged | Ownership regression fixed in A0.3 |
| **A0.3** — Live browser parity (`test/live-browser-parity`) | verified | All live & offline checks passing; awaiting user merge approval |
| **PDF0–PDF4** — Darkline PDF evaluation & replacement | pending | Starts after A0.3 review alongside A2a |
| **A2a** — Harden room workspaces | pending | Starts after A0.3 review |
| **A2b** — Optional research session recovery | pending | Optional after A2a |
| **A1** — Agent visibility & user control | pending | Requires A0.3 live parity (now proven on branch) |
| **B0a** — Swift host contract spike | pending | Starts after A0.3 review alongside A2a |
| **B0b** — Swift Chromium host vertical slice | pending | After B0a design review |
| **E0** — Engine bridge spike (only if needed) | pending | Conditional on B0a |
| **A3** — Privacy experiments | pending | Optional after A0.3 |
| **B1** — Opt-in macOS native preview | pending | After B0b go/no-go |
| **B2** — Incremental surface migration | pending | One surface per branch after B1 |
| **R1 / R2** — Default switch & legacy cleanup | pending | Separate reviewed release decisions |
