import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, STORAGE_STATE_USER, test } from "./fixtures";

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf-8" }).trim();
}

function writeStack(dir: string, name: string, image: string) {
  const stackDir = join(dir, "stacks", name);
  mkdirSync(stackDir, { recursive: true });
  writeFileSync(
    join(stackDir, "docker-compose.yaml"),
    `services:\n  web:\n    image: ${image}\n`
  );
}

test.describe("Stack commit pins", () => {
  test.use({ storageState: STORAGE_STATE_USER });

  test("pins a stack, shows its state and clears the pin", async ({
    page,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "laber-e2e-pin-"));
    const repoName = `pin-e2e-${Date.now().toString(36)}`;
    try {
      git(dir, ["init", "-b", "main"]);
      writeStack(dir, "pin-e2e-monitoring", "nginx:old");
      git(dir, ["add", "-A"]);
      git(dir, [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "old pin",
      ]);
      const oldSha = git(dir, ["rev-parse", "HEAD"]);

      writeStack(dir, "pin-e2e-monitoring", "nginx:new");
      git(dir, ["add", "-A"]);
      git(dir, [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "new main",
      ]);

      const addRes = await page.request.post("/api/repositories", {
        data: {
          name: repoName,
          url: `file://${dir}`,
          branch: "main",
          stacksPath: "stacks",
        },
      });
      expect(addRes.status()).toBe(201);
      const reposRes = await page.request.get("/api/repositories");
      const body = (await reposRes.json()) as {
        repositories: Array<{ id: string; name: string }>;
        stacks: Array<{ name: string; repositoryId: string }>;
      };
      const repo = body.repositories.find((r) => r.name === repoName)!;
      const stack = body.stacks.find((s) => s.repositoryId === repo.id)!;
      const stackName = stack.name;

      await page.goto(`/stacks/${encodeURIComponent(stackName)}`);
      await expect(page.getByText("Nicht fixiert")).toBeVisible();

      await page.getByRole("button", { name: "Commit fixieren" }).click();
      await page.locator("#pin-commit-sha").fill(oldSha);
      await page
        .getByRole("button", { name: "Diesen Commit fixieren" })
        .click();

      await expect(
        page.getByText("Fixiert auf", { exact: true })
      ).toBeVisible();
      await expect(
        page.getByText(oldSha.slice(0, 7), { exact: true })
      ).toBeVisible();
      await expect(
        page.getByText("1 Commit hinter main (Stack-Pfad)")
      ).toBeVisible();

      await page.getByRole("button", { name: "Fixierung lösen" }).click();
      await expect(page.getByText("Nicht fixiert")).toBeVisible();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
