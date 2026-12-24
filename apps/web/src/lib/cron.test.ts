import { describe, expect, it } from "bun:test";
import { formatCronNextRun } from "./cron";

describe("formatCronNextRun", () => {
  it("formats the next run in the requested server timezone", () => {
    const iso = "2026-12-25T03:00:00.000Z";
    expect(formatCronNextRun(iso, "UTC")).toBe(
      "Dec 25, 2026, 3:00 AM (UTC)"
    );
    expect(formatCronNextRun(iso, "Europe/Vienna")).toBe(
      "Dec 25, 2026, 4:00 AM (Europe/Vienna)"
    );
    expect(formatCronNextRun(iso, "")).toBe("Dec 25, 2026, 3:00 AM (UTC)");
  });

  it("rejects an invalid timestamp", () => {
    expect(() => formatCronNextRun("not a date", "UTC")).toThrow(
      "Invalid next run timestamp"
    );
  });
});
