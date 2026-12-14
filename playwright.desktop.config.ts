import { defineConfig } from "@playwright/test";

/**
 * Production desktop SPA Playwright config.
 *
 * Boots the native Rust `cabinetd` binary serving `dist/spa` against an
 * isolated temporary CABINET_DATA_DIR per spec, without Next.js or the Node
 * daemon. Run via `npm run test:e2e:desktop`.
 */
export default defineConfig({
  testDir: "./e2e-desktop",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["html", { outputFolder: "playwright-report-desktop" }], ["list"]] : [["list"]],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
