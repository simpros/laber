import { describe, it, expect } from "bun:test";
import { logTone } from "./status-tone";

describe("logTone", () => {
  it("maps deployment-log statuses onto the kit tone scale", () => {
    expect(logTone("running")).toBe("warning");
    expect(logTone("success")).toBe("success");
    expect(logTone("error")).toBe("danger");
  });
});
