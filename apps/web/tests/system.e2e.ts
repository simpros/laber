import { expect, STORAGE_STATE_USER, test } from "./fixtures";

test.describe("System", () => {
  test.use({ storageState: STORAGE_STATE_USER });

  test("shows the version and checks again on demand", async ({
    page,
  }) => {
    // Activity started by parallel specs opens a panel over this page.
    await page.route("**/api/activity/stream", (route) => route.abort());
    // Stubbed so the test does not depend on the public registry.
    await page.route("**/api/system/version*", (route) => {
      const refresh = new URL(route.request().url()).searchParams.get(
        "refresh"
      );
      return route.fulfill({
        json: {
          current: "0.2.0",
          latest: refresh === "1" ? "0.10.0" : "0.2.0",
          updateAvailable: refresh === "1",
          checkedAt: Date.now(),
        },
      });
    });

    await page.goto("/");
    await page.getByRole("link", { name: "System" }).click();
    await expect(page).toHaveURL("/settings/system");
    await expect(
      page.getByRole("heading", { name: "System" })
    ).toBeVisible();
    await expect(page.getByText("Up to date")).toBeVisible();

    await page.getByRole("button", { name: "Check again" }).click();
    await expect(
      page.getByText("Update available: 0.2.0 → 0.10.0")
    ).toBeVisible();
  });

  for (const { pinMode, pin, hint } of [
    {
      pinMode: "env",
      pin: "LABER_VERSION in laber's env file",
      hint: "The update changes LABER_VERSION in laber's env file.",
    },
    {
      pinMode: "literal",
      pin: "the image pin in laber/docker-compose.yaml",
      hint: "leaves laber/docker-compose.yaml with an uncommitted change",
    },
  ]) {
    test(`starts an update and blocks a second one (${pinMode} pin)`, async ({
      page,
    }) => {
      await page.route("**/api/activity/stream", (route) => route.abort());
      await page.route("**/api/system/version*", (route) =>
        route.fulfill({
          json: {
            current: "0.2.0",
            latest: "0.10.0",
            updateAvailable: true,
            checkedAt: Date.now(),
          },
        })
      );
      await page.route("**/api/system/update/pin", (route) =>
        route.fulfill({ json: { pinMode } })
      );
      let update: Record<string, unknown> | null = null;
      await page.route("**/api/system/update", (route) => {
        if (route.request().method() === "GET") {
          return route.fulfill({ json: { update } });
        }
        expect(route.request().postDataJSON()).toEqual({
          version: "0.10.0",
        });
        update = {
          from: "0.2.0",
          to: "0.10.0",
          startedAt: Date.now(),
          status: "restarting",
          helper: "laber-update-0.10.0-1",
          pinMode,
        };
        return route.fulfill({
          status: 202,
          json: { from: "0.2.0", to: "0.10.0" },
        });
      });

      await page.goto("/settings/system");
      const button = page.getByRole("button", {
        name: "Update to 0.10.0",
      });
      await expect(button).toBeEnabled();
      await expect(page.getByText(hint)).toBeVisible();
      await button.click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("ghcr.io/simpros/laber:0.10.0");
      await expect(dialog).toContainText(`rewrite ${pin} and restart`);
      await dialog.getByRole("button", { name: "Update laber" }).click();

      await expect(
        page.getByText("Restarting laber → 0.10.0…")
      ).toBeVisible();
      await expect(button).toBeDisabled();

      // The state comes from the server, so another visit is blocked too.
      await page.reload();
      await expect(
        page.getByText("Restarting laber → 0.10.0…")
      ).toBeVisible();
      await expect(button).toBeDisabled();
    });
  }
});
