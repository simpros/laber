import "../setup";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  fetchUpstreamDigest,
  parseImageRef,
} from "../../src/libs/registry";

const DIGEST = `sha256:${"a".repeat(64)}`;
const originalFetch = globalThis.fetch;
const originalConfig = process.env.DOCKER_CONFIG;
const configDir = mkdtempSync(join(tmpdir(), "laber-docker-config-"));

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalConfig === undefined) delete process.env.DOCKER_CONFIG;
  else process.env.DOCKER_CONFIG = originalConfig;
  rmSync(join(configDir, "config.json"), { force: true });
});

type Call = { url: string; method: string; authorization: string | null };

function stubFetch(respond: (call: Call) => Response): Call[] {
  process.env.DOCKER_CONFIG = configDir;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      method: init?.method ?? "GET",
      authorization: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return calls;
}

const resolve = (image: string) =>
  fetchUpstreamDigest(parseImageRef(image)!, new AbortController().signal);

const found = () =>
  new Response(null, { headers: { "docker-content-digest": DIGEST } });
const unauthorized = (challenge: string) =>
  new Response(null, {
    status: 401,
    headers: { "www-authenticate": challenge },
  });

describe("parseImageRef", () => {
  it.each([
    ["nginx", "docker.io", "library/nginx", "latest"],
    ["alpine/socat:1.8", "docker.io", "alpine/socat", "1.8"],
    ["docker.io/nginx:1", "docker.io", "library/nginx", "1"],
    ["index.docker.io/a/b:1", "docker.io", "a/b", "1"],
    ["ghcr.io/a/b_c/d:v1", "ghcr.io", "a/b_c/d", "v1"],
    ["localhost:5000/app", "localhost:5000", "app", "latest"],
  ])("reads %s", (image, registry, repository, tag) => {
    expect(parseImageRef(image)).toEqual({ registry, repository, tag });
  });

  it.each([
    "",
    "nginx:",
    ":1",
    "-v",
    "UPPER/case:1",
    "ghcr.io/a/../b:1",
    "a b:1",
    "nginx:1:2",
    `nginx@${DIGEST}`,
    `nginx:1@${DIGEST}`,
  ])("rejects %p", (image) => {
    expect(parseImageRef(image)).toBeNull();
  });
});

describe("fetchUpstreamDigest", () => {
  it("answers a token challenge anonymously", async () => {
    const calls = stubFetch(({ url, authorization }) => {
      if (url.startsWith("https://auth.example/")) {
        return Response.json({ token: "anon" });
      }
      return authorization
        ? found()
        : unauthorized(
            'Bearer realm="https://auth.example/t",service="s"'
          );
    });
    expect(await resolve("nginx:1")).toBe(DIGEST);
    const manifest =
      "https://registry-1.docker.io/v2/library/nginx/manifests/1";
    expect(calls).toEqual([
      { url: manifest, method: "HEAD", authorization: null },
      {
        url: "https://auth.example/t?service=s&scope=repository%3Alibrary%2Fnginx%3Apull",
        method: "GET",
        authorization: null,
      },
      { url: manifest, method: "HEAD", authorization: "Bearer anon" },
    ]);
  });

  it("uses docker config credentials only for their own registry", async () => {
    const calls = stubFetch(({ url, authorization }) => {
      if (url.includes("/token")) return Response.json({ token: "t" });
      return authorization
        ? found()
        : unauthorized(`Bearer realm="${new URL(url).origin}/token"`);
    });
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        auths: {
          "https://index.docker.io/v1/": { auth: "aHVi" },
          "ghcr.io": { auth: "Z2hjcg==" },
        },
      })
    );
    await resolve("nginx:1");
    await resolve("ghcr.io/a/b:1");
    await resolve("quay.io/a/b:1");
    expect(
      calls
        .filter(({ url }) => url.includes("/token"))
        .map(({ authorization }) => authorization)
    ).toEqual(["Basic aHVi", "Basic Z2hjcg==", null]);
  });

  it.each<[string, () => Response]>([
    ["404", () => new Response(null, { status: 404 })],
    ["429", () => new Response(null, { status: 429 })],
    ["403", () => new Response(null, { status: 403 })],
    ["basic auth without credentials", () => unauthorized("Basic")],
    [
      "a plain http token realm",
      () => unauthorized('Bearer realm="http://auth.example/t"'),
    ],
    ["a missing digest", () => new Response(null)],
    [
      "a malformed digest",
      () =>
        new Response(null, { headers: { "docker-content-digest": "x" } }),
    ],
  ])("throws on %s", async (_, respond) => {
    stubFetch(respond);
    await expect(resolve("nginx:1")).rejects.toThrow();
  });
});
