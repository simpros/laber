import { describe, it, expect, afterEach } from "bun:test";
import { buildComposeEnv } from "../../src/lib/compose-env";

const originalEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe("buildComposeEnv", () => {
  it("keeps only compose/docker allowlisted variables", () => {
    const env = buildComposeEnv({
      PATH: "/usr/bin",
      HOME: "/home/sim",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      DOCKER_CONFIG: "/home/sim/.docker",
      LANG: "en_US.UTF-8",
      BETTER_AUTH_SECRET: "super-secret",
      CF_DNS_API_TOKEN: "cf-token",
      TUNNEL_TOKEN: "tunnel-token",
      ARBITRARY_SERVER_ENV: "leak",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/sim",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      DOCKER_CONFIG: "/home/sim/.docker",
      LANG: "en_US.UTF-8",
    });
  });

  it("omits unset allowlisted variables", () => {
    const env = buildComposeEnv({
      PATH: "/usr/bin",
      DOCKER_HOST: undefined,
    });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("never forwards server secrets from the process environment", () => {
    process.env.BETTER_AUTH_SECRET = "test-server-secret";
    process.env.CF_DNS_API_TOKEN = "cf-secret";
    process.env.TUNNEL_TOKEN = "tunnel-secret";
    const env = buildComposeEnv();
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(env.CF_DNS_API_TOKEN).toBeUndefined();
    expect(env.TUNNEL_TOKEN).toBeUndefined();
    expect(Object.values(env)).not.toContain("test-server-secret");
    expect(Object.values(env)).not.toContain("cf-secret");
  });
});
