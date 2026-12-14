import { expect, test } from "@playwright/test";
import { bootDesktopSpa, type DesktopSpaInstance } from "../test/support/desktop-spa-harness";
import {
  generateCsvContent,
  populateSearch131Fixture,
  writeRoomManifest,
} from "../test/support/perf-fixtures";

test.describe.configure({ mode: "serial" });

test.describe("Production SPA served by cabinetd", () => {
  let instance: DesktopSpaInstance;

  test.beforeAll(async () => {
    instance = await bootDesktopSpa({
      prepareDataDir: async (dataDir) => {
        await populateSearch131Fixture(dataDir);
        await writeRoomManifest(dataDir, "notes", "Notes");
      },
      files: {
        "notes/alpha.md": "---\ntitle: Alpha\n---\n\nInitial alpha body.\n",
        "notes/beta.md": "---\ntitle: Beta\n---\n\nInitial beta body.\n",
        "notes/data.csv": generateCsvContent(40, 6, 7),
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

  test("boots SPA, edits Markdown, switches pages, and persists edits to disk", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(`${instance.appUrl}/room/notes/alpha`, { waitUntil: "domcontentloaded" });
    const editor = page.locator(".ProseMirror").first();
    await expect(editor).toBeVisible();
    await expect(editor).toContainText("Initial alpha body.");

    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Persisted from desktop SPA.");

    // Switch quickly to beta to ensure navigation flushes alpha's pending draft.
    await page.goto(`${instance.appUrl}/room/notes/beta`, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".ProseMirror").first()).toContainText("Initial beta body.");

    await expect
      .poll(async () => instance.read("notes/alpha.md"), { timeout: 10_000 })
      .toContain("Persisted from desktop SPA.");

    // Reopen alpha and confirm the persisted edit renders.
    await page.goto(`${instance.appUrl}/room/notes/alpha`, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".ProseMirror").first()).toContainText(
      "Persisted from desktop SPA."
    );
    expect(errors).toEqual([]);
  });

  test("edits CSV cell in production SPA and persists changes on reopen", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(`${instance.appUrl}/room/notes/data.csv`, { waitUntil: "domcontentloaded" });
    const firstCell = page.locator("tbody tr").first().locator("td").nth(1);
    await expect(firstCell).toBeVisible();
    await expect(firstCell).toContainText("row_1");

    await firstCell.locator("span").dblclick();
    const input = page.locator("tbody input").first();
    await expect(input).toBeVisible();
    await input.fill("row_1_edited");
    await input.press("Enter");

    const saveBtn = page.getByRole("button", { name: /^save$/i });
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();

    await expect
      .poll(async () => instance.read("notes/data.csv"), { timeout: 10_000 })
      .toContain("row_1_edited");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("tbody tr").first().locator("td").nth(1)).toContainText(
      "row_1_edited"
    );
    expect(errors).toEqual([]);
  });

  test("131-page room search returns local work/local hit via keyboard navigation", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(`${instance.appUrl}/room/work`, { waitUntil: "domcontentloaded" });
    const searchInput = page.locator('input[role="combobox"]').first();
    await expect(searchInput).toBeVisible();

    await searchInput.click();
    await searchInput.fill("needle");

    const listbox = page.locator('[role="listbox"]').first();
    await expect(listbox.locator('[role="option"]')).toHaveCount(1);
    await expect(listbox).toContainText("Local note");

    await searchInput.press("Enter");
    await expect(page.locator(".ProseMirror").first()).toContainText(
      "This body contains the scoped needle 100%."
    );
    expect(errors).toEqual([]);
  });
});

test.describe("Production SPA KB_PASSWORD auth gate", () => {
  let authed: DesktopSpaInstance;

  test.beforeAll(async () => {
    authed = await bootDesktopSpa({
      kbPassword: "desktop-test-secret",
      files: {
        "secure/index.md": "---\ntitle: Secret\n---\n\nProtected content.\n",
        "secure/.cabinet": "name: Secure\n",
      },
    });
  });

  test.afterAll(async () => {
    await authed?.close();
  });

  test("enforces KB_PASSWORD on API routes and allows login", async ({ request }) => {
    const unauth = await request.get(`${authed.appUrl}/api/tree`);
    expect(unauth.status()).toBe(401);

    const login = await request.post(`${authed.appUrl}/api/auth/login`, {
      data: { password: "desktop-test-secret" },
    });
    expect(login.ok()).toBeTruthy();

    const authedTree = await request.get(`${authed.appUrl}/api/tree`);
    expect(authedTree.ok()).toBeTruthy();
  });
});
