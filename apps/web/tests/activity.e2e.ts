import { expect, STORAGE_STATE_USER, test } from "./fixtures";

test.describe("Mobile navigation and activity drawers", () => {
  test.use({
    storageState: STORAGE_STATE_USER,
    viewport: { width: 390, height: 844 },
  });

  test("returns focus to the menu button when the navigation drawer closes", async ({
    page,
  }) => {
    await page.goto("/");

    const menuButton = page.getByRole("button", { name: "Open sidebar" });
    await menuButton.click();

    const drawer = page.locator("#navigation-drawer");
    await expect(
      drawer.getByRole("link", { name: "Dashboard" })
    ).toBeFocused();

    await page.keyboard.press("Escape");

    await expect(menuButton).toHaveAttribute("aria-expanded", "false");
    await expect(menuButton).toBeFocused();
    await expect(
      drawer.getByRole("link", { name: "Dashboard" })
    ).toHaveCount(0);
  });

  test("returns focus to the visible launcher after opening activity from the drawer", async ({
    page,
  }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Open sidebar" }).click();

    const drawer = page.locator("#navigation-drawer");
    const drawerActivity = drawer.getByRole("button", {
      name: "Activity",
      exact: true,
    });
    await expect(drawerActivity).toBeVisible();
    await drawerActivity.click();

    const panel = page.locator("#activity-panel");
    await expect(panel).toBeFocused();
    await expect(drawerActivity).toHaveCount(0);

    await page.keyboard.press("Escape");

    await expect(panel).toHaveAttribute("inert", "");
    await expect(
      page.getByRole("button", { name: "Open activity panel" })
    ).toBeFocused();
  });
});
