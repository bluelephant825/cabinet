# Desktop SPA Regression Testing & Performance Baselines

Cabinet's packaged desktop application (`Cabinet.app`) runs the Node-free Vite SPA (`dist/spa`) served directly by the native Rust `cabinetd` daemon inside the managed Chromium host.

While `npm run test:e2e` continues to verify the Next.js + Node daemon development stack (`test/support/harness.ts`), the desktop harness (`test/support/desktop-spa-harness.ts`) boots `cabinetd` directly against an isolated temporary `CABINET_DATA_DIR` on an ephemeral port with deterministic fake provider CLIs and **never** exposes a Chromium debugging port (`CABINET_BROWSER_DEBUG_PORT` is explicitly stripped, per `docs/BROWSER.md`).

## Prerequisites

Build the production SPA and `cabinetd` binary:

```sh
npm run spa:build
cargo build --release -p cabinetd --offline
```

(If `target/release/cabinetd` is absent, the harness falls back to `target/debug/cabinetd`, or you can override with `CABINET_DESKTOP_DAEMON_BIN` and `CABINET_DESKTOP_SPA_DIR`.)

## Running Desktop SPA E2E Tests

```sh
npm run test:e2e:desktop
```

This runs `playwright.desktop.config.ts` against `e2e-desktop/` covering:
- Production SPA boot via `cabinetd` without Next.js or Node daemon
- Markdown edit, navigation flush, disk persistence, and reopen
- CSV edit, save acknowledgement, and reopen
- Room-scoped search on the 131-page fixture via sidebar keyboard navigation
- `KB_PASSWORD` authentication gate enforcement and login

## Recording Performance Baselines

```sh
# Quick verification baseline (~30s):
npm run bench:desktop -- --quick --out /tmp/cabinet-baseline.json

# Full baseline (5 cold runs, 30 warm samples, 10k pages, 256 MiB asset):
npm run bench:desktop -- --out /tmp/cabinet-baseline-full.json
```

Each JSON report records:
- Git commit, OS/architecture, CPU, RAM, Node version, fixture seed
- Cold launch boot time, time-to-editable, initial JS transfer bytes, and `cabinetd` RSS
- Markdown input-to-paint latency on 10 KB and 500 KB documents (p50/p95)
- Room-scoped search latency across a multi-thousand-page corpus
- CSV first-table paint, mounted row/cell counts, and cell input latency
- Large asset range first-byte latency, parallel download throughput, peak `cabinetd` RSS, and `/api/health` latency during parallel downloads

## Native macOS Shell Checks

For window bounds, focus handoff, overlay exclusions, and close-guard behavior in the real macOS host shell (`Cabinet.app`), launch the packaged bundle against an isolated `CABINET_DATA_DIR` (never against a live user cabinet) and follow `docs/BROWSER.md` / `docs/CHROMIUM_HOST.md`. Never pass `--remote-debugging-port` or expose a Chromium debug port.
