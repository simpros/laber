import { describe, it, expect } from "bun:test";
import { statusColor, containerStatusBg, longAge, timeAgo } from "./utils";

describe("statusColor", () => {
  it("returns success class for running state", () => {
    expect(statusColor("running")).toBe("text-success");
  });

  it("returns warning class for exited state", () => {
    expect(statusColor("exited")).toBe("text-warning");
  });

  it("returns warning class for stopped state", () => {
    expect(statusColor("stopped")).toBe("text-warning");
  });

  it("returns danger class for unknown state", () => {
    expect(statusColor("unknown")).toBe("text-danger");
  });

  it("returns danger class for any unrecognized state", () => {
    expect(statusColor("something-else")).toBe("text-danger");
  });
});

describe("containerStatusBg", () => {
  it("returns success bg for running state", () => {
    expect(containerStatusBg("running")).toBe(
      "bg-success/10 border-success/20"
    );
  });

  it("returns warning bg for exited state", () => {
    expect(containerStatusBg("exited")).toBe(
      "bg-warning/10 border-warning/20"
    );
  });

  it("returns warning bg for stopped state", () => {
    expect(containerStatusBg("stopped")).toBe(
      "bg-warning/10 border-warning/20"
    );
  });

  it("returns danger bg for unknown state", () => {
    expect(containerStatusBg("unknown")).toBe(
      "bg-danger/10 border-danger/20"
    );
  });

  it("returns danger bg for any unrecognized state", () => {
    expect(containerStatusBg("dead")).toBe(
      "bg-danger/10 border-danger/20"
    );
  });
});

describe("timeAgo", () => {
  it('returns "never" for null input', () => {
    expect(timeAgo(null)).toBe("never");
  });

  it('returns "just now" for recent dates', () => {
    const now = new Date().toISOString();
    expect(timeAgo(now)).toBe("just now");
  });

  it("returns minutes ago for dates within an hour", () => {
    const fiveMinutesAgo = new Date(Date.now() - 300_000).toISOString();
    expect(timeAgo(fiveMinutesAgo)).toBe("5m ago");
  });

  it("returns hours ago for dates within a day", () => {
    const twoHoursAgo = new Date(Date.now() - 7_200_000).toISOString();
    expect(timeAgo(twoHoursAgo)).toBe("2h ago");
  });

  it("returns days ago for dates older than a day", () => {
    const threeDaysAgo = new Date(Date.now() - 259_200_000).toISOString();
    expect(timeAgo(threeDaysAgo)).toBe("3d ago");
  });

  it("returns 1m ago for 90 seconds", () => {
    const ninetySecondsAgo = new Date(Date.now() - 90_000).toISOString();
    expect(timeAgo(ninetySecondsAgo)).toBe("1m ago");
  });

  it("handles string dates", () => {
    const now = new Date().toISOString();
    expect(timeAgo(now)).toBe("just now");
  });
});

describe("longAge", () => {
  const ago = (minutes: number) =>
    longAge(new Date(Date.now() - minutes * 60_000).toISOString());
  const day = 24 * 60;

  it("spells ages out", () => {
    expect(ago(0)).toBe("just now");
    expect(ago(40)).toBe("40 min ago");
    expect(ago(60)).toBe("1 hour ago");
    expect(ago(day)).toBe("yesterday");
    expect(ago(6 * day)).toBe("6 days ago");
    expect(ago(13 * day)).toBe("13 days ago");
    expect(ago(21 * day)).toBe("3 weeks ago");
    expect(ago(65 * day)).toBe("2 months ago");
  });

  it("is empty without a usable date", () => {
    expect(longAge(null)).toBe("");
    expect(longAge("nope")).toBe("");
  });
});
