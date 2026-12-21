# Phase A2b — Optional Research Session Recovery Report

- **Date:** 2026-12-21
- **Plan Revision:** Cabinet Swift Migration Plan, Revision 6 (§3 & §4 A2b)
- **Branch:** `feat/research-session-restore` (isolated worktree `../cabinet-a2b`)
- **Base SHA (`origin/main`):** `8525cb94` (includes squash-merged A2a)
- **Sibling Engine (`cabinet-chromium`):** `e5de198` (`Chromium 160.0.8195.35`, 20 patches `0001`–`0020`)
- **Candidate `cabinetd` SHA-256 (worktree only):** `4aa77d78e8dd139cc9a5dda485e7deb24d2def7e87f396f41a1422dfc878fde8`
- **Production `/Applications/Cabinet.app`:** Untouched on A2a `main` `8525cb94` (`d67116fe08c827ce44b90c5e2a19abca951a286f140a3288e706fba6f769477f`)

## 1. Architecture & Privacy Guarantees

Explicit **Save and Restore** for named per-room tab snapshots, reusing Cabinet's existing per-room `.agents/.config/` directory (`browser-sessions.json` and global `browser-sessions-settings.json`) with **zero new Cargo or npm dependencies**:

1. **Disabled by default:**
   - `enabled: false`, `autoSnapshotsEnabled: false`, `graphIngestionEnabled: false`, `maxSnapshotsPerRoom: 20` (clamped `1..=100`), `retentionDays: 30` (clamped `1..=365`).
   - While `enabled == false`, `POST /api/browser/sessions` returns HTTP `403` (`code: "session_snapshots_disabled"`) and writes nothing to disk.
   - `GET /api/browser/sessions`, `DELETE /api/browser/sessions/{id}`, and `DELETE /api/browser/sessions?room=...&all=1` remain available when capture is disabled so users can inspect and delete saved snapshots.
   - The sidebar **Sessions** trigger button is hidden when capture is disabled and no snapshots or corrupted store exist for the room.
2. **Strict Metadata & URL Sanitization (Rust + TypeScript parity):**
   - Persisted items allowlist only `id`, `url`, `title`, `order`, and optional `group` — never `tabId`, `targetId`, cookies, credentials, page bodies, HTML/text, or agent grants (`runId`, `capabilityId`).
   - Rejects non-`http(s)` schemes (`javascript:`, `file:`, `data:`, `chrome:`, `chrome-extension:`, `about:`), ASCII control chars, empty hosts, and embedded credentials (`@` in authority).
   - Always strips `#fragment` and sensitive query keys/values (OAuth/API/session/auth/CSRF/signing params, `_token`/`_key`/`_secret`/`_sig`/`_signature`/`_auth` suffixes, JWTs, `sk-`/`ghp_`/`gho_`/`github_pat_`/`AIza`/`AKIA`/`Bearer ` values).
   - Refuses `privateSession: true` / `incognito: true` snapshots (`400 private_session_excluded`), filters out individual `private`, `incognito`, and `agentOwned` candidate items, and refuses empty post-sanitization results.
3. **Preview Before Reopening & No Agent Reactivation:**
   - `GET`/`POST /api/browser/sessions/{id}/preview` re-validates every URL, reports `skippedUnsafeCount`, flags `alreadyOpen`, `duplicateInSnapshot`, and `isActive`, and always sets `reactivatesAgents: false`.
   - Restore opens only explicitly approved sanitized `http(s)` URLs in order, optionally skipping already-open tabs (`skipAlreadyOpen`), preserves legitimate duplicate URLs with distinct IDs when `skipAlreadyOpen: false`, restores the active tab if reopened, and never enables or resumes browser automation / `AutomationRunRegistry`.
4. **Durability, Retention & Corruption Safety:**
   - Atomic temp-file writes (`json.tmp-<pid>-<nanos>-<seq>`) with `2 MiB` cap, `sync_all()` (Rust), `rename()`, and temp cleanup on write errors so last-good files survive disk-full/permission failures.
   - Malformed JSON returns `corrupted: true` / `recoveryAvailable: true` on `GET` without touching disk and refuses `POST` with `409 corrupted_sessions` until explicit `?recover=1`, which backs up raw bytes to `browser-sessions.json.corrupt-<unix_ms>`.
   - Expired snapshots (`expiresAt <= now`) are excluded from listings and return `404` on preview; `maxSnapshotsPerRoom` prunes oldest snapshots.

## 2. Files Added / Modified

