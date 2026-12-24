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
});
