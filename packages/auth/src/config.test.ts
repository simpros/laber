import { describe, it, expect } from "bun:test";
import { resolveAuthConfig } from "./config";

const TEST_SECRET =
  "config-test-secret-0123456789abcdef-config-test-secret-0123456789abcdef";

describe("resolveAuthConfig", () => {
  it("uses BETTER_AUTH_SECRET and BETTER_AUTH_BASE_URL when set", () => {
    const config = resolveAuthConfig({
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_BASE_URL: "https://laber.example.test",
    });

    expect(config).toEqual({
      baseURL: "https://laber.example.test",
      secret: TEST_SECRET,
    });
    expect(config.secret).not.toBe("dev-secret-change-me");
  });

  it("falls back to local development defaults when env vars are absent", () => {
    expect(resolveAuthConfig({})).toEqual({
      baseURL: "http://localhost:5173",
      secret: "dev-secret-change-me",
    });
  });
});
