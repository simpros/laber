import { expect, STORAGE_STATE_USER, test } from "./fixtures";

test.describe("Backups page", () => {
  test.use({ storageState: STORAGE_STATE_USER });

  test("creates, runs, edits, downloads and deletes a backup job", async ({
    page,
  }) => {
    const jobName = `e2e-sqlite-${Date.now().toString(36)}`;
    const renamed = `${jobName}-renamed`;
    await page.goto("/backups");
    await expect(
      page.getByRole("heading", { name: "Backups" })
    ).toBeVisible();

    await page
      .getByRole("button", { name: "New backup job" })
      .first()
      .click();
    await expect(page.locator("#backup-job-drawer")).toBeVisible();
    await page.locator("#backup-job-name").fill(jobName);
    await page.locator("#backup-job-recipe").selectOption("sqlite");

    const schedule = page.locator("#backup-job-schedule");
    await schedule.fill("not a cron");
    await expect(
      page.locator("#backup-job-drawer").getByText(/Invalid schedule:/)
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Create job" })
    ).toBeDisabled();
    await schedule.fill("0 3 * * *");
    await expect(
      page.locator("#backup-job-drawer").getByText(/Next run:/)
    ).toBeVisible();
    await page.locator("#backup-job-keep-count").fill("2");
    await expect(
      page
        .locator("#backup-job-drawer")
        .getByText(/deleted after each successful run/)
    ).toBeVisible();
    await page.locator("#backup-job-before-deploy").check();
    await page.locator("#backup-job-continue-on-failure").check();
    await page.getByRole("button", { name: "Create job" }).click();

    await expect(page.locator("#backup-job-drawer")).toHaveCount(0);
    const jobs = page.locator("section[aria-label='Backup jobs']");
    await expect(jobs.getByText(jobName)).toBeVisible();

    await jobs
      .locator("div", { hasText: jobName })
      .getByRole("button", { name: "Run now" })
      .first()
      .click();

    const history = page.locator("section[aria-label='Run history']");
    await expect(
      history.getByText("success", { exact: true }).first()
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      history.getByText("manual", { exact: true })
    ).toBeVisible();
    const closePanel = page.getByRole("button", { name: "Close panel" });
    if (await closePanel.isVisible()) await closePanel.click();
    await expect(page.locator("#activity-panel")).toHaveAttribute(
      "inert",
      ""
    );

    const download = history
      .getByRole("link", { name: /Download/ })
      .first();
    await expect(download).toBeVisible();
    const href = await download.getAttribute("href");
    expect(href).toBeTruthy();
    const downloadRes = await page.request.get(href!);
    expect(downloadRes.status()).toBe(200);
    expect(downloadRes.headers()["content-type"]).toBe("application/gzip");
    const bytes = await downloadRes.body();
    expect(bytes.length).toBeGreaterThan(0);

    await expect(
      history.getByText(/Snapshotting laber database/)
    ).toBeVisible();
    await history
      .getByRole("button", { name: "Hide log" })
      .first()
      .click();
    await expect(
      history.getByText(/Snapshotting laber database/)
    ).toHaveCount(0);
    await history
      .getByRole("button", { name: "Show log" })
      .first()
      .click();
    await expect(
      history.getByText(/Snapshotting laber database/)
    ).toBeVisible();
    await expect(history.getByText(/Restore is manual/)).toBeVisible();

    await jobs.getByRole("button", { name: "Edit" }).first().click();
    await expect(page.locator("#backup-job-schedule")).toHaveValue(
      "0 3 * * *"
    );
    await expect(page.locator("#backup-job-before-deploy")).toBeChecked();
    await expect(
      page.locator("#backup-job-continue-on-failure")
    ).toBeChecked();
    await page.locator("#backup-job-name").fill(renamed);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.locator("#backup-job-drawer")).toHaveCount(0);
    await expect(jobs.getByText(renamed)).toBeVisible();

    await page
      .getByRole("button", { name: `Delete backup job ${renamed}` })
      .click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.getByRole("button", { name: "Delete job" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(jobs.getByText(renamed)).toHaveCount(0);
  });

  test("backups is reachable from mobile navigation", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "Open sidebar" }).click();
    const drawer = page.locator("#navigation-drawer");
    await expect(
      drawer.getByRole("link", { name: "Backups" })
    ).toBeVisible();
    await drawer.getByRole("link", { name: "Backups" }).click();
    await expect(page).toHaveURL(/\/backups$/);
    await expect(
      page.getByRole("heading", { name: "Backups" })
    ).toBeVisible();
  });

  test("manages S3 destinations, multi-destination jobs and restore guidance", async ({
    page,
  }) => {
    const suffix = Date.now().toString(36);
    const destinationName = `e2e-s3-${suffix}`;
    const jobName = `e2e-s3-job-${suffix}`;
    await page.route("**/api/activity/stream", (route) => route.abort());
    await page.goto("/backups");
    const destinations = page.locator(
      "section[aria-label='Backup destinations']"
    );
    await expect(
      destinations.getByText("local", { exact: true })
    ).toBeVisible();

    await destinations
      .getByRole("button", { name: "New destination" })
      .click();
    await expect(page.locator("#backup-destination-drawer")).toBeVisible();
    await page.locator("#backup-destination-name").fill(destinationName);
    await page
      .locator("#backup-destination-endpoint")
      .fill("http://127.0.0.1:9");
    await page.locator("#backup-destination-bucket").fill("e2e-bucket");
    await page.locator("#backup-destination-prefix").fill("e2e/backups");
    await page.locator("#backup-destination-access-key").fill("AK");
    await page.locator("#backup-destination-secret-key").fill("SK");
    await page.getByRole("button", { name: "Create destination" }).click();
    await expect(page.locator("#backup-destination-drawer")).toHaveCount(
      0
    );
    const destRow = destinations.locator("li", {
      hasText: destinationName,
    });
    await expect(destRow).toBeVisible();
    await expect(destRow.getByText("S3", { exact: true })).toBeVisible();

    await destRow.getByRole("button", { name: "Edit" }).click();
    await expect(page.locator("#backup-destination-drawer")).toBeVisible();
    await expect(
      page.locator("#backup-destination-secret-key")
    ).toHaveAttribute("placeholder", /stored secret/);
    await page
      .locator("#backup-destination-drawer")
      .getByRole("button", { name: "Test connection" })
      .click();
    await expect(
      page
        .locator("#backup-destination-drawer")
        .getByText(/S3 connection failed/)
    ).toBeVisible({ timeout: 15_000 });
    await page
      .locator("#backup-destination-drawer")
      .getByRole("button", { name: "Cancel" })
      .click();
    await expect(page.locator("#backup-destination-drawer")).toHaveCount(
      0
    );

    await page
      .getByRole("button", { name: "New backup job" })
      .first()
      .click();
    await expect(page.locator("#backup-job-drawer")).toBeVisible();
    await page.locator("#backup-job-name").fill(jobName);
    await page.locator("#backup-job-recipe").selectOption("sqlite");
    await page
      .locator("#backup-job-drawer")
      .getByRole("checkbox", { name: destinationName })
      .check();
    await page.getByRole("button", { name: "Create job" }).click();
    await expect(page.locator("#backup-job-drawer")).toHaveCount(0);
    const jobs = page.locator("section[aria-label='Backup jobs']");
    const jobCard = jobs.locator("div", { hasText: jobName }).first();
    await expect(jobCard).toBeVisible();
    await jobCard.getByRole("button", { name: "Edit" }).click();
    await expect(
      page
        .locator("#backup-job-drawer")
        .getByRole("checkbox", { name: destinationName })
    ).toBeChecked();
    await page
      .locator("#backup-job-drawer")
      .getByRole("button", { name: "Cancel" })
      .click();
    await page
      .getByRole("button", { name: `Delete backup job ${jobName}` })
      .click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.getByRole("button", { name: "Delete job" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);

    await destRow
      .getByRole("button", {
        name: `Delete backup destination ${destinationName}`,
      })
      .click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.getByRole("button", { name: "Delete destination" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(destinations.getByText(destinationName)).toHaveCount(0);
  });
});
