import { expect, test } from "@playwright/test";
import { bootDesktopSpa, type DesktopSpaInstance } from "../test/support/desktop-spa-harness";
import { writeRoomManifest } from "../test/support/perf-fixtures";

test.describe.configure({ mode: "serial" });

test.describe("A1 agent browser control bar and user controls", () => {
  let instance: DesktopSpaInstance;

  test.beforeAll(async () => {
    instance = await bootDesktopSpa({
      prepareDataDir: async (dataDir) => {
        await writeRoomManifest(dataDir, "notes", "Notes");
      },
      files: {
        "notes/ready.md": "---\ntitle: Ready\n---\n\nA1 control bar test body.\n",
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

  test("renders zero agent control chrome during normal browsing when automation is disabled", async ({
    page,
    request,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const statusRes = await request.get(`${instance.appUrl}/api/browser/automation/status`);
    expect(statusRes.ok()).toBe(true);
    const status = (await statusRes.json()) as { enabled: boolean };
    expect(status.enabled).toBe(false);

    await page.goto(`${instance.appUrl}/`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Browse mode" })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "Browse mode" }).click();

    await expect(page.getByPlaceholder(/No URL|Enter URL|about:blank/i).or(page.locator("input[type='text']").first())).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole("region", { name: "Agent browser control" })).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("shows active run, sanitized approval card, Take Control takeover, and Control+Shift+Escape Stop", async ({
    page,
    request,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const enableRes = await request.post(`${instance.appUrl}/api/browser/automation/settings`, {
      data: { enabled: true },
    });
    expect(enableRes.ok()).toBe(true);

    const runId = "e2e-a1-run-1";
    const ctxRes = await request.post(`${instance.appUrl}/api/browser/automation/context`, {
      data: {
        runId,
        agentSlug: "research-agent",
        cabinetPath: "notes",
        allowedOrigins: ["https://example.com"],
      },
    });
    expect(ctxRes.ok()).toBe(true);

    const approvalRes = await request.post(`${instance.appUrl}/api/browser/automation/approvals`, {
      data: {
        runId,
        action: "browser_navigate",
        url: "https://example.com/form?token=topsecret",
      },
    });
    expect(approvalRes.ok()).toBe(true);

    await page.goto(`${instance.appUrl}/`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Browse mode" })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "Browse mode" }).click();

    const bar = page.getByRole("region", { name: "Agent browser control" });
    await expect(bar).toBeVisible({ timeout: 10_000 });
    await expect(bar.getByText("research-agent").first()).toBeVisible();
    await expect(bar.getByText("Active", { exact: true })).toBeVisible();
    await expect(bar.getByText("Scope: https://example.com")).toBeVisible();
    await expect(bar.getByRole("button", { name: "Take Control" })).toBeVisible();
    await expect(bar.getByRole("button", { name: "Stop" })).toBeVisible();

    // Pending approval card is visible and strips secrets from URL
    await expect(bar.getByText("browser_navigate", { exact: true })).toBeVisible();
    await expect(bar.getByRole("button", { name: "Approve" })).toBeVisible();
    await expect(bar.getByRole("button", { name: "Deny" })).toBeVisible();
    await expect(bar).not.toContainText("topsecret");

    // Deny approval and confirm card disappears
    await bar.getByRole("button", { name: "Deny" }).click();
    await expect(bar.getByText("browser_navigate", { exact: true })).toHaveCount(0);

    // Take Control pauses immediately and shows Resume button
    await bar.getByRole("button", { name: "Take Control" }).click();
    await expect(bar.getByText("Paused — You have control")).toBeVisible({ timeout: 10_000 });
    await expect(bar.getByRole("button", { name: "Resume" })).toBeVisible();

    // Global keyboard Stop shortcut revokes permanently
    await page.keyboard.press("Control+Shift+Escape");
    await expect
      .poll(
        async () => {
          const runsRes = await request.get(`${instance.appUrl}/api/browser/automation/runs`);
          const body = (await runsRes.json()) as {
            runs: Array<{ runId: string; state: string }>;
          };
          return body.runs.find((r) => r.runId === runId)?.state ?? null;
        },
        { timeout: 10_000 },
      )
      .toBe("revoked");

    await expect(bar.getByText(/Stopped and revoked research-agent/i).first()).toBeVisible({
      timeout: 10_000,
    });
    expect(pageErrors).toEqual([]);
  });
});
