import { expect, test } from "@playwright/test";
import { bootDesktopSpa, type DesktopSpaInstance } from "../test/support/desktop-spa-harness";
import { writeRoomManifest } from "../test/support/perf-fixtures";

test.describe.configure({ mode: "serial" });

test.describe("SPA startup readiness, chunk recovery, and static fallback", () => {
  let instance: DesktopSpaInstance;

  test.beforeAll(async () => {
    instance = await bootDesktopSpa({
      prepareDataDir: async (dataDir) => {
        await writeRoomManifest(dataDir, "notes", "Notes");
      },
      files: {
        "notes/ready.md": "---\ntitle: Ready\n---\n\nStartup readiness body.\n",
        "notes/data.csv": "colA,colB\n1,2\n",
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

  test("returns 404 for missing static assets and 200 SPA HTML for dotted room routes", async ({
    request,
  }) => {
    const missing = await request.get(`${instance.appUrl}/assets/nonexistent.js`);
    expect(missing.status()).toBe(404);

    const csvRoute = await request.get(`${instance.appUrl}/room/notes/data.csv`);
    expect(csvRoute.status()).toBe(200);
    const contentType = csvRoute.headers()["content-type"] ?? "";
    expect(contentType).toContain("text/html");
    const html = await csvRoute.text();
    expect(html).toContain('id="root"');
  });

  test("clean and warm boot reach usable editor input", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    // Clean boot
    await page.goto(`${instance.appUrl}/room/notes/ready`, { waitUntil: "domcontentloaded" });
    const editor = page.locator(".ProseMirror").first();
    await expect(editor).toBeVisible({ timeout: 15_000 });
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Clean.");

    // Warm boot (same browser context/cache)
    await page.reload({ waitUntil: "domcontentloaded" });
    const warmEditor = page.locator(".ProseMirror").first();
    await expect(warmEditor).toBeVisible({ timeout: 15_000 });
    await expect(warmEditor).toContainText("Startup readiness body.");
    await warmEditor.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Warm.");
    await expect(warmEditor).toContainText("Warm.");
    expect(errors).toEqual([]);
  });

  test("deliberately slow chunk resolves cleanly without reload loop", async ({ page }) => {
    let delayedHits = 0;
    let mainNavigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) mainNavigations += 1;
    });

    await page.route("**/assets/*.js", async (route) => {
      if (delayedHits === 0 && route.request().url().includes("app-shell")) {
        delayedHits += 1;
        await new Promise((r) => setTimeout(r, 1200));
      }
      await route.continue();
    });

    await page.goto(`${instance.appUrl}/room/notes/ready`, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".ProseMirror").first()).toBeVisible({ timeout: 15_000 });
    expect(mainNavigations).toBe(1);
  });

  test("transient missing chunk triggers one-shot reload and recovers automatically", async ({
    page,
  }) => {
    let failedOnce = false;
    let mainNavigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) mainNavigations += 1;
    });

    await page.route("**/assets/*.js", async (route) => {
      if (!failedOnce && route.request().url().includes("app-shell")) {
        failedOnce = true;
        await route.fulfill({ status: 404, contentType: "text/plain", body: "Not Found" });
        return;
      }
      await route.continue();
    });

    await page.goto(`${instance.appUrl}/room/notes/ready`, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".ProseMirror").first()).toBeVisible({ timeout: 15_000 });
    expect(failedOnce).toBe(true);
    expect(mainNavigations).toBe(2);
  });

  test("permanent missing chunk stops after one reload and shows actionable recovery UI", async ({
    page,
  }) => {
    let mainNavigations = 0;
    let blockedHits = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) mainNavigations += 1;
    });

    await page.route("**/assets/*.js", async (route) => {
      if (route.request().url().includes("app-shell")) {
        blockedHits += 1;
        await route.fulfill({ status: 404, contentType: "text/plain", body: "Not Found" });
        return;
      }
      await route.continue();
    });

    await page.goto(`${instance.appUrl}/room/notes/ready`, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Cabinet ran into a startup error")).toBeVisible({
      timeout: 15_000,
    });
    const reloadBtn = page.getByRole("button", { name: "Reload Cabinet" });
    await expect(reloadBtn).toBeVisible();
    await expect(reloadBtn).toBeEnabled();

    // Wait briefly to ensure there is no infinite reload loop
    await page.waitForTimeout(1500);
    expect(blockedHits).toBeGreaterThanOrEqual(1);
    expect(mainNavigations).toBeLessThanOrEqual(2);
  });
});
