import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, STORAGE_STATE_USER, test } from "./fixtures";

test.describe("Navigation", () => {
  test.use({ storageState: STORAGE_STATE_USER });

  test("should navigate to dashboard", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL("/");
    await expect(page).not.toHaveURL(/login/);
  });

  test("should navigate to stacks page", async ({ page }) => {
    await page.goto("/stacks");
    await expect(page).toHaveURL("/stacks");
  });

  test("should navigate to core page", async ({ page }) => {
    await page.goto("/core");
    await expect(page).toHaveURL("/core");
  });

  test("should navigate to settings page", async ({ page }) => {
    await page.goto("/settings/repository");
    await expect(page).toHaveURL("/settings/repository");
  });

  test("moves from the list through a stack's changes and back", async ({
    page,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "laber-e2e-nav-"));
    const name = `nav-e2e-${Date.now().toString(36)}`;
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.email=test@example.com",
          "-c",
          "user.name=Test",
          ...args,
        ],
        { cwd: dir }
      );
    try {
      mkdirSync(join(dir, "stacks", name), { recursive: true });
      writeFileSync(
        join(dir, "stacks", name, "docker-compose.yaml"),
        "services:\n  web:\n    image: nginx:new\n"
      );
      git("init", "-b", "main");
      git("add", "-A");
      git("commit", "-m", "add stack");
      const added = await page.request.post("/api/repositories", {
        data: {
          name,
          url: `file://${dir}`,
          branch: "main",
          stacksPath: "stacks",
        },
      });
      expect(added.status()).toBe(201);

      // A deployed state needs Docker, which e2e does not require.
      await page.route(`**/api/stacks/${name}`, async (route) => {
        const response = await route.fetch();
        const detail = await response.json();
        detail.stack.status = "error";
        Object.assign(detail.stack.state, {
          deployedCommit: "3f2a1c4".padEnd(40, "0"),
          deployedShortSha: "3f2a1c4",
          deployedAt: new Date().toISOString(),
          composeChanged: true,
          envChanged: ["A_RATHER_LONG_VARIABLE_NAME_THAT_HAS_TO_WRAP"],
        });
        await route.fulfill({
          response,
          json: {
            ...detail,
            composeDiff:
              "@@ -1,3 +1,3 @@\n services:\n   web:\n-    image: nginx:old\n+    image: nginx:new\n",
            logs: [
              {
                id: "1",
                action: "redeploy",
                status: "error",
                createdAt: new Date().toISOString(),
                output: "Error: no such image",
              },
            ],
          },
        });
      });

      // Activity started by parallel specs opens a panel over this page.
      await page.route("**/api/activity/stream", (route) => route.abort());
      await page.goto("/stacks");
      await page.getByRole("link", { name }).click();
      await expect(page).toHaveURL(`/stacks/${name}`);
      const board = page.getByRole("region", { name: "Stack state" });
      await expect(board).toContainText("Deploy failed");
      await expect(board).toContainText("Error: no such image");

      for (const width of [360, 390, 768, 1024, 1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        const overflow = await page.evaluate(() => {
          const main = document.querySelector("main")!;
          return main.scrollWidth > main.clientWidth;
        });
        expect(overflow, `overflow at ${width}px`).toBe(false);
      }

      await board.getByRole("button", { name: "View diff" }).click();
      await expect(page).toHaveURL(`/stacks/${name}?tab=compose`);
      await expect(page.getByText("- image: nginx:old")).toBeVisible();
      await page.getByRole("button", { name: "Full file" }).click();
      await expect(page.getByText("- image: nginx:old")).toHaveCount(0);
      await page.getByRole("button", { name: "Changes" }).click();
      await expect(page.getByText("+ image: nginx:new")).toBeVisible();

      await page
        .getByRole("main")
        .getByRole("link", { name: "Stacks" })
        .click();
      await expect(page).toHaveURL("/stacks");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
