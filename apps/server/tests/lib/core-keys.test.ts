import "../setup";
import { describe, it, expect } from "bun:test";
import { CORE_KEYS } from "../../src/routes/core/core-keys";

describe("CORE_KEYS", () => {
  it("contains ROOT_DOMAIN", () => {
    expect(CORE_KEYS.some((k) => k.key === "ROOT_DOMAIN")).toBe(true);
  });

  it("contains CF_DNS_API_TOKEN", () => {
    expect(CORE_KEYS.some((k) => k.key === "CF_DNS_API_TOKEN")).toBe(true);
  });

  it("marks CF_DNS_API_TOKEN as secret", () => {
    const token = CORE_KEYS.find((k) => k.key === "CF_DNS_API_TOKEN");
    expect(token?.secret).toBe(true);
  });

  it("every key maps to a config prop", () => {
    for (const entry of CORE_KEYS) {
      expect(entry.prop.length).toBeGreaterThan(0);
    }
    const props = CORE_KEYS.map((k) => k.prop);
    expect(new Set(props).size).toBe(CORE_KEYS.length);
  });

  it("marks ROOT_DOMAIN and CF_DNS_API_TOKEN as required", () => {
    const required = CORE_KEYS.filter((k) => k.required).map((k) => k.key);
    expect(required).toContain("ROOT_DOMAIN");
    expect(required).toContain("CF_DNS_API_TOKEN");
  });

  it("contains EXTRA_NETWORKS as an optional non-secret key", () => {
    const extra = CORE_KEYS.find((k) => k.key === "EXTRA_NETWORKS");
    expect(extra?.secret).toBe(false);
    expect(extra?.required).toBe(false);
  });
});

describe("ROOT_DOMAIN normalization", () => {
  const rootDomain = CORE_KEYS.find((k) => k.key === "ROOT_DOMAIN");
  const normalize = (raw: string) => {
    if (!rootDomain || !("normalize" in rootDomain)) {
      throw new Error("ROOT_DOMAIN normalizer missing");
    }
    return rootDomain.normalize(raw);
  };

  it("trims, lowercases and strips a trailing root dot", () => {
    expect(normalize("  Example.COM.  ")).toBe("example.com");
    expect(normalize("sub.example.com")).toBe("sub.example.com");
  });

  it("keeps empty input as clearing", () => {
    expect(normalize("")).toBe("");
    expect(normalize("   ")).toBe("");
  });

  it("rejects values that break Traefik Host rules or hostnames", () => {
    for (const raw of [
      "example.com`) || Host(`evil.com",
      "example.com\nfoo",
      "bad domain.com",
      "-bad.example.com",
      "bad-.example.com",
      "a..example.com",
      `${"a".repeat(64)}.example.com`,
      Array.from({ length: 128 }, () => "a").join("."),
    ]) {
      expect(() => normalize(raw)).toThrow(/valid hostname/);
    }
  });
});
