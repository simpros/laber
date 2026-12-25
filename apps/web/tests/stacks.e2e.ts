import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, STORAGE_STATE_USER, test } from "./fixtures";

type Stack = Record<string, unknown> & {
  name: string;
  status: string;
  state: Record<string, unknown>;
};

const WIDTHS = [360, 390, 768, 1024, 1280, 1440];

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    { cwd: dir, encoding: "utf-8" }
  ).trim();
}

function commitStacks(dir: string, names: string[], image: string) {
  for (const name of names) {
    const stackDir = join(dir, "stacks", name);
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "docker-compose.yaml"),
      `services:\n  web:\n    image: ${image}\n`
    );
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-m", `use ${image}`);
}

// Deployed states need Docker, which e2e does not require, so they are laid
// over the real list; lifecycle calls never reach the server.
async function stubLifecycle(
  page: Page,
  names: Record<"pending" | "running" | "fresh", string>
) {
  const calls: string[] = [];
  const overrides = new Map<
    string,
    { status: string; state: Record<string, unknown> }
  >();
  await page.route("**/api/stacks", async (route) => {
    const response = await route.fetch();
    const stacks = (await response.json()) as Stack[];
    await route.fulfill({
      response,
      json: stacks.map((stack) => {
        const { targetCommit, targetShortSha } = stack.state;
        const current = {
          deployedCommit: targetCommit,
          deployedShortSha: targetShortSha,
          deployedAt: new Date().toISOString(),
        };
        if (!overrides.has(names.pending)) {
          overrides.set(names.pending, {
            status: "deployed",
            state: { envChanged: ["TZ"] },
          });
          overrides.set(names.running, { status: "deployed", state: {} });
        }
        const override = overrides.get(stack.name);
        if (!override) return stack;
        return {
          ...stack,
          status: override.status,
          state: { ...stack.state, ...current, ...override.state },
        };
      }),
    });
  });
  await page.route(
    /\/api\/stacks\/[^/]+\/(deploy|redeploy|restart|stop)$/,
    async (route) => {
      const [name, action] = new URL(route.request().url()).pathname
        .split("/")
        .slice(-2);
      calls.push(`${action} ${name}`);
      overrides.set(name, {
        status: action === "stop" ? "stopped" : "deployed",
        state: {},
      });
      await route.fulfill({ json: { output: "" } });
    }
  );
  return calls;
}

test.describe("Stacks page", () => {
  test.use({ storageState: STORAGE_STATE_USER });

  test("updates, syncs, pins and stops within the click budget", async ({
    page,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "laber-e2e-stacks-"));
    const id = Date.now().toString(36);
    const names = {
      pending: `list-pending-${id}`,
      running: `list-running-${id}`,
      fresh: `list-fresh-${id}`,
    };
    try {
      git(dir, "init", "-b", "main");
      commitStacks(dir, Object.values(names), "nginx:old");
      const added = await page.request.post("/api/repositories", {
        data: {
          name: `list-${id}`,
          url: `file://${dir}`,
          branch: "main",
          stacksPath: "stacks",
        },
      });
      expect(added.status()).toBe(201);

      const calls = await stubLifecycle(page, names);
      await page.goto("/stacks");
      const row = (name: string) => page.getByRole("article", { name });
      const more = (name: string) =>
        page.getByRole("button", { name: `More actions for ${name}` });
      const primary = (name: string, action: string) =>
        row(name).getByRole("button", { name: `${action} ${name}` });
      await expect(row(names.fresh)).toContainText("Not deployed");
      await expect(row(names.pending)).toContainText("Update available");
      await expect(
        page.getByRole("button", { name: /pull/i })
      ).toHaveCount(0);

      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        const overflow = await page.evaluate(() => {
          const main = document.querySelector("main")!;
          return (
            document.documentElement.scrollWidth > window.innerWidth ||
            main.scrollWidth > main.clientWidth
          );
        });
        expect(overflow, `overflow at ${width}px`).toBe(false);
      }

      await page.setViewportSize({ width: 390, height: 800 });
      await expect(row(names.pending)).toBeVisible();
      for (const control of [
        primary(names.pending, "Redeploy"),
        more(names.pending),
      ]) {
        const box = (await control.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.width).toBeGreaterThanOrEqual(44);
      }
      await primary(names.pending, "Redeploy").click();
      const dialog = page.getByRole("dialog", { name: /^Redeploy / });
      await expect(async () => {
        const box = (await dialog.boundingBox())!;
        expect([box.x, box.width]).toEqual([0, 390]);
        expect(Math.round(box.y + box.height)).toBe(800);
      }).toPass();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await page.setViewportSize({ width: 1280, height: 800 });

      // Keyboard: Enter opens, Escape closes and restores focus.
      await primary(names.pending, "Redeploy").focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toContainText("Apply the changed env.");
      await expect(
        dialog.getByRole("button", { name: "Redeploy" })
      ).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(primary(names.pending, "Redeploy")).toBeFocused();
      expect(calls).toEqual([]);

      // Redeploy: 2 clicks.
      await primary(names.pending, "Redeploy").click();
      await dialog.getByRole("button", { name: "Redeploy" }).click();
      await expect(row(names.pending)).toContainText("Running");

      // Restart: 1 click.
      await primary(names.running, "Restart").click();
      await expect
        .poll(() => calls)
        .toEqual([
          `redeploy ${names.pending}`,
          `restart ${names.running}`,
        ]);

      // Stop: 3 clicks.
      await more(names.running).click();
      await page
        .getByRole("menuitem", { name: "Stop", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: /^Stop / })
        .getByRole("button", { name: "Stop" })
        .click();
      await expect(row(names.running)).toContainText("Stopped");

      // Deploy: 2 clicks.
      await primary(names.fresh, "Deploy").click();
      const deploy = page.getByRole("dialog", { name: /^Deploy / });
      await expect(deploy).toContainText("Start 1 service from");
      await deploy.getByRole("button", { name: "Deploy" }).click();
      await expect(row(names.fresh)).toContainText("Running");

      // Pin: 2 clicks to see it, 3 to change it. This one is not stubbed.
      const oldSha = git(dir, "rev-parse", "HEAD").slice(0, 7);
      await more(names.fresh).click();
      await page.getByRole("menuitem", { name: "Pin a commit" }).click();
      const source = page.getByRole("dialog", { name: /^Source for / });
      await source
        .getByRole("button", { name: new RegExp(`^${oldSha}`) })
        .click();
      await expect(row(names.fresh)).toContainText("Pinned");
      await expect(row(names.fresh)).toContainText("Level with main");

      // Sync: 1 click. It really pulls, and opens the activity panel.
      commitStacks(dir, [names.fresh], "nginx:new");
      const strip = page.getByLabel(`Repository list-${id}`);
      await strip.getByRole("button", { name: "Sync" }).click();
      await expect(strip).toContainText(
        `Synced just now, updates for ${names.fresh}`
      );
      await expect(row(names.fresh)).toContainText(
        "Main is 1 commit ahead"
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