- **Rust core & daemon:** `crates/cabinet-core/src/sessions.rs` (new), `crates/cabinet-core/src/lib.rs`, `crates/cabinetd/src/{lib,main,spa_compat}.rs`.
- **TypeScript helper & Next.js routes:** `src/lib/browser/session-snapshots.ts` (new), `src/lib/browser/room-storage.ts`, `src/app/api/browser/sessions/{route,settings/route,[id]/route,[id]/preview/route}.ts` (new).
- **Client, store & opt-in UI:** `src/lib/browser/sidecar-client.ts`, `src/stores/browser-store.ts`, `src/components/settings/extensions-section.tsx`, `src/components/sidebar/session-snapshots-dialog.tsx` (new), `src/components/sidebar/browser-tabs-drawer.tsx`.
- **Tests & docs:** `test/research-session-restore.test.ts` (new), `docs/native-migration/research-session-restore.md` (new), `PROGRESS.md`.

## 3. Verification Results

| Check | Result |
|---|---|
| `cargo test --workspace --offline` | **147/147 PASS** (`cabinet_analysis` 12, `cabinet_core` 100, `cabinet_supervisor` 11, `cabinetd` 24 incl. `research_sessions_routes_enforce_default_off_privacy_corruption_and_retention`) |
| `npx tsx --test test/research-session-restore.test.ts test/room-workspace-restore.test.ts test/host-contracts-parity.test.ts test/browser-sidebar-history.test.ts test/ui-browser-bugfixes.test.ts` | **23/23 PASS** (`3.50s`) |
| `npx eslint` (12 touched/created TS/TSX files) | **0 errors, 0 warnings** |
| `npx tsc --noEmit` | **0 errors** |
| `npm run spa:build` | **PASS** (`9,867` modules, `24.48s`) |
| `npm run test:e2e:desktop` | **9/9 PASS** (`35.1s`) |
| `codesign --verify --deep --strict dist/Cabinet.app` | **PASS** (`strict-ok`) |
| `npm run smoke:desktop-baseline -- --live-chromium` | **3/3 PASS** (`boot1Ms: 114.27`, `boot2Ms: 111.93`, `cabinetdRssMiB: 21.05`, `chromiumHelperCount: 8`, `automationDefaultEnabled: false`) |

## 4. Baseline vs Candidate Metrics (A2a `main` vs A2b Candidate)

| Metric | A2a `main` (`8525cb94`) | A2b Candidate (`feat/research-session-restore`) | Delta |
|---|---|---|---|
| `cabinetd` cold boot 1 | `109.75 ms` | `114.27 ms` | `+4.52 ms` (single run noise) |
| `cabinetd` cold boot 2 | `112.23 ms` | `111.93 ms` | `-0.30 ms` |
| `cabinetd` RSS | `21.33 MiB` | `21.05 MiB` | `-0.28 MiB` |
| Chromium helpers | `8` | `8` | `0` |
| Default automation enabled | `false` | `false` | unchanged |

## 5. Enable, Disable & Rollback

- **Enable:** Open **Settings → Extensions → Cabinet Browser → Research session snapshots** and toggle ON (optional `Max snapshots per room` and `Retention (days)`).
- **Disable:** Toggle OFF in the same panel. New saves are blocked with HTTP `403`, while viewing and deleting existing snapshots remain available.
- **Rollback:** Revert the A2b merge/branch. Existing `browser-workspace.json`, notes, browser profile, and `/Applications/Cabinet.app` are untouched. Prior A0.3 backup remains at `/Users/odebroqueville/Developer/cabinet-backups/Cabinet-2d058803.app`.

## 6. Migration Milestone Checklist

| Milestone | Status | Notes |
|---|---|---|
| **P0** — Architecture audit & baseline (`f4870dca`) | merged | Historical baseline preserved |
| **P1** — Shared host contracts (`031c689e`) | merged | 7 fixtures, typed tabs, `409` save conflict |
| **A0.1** — Rust ExtensionManager (`3356882c`) | merged | Live verified |
| **A0.2** — Rust AlohaJet & private CDP bridge (`0278952b`) | merged | Live verified & hardened |
| **Startup fix** — Shell readiness & recovery (`31d6b9d8`) | merged | Ownership regression fixed in A0.3 |
| **A0.3** — Live browser parity (`2d058803`) | merged | Backup saved at `Cabinet-2d058803.app` |
| **A2a** — Harden room workspaces (`8525cb94`) | merged | Pushed to `origin/main` & installed to `/Applications/Cabinet.app` |
| **A2b** — Optional research session recovery (`feat/research-session-restore`) | verified | Disabled by default; awaiting user merge approval |
| **PDF0–PDF4** — Darkline PDF evaluation & replacement | pending | Ready to start independently |
| **A1** — Agent visibility & user control | pending | Live AlohaJet parity satisfied |
| **B0a** — Swift host contract spike | pending | Ready to start independently |
| **B0b / E0 / A3 / B1 / B2 / R1 / R2** | pending | Deferred until prerequisites pass |
