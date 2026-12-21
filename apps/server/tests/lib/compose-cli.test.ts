import { describe, it, expect, afterEach } from "bun:test";
import {
  buildChildEnv,
  buildComposeEnv,
  buildGitEnv,
} from "../../src/lib/compose-env";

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

describe("buildChildEnv / buildGitEnv", () => {
  it("applies an explicit allowlist", () => {
    expect(
      buildChildEnv({ PATH: "/bin", HOME: "/home/sim", SECRET: "nope" }, [
        "PATH",
      ])
    ).toEqual({ PATH: "/bin" });
  });

  it("keeps ssh, proxy, CA and home variables but never server secrets", () => {
    const env = buildGitEnv({
      PATH: "/usr/bin",
      HOME: "/home/sim",
      USER: "sim",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      SSH_AGENT_PID: "123",
      LANG: "en_US.UTF-8",
      HTTP_PROXY: "http://proxy:8080",
      HTTPS_PROXY: "http://proxy:8080",
      NO_PROXY: "localhost",
      http_proxy: "http://proxy:8080",
      https_proxy: "http://proxy:8080",
      no_proxy: "localhost",
      SSL_CERT_FILE: "/etc/ssl/certs/ca.pem",
      SSL_CERT_DIR: "/etc/ssl/certs",
      GIT_SSL_CAINFO: "/etc/ssl/certs/git-ca.pem",
      BETTER_AUTH_SECRET: "super-secret",
      CF_DNS_API_TOKEN: "cf-token",
      ARBITRARY_SERVER_ENV: "leak",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/sim",
      USER: "sim",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      SSH_AGENT_PID: "123",
      LANG: "en_US.UTF-8",
      HTTP_PROXY: "http://proxy:8080",
      HTTPS_PROXY: "http://proxy:8080",
      NO_PROXY: "localhost",
      http_proxy: "http://proxy:8080",
      https_proxy: "http://proxy:8080",
      no_proxy: "localhost",
      SSL_CERT_FILE: "/etc/ssl/certs/ca.pem",
      SSL_CERT_DIR: "/etc/ssl/certs",
      GIT_SSL_CAINFO: "/etc/ssl/certs/git-ca.pem",
    });
  });

  it("never forwards server secrets from the process environment for git", () => {
    process.env.BETTER_AUTH_SECRET = "test-server-secret";
    process.env.ARBITRARY_SERVER_ENV = "leak";
    const env = buildGitEnv();
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(env.ARBITRARY_SERVER_ENV).toBeUndefined();
    expect(Object.values(env)).not.toContain("test-server-secret");
  });
});
