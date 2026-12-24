import { expect, STORAGE_STATE_USER, test } from "./fixtures";

test.describe("Traefik dynamic configuration", () => {
  test.use({ storageState: STORAGE_STATE_USER });

  test("creates, validates, edits and deletes a file", async ({
    page,
  }) => {
    const name = `e2e-${Date.now().toString(36)}.yml`;
    // Activity started by parallel specs opens a panel over this page.
    await page.route("**/api/activity/stream", (route) => route.abort());
    await page.goto("/core");
    const section = page.getByRole("region", {
      name: "Dynamic configuration",
    });
    const drawer = page.locator("#core-dynamic-drawer");
    const yaml = drawer.getByLabel("YAML", { exact: true });
    const save = drawer.getByRole("button", { name: "Save" });

    await section.getByRole("button", { name: "New file" }).click();
    await drawer.getByLabel("File name").fill(`sub/${name}`);
    await yaml.fill("http: {}\n");
    await save.click();
    await expect(drawer.getByRole("alert")).toContainText(
      "path separators"
    );

    await drawer.getByLabel("File name").fill(name);
    await yaml.fill("a: b: c");
    await save.click();
    await expect(drawer.getByRole("alert")).toContainText("Invalid YAML");

    await yaml.fill("http: {}\n");
    await save.click();
    await expect(drawer).toHaveCount(0);
    await expect(section.getByText(name)).toBeVisible();

    await section.getByRole("button", { name: `Edit ${name}` }).click();
    await expect(yaml).toHaveValue("http: {}\n");
    await yaml.fill("tcp: {}\n");
    await save.click();
    await expect(drawer).toHaveCount(0);
    const res = await page.request.get(`/api/core/dynamic/${name}`);
    expect((await res.json()).file.content).toBe("tcp: {}\n");

    await section.getByRole("button", { name: `Edit ${name}` }).click();
    await drawer.getByRole("button", { name: "Delete" }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete file" })
      .click();
    await expect(drawer).toHaveCount(0);
    await expect(section.getByText(name)).toHaveCount(0);
  });
});
