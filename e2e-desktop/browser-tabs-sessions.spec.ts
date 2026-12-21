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
      if (window.self !== window.top) return;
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

  test("lists saved workspace tabs when no live Chromium tabs are open, saves, previews, and deletes snapshot", async ({
    page,
    request,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // Seed saved workspace tabs in the active "notes" room (favorites + folder + openTabs, one with token/fragment)
    const longTitle =
      "is there a Jupyter or marimo like notebook built in Rust and that users can interact with via an AI assistant inside the browser";
    const longUrl =
      "https://www.google.com/search?q=is+there+a+Jupyter+or+marimo+like+notebook+built+in+Rust+and+that+users+can+interact+with+via+an+AI+assistant+inside+a+desktop+workspace";
    const wsRes = await request.put(`${instance.appUrl}/api/browser/workspace?room=notes`, {
      data: {
        version: 1,
        favorites: [{ id: "fav-yt", url: "https://youtube.com", title: "YouTube" }],
        folders: [
          {
            id: "fld-1",
            name: "Reading",
            collapsed: false,
            items: [{ id: "fi-1", url: "https://arxiv.org/abs/2501.00001", title: "ArXiv Paper" }],
          },
        ],
        openTabs: [
          {
            id: "tab-news",
            url: "https://www.letemps.ch/suisse?access_token=secret#top",
            title: "Le Temps",
          },
          {
            id: "tab-long",
            url: longUrl,
            title: longTitle,
          },
        ],
        lastActiveUrl: "https://www.letemps.ch/suisse",
      },
    });
    expect(wsRes.ok()).toBe(true);

    const enableRes = await request.post(`${instance.appUrl}/api/browser/sessions/settings`, {
      data: { enabled: true },
    });
    expect(enableRes.ok()).toBe(true);

    await page.goto(`${instance.appUrl}/`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("tab", { name: "Tabs" })).toBeVisible({ timeout: 15_000 });
    await page.getByRole("tab", { name: "Tabs" }).click();
    await page.getByRole("button", { name: "Research session snapshots" }).click();

    // All 4 saved tabs appear inside the dialog and Save is enabled without horizontal overflow
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("4 eligible tabs will be sanitized and saved.")).toBeVisible({
      timeout: 10_000,
    });
    await expect(dialog.getByText("YouTube", { exact: true })).toBeVisible();
    await expect(dialog.getByText("ArXiv Paper", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Le Temps", { exact: true })).toBeVisible();
    await expect(dialog.getByText(longTitle, { exact: true })).toBeVisible();
    await expect(dialog.getByText(longUrl, { exact: true })).toBeVisible();

    const saveBtn = dialog.getByRole("button", { name: "Save", exact: true });
    await expect(saveBtn).toBeEnabled();

    const layoutCheck = await dialog.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(layoutCheck.scrollWidth).toBeLessThanOrEqual(layoutCheck.clientWidth);

    const dialogBox = await dialog.boundingBox();
    const saveBox = await saveBtn.boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(saveBox).not.toBeNull();
    expect(saveBox!.x + saveBox!.width).toBeLessThanOrEqual(dialogBox!.x + dialogBox!.width + 1);

    const titleWhiteSpace = await dialog
      .getByText(longTitle, { exact: true })
      .evaluate((el) => getComputedStyle(el).whiteSpace);
    const urlWhiteSpace = await dialog
      .getByText(longUrl, { exact: true })
      .evaluate((el) => getComputedStyle(el).whiteSpace);
    expect(titleWhiteSpace).not.toBe("nowrap");
    expect(urlWhiteSpace).not.toBe("nowrap");

    await dialog.getByPlaceholder(/Snapshot name/).fill("Test");
    await saveBtn.click();

    await expect(dialog.getByText("4 tabs · Saved")).toBeVisible({ timeout: 10_000 });

    // Preview confirms sensitive token & fragment were stripped
    await dialog.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(dialog.getByText("https://www.letemps.ch/suisse", { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await expect(dialog.getByText("access_token")).toHaveCount(0);
    await expect(dialog.getByText("#top")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Back", exact: true }).click();

    // Delete cleanly
    await dialog.getByRole("button", { name: "Delete snapshot Test" }).click();
    await expect(dialog.getByText("No saved snapshots for this room.")).toBeVisible({
      timeout: 10_000,
    });
    expect(pageErrors).toEqual([]);
  });
});
