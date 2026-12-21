import { expect, test } from "@playwright/test";
import { bootDesktopSpa, type DesktopSpaInstance } from "../test/support/desktop-spa-harness";
import { writeRoomManifest } from "../test/support/perf-fixtures";

test.describe.configure({ mode: "serial" });

test.describe("Browser tabs drawer, sessions dialog, and startup fetch retry", () => {
  let instance: DesktopSpaInstance;

  test.beforeAll(async () => {
    instance = await bootDesktopSpa({
      prepareDataDir: async (dataDir) => {
        await writeRoomManifest(dataDir, "notes", "Notes");
      },
      files: {
        "notes/ready.md": "---\ntitle: Ready\n---\n\nRegression test body.\n",
      },
    });
  });

  test.afterAll(async () => {
    await instance?.close();
  });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("cabinet.dataDirConfirmed", "1");
      window.localStorage.setItem("cabinet.tour-done", "1");
    });
  });

  test("retries transient startup /api/cabinets/overview network failure without error banner", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    let abortedOnce = false;
    await page.route("**/api/cabinets/overview*", async (route) => {
      if (!abortedOnce) {
        abortedOnce = true;
        await route.abort("failed");
        return;
      }
      await route.continue();
    });

    await page.goto(`${instance.appUrl}/`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("tab", { name: "Tabs" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Good (morning|afternoon|evening)/i)).toBeVisible({
      timeout: 15_000,
    });
    // Allow retry to settle
    await page.waitForTimeout(1000);
    expect(abortedOnce).toBe(true);
    await expect(page.getByText("Failed to fetch")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("Tabs drawer renders without React #185 and respects default-off vs enabled Sessions dialog", async ({
    page,
    request,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // Default-off check
    await page.goto(`${instance.appUrl}/`, { waitUntil: "domcontentloaded" });
    const tabsTab = page.getByRole("tab", { name: "Tabs" });
    await expect(tabsTab).toBeVisible({ timeout: 15_000 });
    await tabsTab.click();

    await expect(page.getByRole("button", { name: "New tab folder", exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText("No open tabs in this room yet.")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("button", { name: "Research session snapshots" })).toHaveCount(0);
    expect(pageErrors).toEqual([]);

    // Enable snapshots and verify Sessions button + dialog open with zero pageerrors
    const enableRes = await request.post(`${instance.appUrl}/api/browser/sessions/settings`, {
      data: { enabled: true },
    });
    expect(enableRes.ok()).toBe(true);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("tab", { name: "Tabs" })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("tab", { name: "Tabs" }).click();

    const sessionsBtn = page.getByRole("button", { name: "Research session snapshots" });
    await expect(sessionsBtn).toBeVisible({ timeout: 10_000 });
    await sessionsBtn.click();

    await expect(
      page.getByRole("heading", { name: "Research Session Snapshots" }),
    ).toBeVisible({ timeout: 10_000 });
    expect(pageErrors).toEqual([]);
  });

  test("toggling Research session snapshots ON in Settings shows Sessions button without reload", async ({
    page,
    request,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // Start explicitly disabled
    const disableRes = await request.post(`${instance.appUrl}/api/browser/sessions/settings`, {
      data: { enabled: false },
    });
    expect(disableRes.ok()).toBe(true);

    // 1. Open Tabs first so BrowserTabsDrawer caches { enabled: false }
    await page.goto(`${instance.appUrl}/`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("tab", { name: "Tabs" })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("tab", { name: "Tabs" }).click();
    await expect(page.getByRole("button", { name: "New tab folder", exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole("button", { name: "Research session snapshots" })).toHaveCount(0);

    // 2. Open Settings -> Extensions and toggle ON without reloading
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("link", { name: "Extensions", exact: true }).click();
    const toggle = page.getByRole("switch", { name: "Enable research session snapshots" });
    await expect(toggle).toBeVisible({ timeout: 10_000 });
    await toggle.click();

    // 3. Sessions button appears immediately in the sidebar Tabs drawer (no reload)
    const sessionsBtn = page.getByRole("button", { name: "Research session snapshots" });
    await expect(sessionsBtn).toBeVisible({ timeout: 10_000 });
    await sessionsBtn.click();
    await expect(
      page.getByRole("heading", { name: "Research Session Snapshots" }),
    ).toBeVisible({ timeout: 10_000 });
    expect(pageErrors).toEqual([]);
  });
});
