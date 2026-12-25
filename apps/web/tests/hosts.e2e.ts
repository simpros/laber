import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, STORAGE_STATE_USER, test } from "./fixtures";

function createStackRepo(dir: string, stackName: string) {
  const stackDir = join(dir, "stacks", stackName);
  mkdirSync(stackDir, { recursive: true });
  writeFileSync(
    join(stackDir, "docker-compose.yaml"),
    "services:\n  web:\n    image: nginx:alpine\n"
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir });
  git("init", "-b", "main");
  git("add", "-A");
  git(
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-m",
    "add stack"
  );
}

test.describe("Hosts", () => {
  test.use({ storageState: STORAGE_STATE_USER });

  test("adds a host, tests it and assigns a stack", async ({ page }) => {
    const suffix = Date.now().toString(36);
    const hostName = `e2e-host-${suffix}`;
    const stackName = `host-e2e-${suffix}`;
    const dir = mkdtempSync(join(tmpdir(), "laber-e2e-host-"));
    try {
      createStackRepo(dir, stackName);
      const added = await page.request.post("/api/repositories", {
        data: {
          name: `host-e2e-${suffix}`,
          url: `file://${dir}`,
          branch: "main",
          stacksPath: "stacks",
        },
      });
      expect(added.status()).toBe(201);

      // Activity started by parallel specs opens a panel over this page.
      await page.route("**/api/activity/stream", (route) => route.abort());
      await page.goto("/hosts");
      await page.getByRole("button", { name: "Add host" }).click();
      const drawer = page.locator("#host-drawer");
      await drawer.getByLabel("Name").fill(hostName);
      await drawer.getByLabel("SSH host").fill("127.0.0.1");
      await drawer.getByLabel("Port").fill("70000");
      await drawer.getByLabel("User").fill("deploy");
      await drawer.getByLabel("SSH private key").fill("e2e-private-key");
      await drawer.getByRole("button", { name: "Add host" }).click();
      await expect(
        drawer.getByText("SSH port must be between 1 and 65535")
      ).toBeVisible();
      await drawer.getByLabel("Port").fill("9");
      await drawer.getByRole("button", { name: "Add host" }).click();
      await expect(drawer).toHaveCount(0);

      const row = page
        .getByRole("list", { name: "Hosts" })
        .getByRole("listitem")
        .filter({ hasText: hostName });
      await expect(row.getByText("deploy@127.0.0.1:9")).toBeVisible();
      await expect(row.getByText("0 stacks")).toBeVisible();

      await row.getByRole("button", { name: "Edit" }).click();
      await expect(drawer.getByLabel("SSH private key")).toHaveValue("");
      await expect(drawer.getByLabel("SSH private key")).toHaveAttribute(
        "placeholder",
        "Configured, leave blank to keep"
      );
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);

      // The real probe would need an SSH server.
      await page.route("**/api/hosts/*/test", (route) =>
        route.fulfill({
          json: {
            success: true,
            dockerVersion: "27.1.0",
            composeVersion: "2.29.0",
          },
        })
      );
      await row.getByRole("button", { name: "Test connection" }).click();
      await expect(
        row.getByText("Connected: Docker 27.1.0, Compose 2.29.0")
      ).toBeVisible();

      const listed = await page.request.get("/api/hosts");
      const { hosts } = (await listed.json()) as {
        hosts: Array<{ id: string; name: string }>;
      };
      const hostId = hosts.find((host) => host.name === hostName)?.id;

      // Assigning asks Docker for containers, which e2e does not require, so
      // the assignment is stubbed on top of the real stack responses.
      let assignment: unknown;
      let running = false;
      const container = {
        id: "remote-1",
        name: `${stackName}-web-1`,
        image: "nginx:alpine",
        state: "running",
        status: "Up 2 minutes",
        createdAt: new Date().toISOString(),
        labels: { "com.docker.compose.service": "web" },
        networks: [],
        ports: [],
      };
      const onHost = { hostId, hostName, hostIsLocal: false };
      const stackApi = `**/api/stacks/${stackName}`;
      await page.route(stackApi, async (route) => {
        const response = await route.fetch();
        const detail = await response.json();
        if (assignment) Object.assign(detail.stack, onHost);
        if (running) detail.stack.status = "deployed";
        await route.fulfill({
          response,
          json: { ...detail, containers: running ? [container] : [] },
        });
      });
      await page.route("**/api/stacks", async (route) => {
        const response = await route.fetch();
        const stacks = (await response.json()) as Array<{ name: string }>;
        await route.fulfill({
          response,
          json: stacks.map((stack) =>
            assignment && stack.name === stackName
              ? { ...stack, ...onHost }
              : stack
          ),
        });
      });
      await page.route(`${stackApi}/host`, async (route) => {
        assignment = route.request().postDataJSON();
        const response = await page.request.get(
          `/api/stacks/${stackName}`
        );
        const { stack } = await response.json();
        await route.fulfill({ json: { ...stack, ...onHost } });
      });

      await page.goto(`/stacks/${stackName}`);
      const more = page.getByRole("button", {
        name: `More actions for ${stackName}`,
      });
      const changeHost = page.getByRole("menuitem", {
        name: "Change host",
      });
      const dialog = page.getByRole("dialog", {
        name: `Change host for ${stackName}`,
      });
      const services = page.getByRole("list", { name: "Services" });
      await expect(page.getByTitle("Runs on this machine")).toBeVisible();
      await expect(services).toContainText("not created");
      await more.click();
      await changeHost.click();
      await dialog.getByLabel("Host").selectOption({ label: hostName });
      await dialog.getByRole("button", { name: "Change host" }).click();
      const badge = page.getByTitle(`Runs on ${hostName} over SSH`);
      await expect(badge).toBeVisible();
      expect(assignment).toEqual({ hostId });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/stacks");
      const stackRow = page.getByRole("article", { name: stackName });
      await expect(
        stackRow.getByTitle(`Runs on ${hostName} over SSH`)
      ).toBeVisible();

      running = true;
      await page.goto(`/stacks/${stackName}`);
      await expect(services).toContainText("Up 2 minutes");
      await more.click();
      await expect(changeHost).toHaveAttribute("aria-disabled", "true");
      await expect(changeHost).toContainText("Stop the stack first");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
