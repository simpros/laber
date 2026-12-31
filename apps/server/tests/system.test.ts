import "./setup";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from "bun:test";
import { app } from "../src/app";
import {
  getVersionStatus,
  pickLatestRelease,
  type VersionStatus,
} from "../src/routes/system/update-check";
import { getLaberVersion } from "../src/libs/version";
import packageJson from "../package.json";
import { ownerSession, req } from "./helpers";

const originalFetch = globalThis.fetch;
const originalVersion = process.env.LABER_VERSION;

let cookie: string;
let requests: Array<{ url: URL; authorization: string | null }>;
let tags: string[];
let respondTags: (init?: RequestInit) => Response | Promise<Response>;

beforeAll(async () => {
  cookie = (await ownerSession()).cookie;
});

beforeEach(() => {
  process.env.LABER_VERSION = "0.9.0";
  requests = [];
  tags = ["0.9.0", "latest", "0.10.0", "0.2.0"];
  respondTags = () => Response.json({ name: "simpros/laber", tags });
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    if (url.pathname === "/token") {
      return Response.json({ token: "anonymous" });
    }
    return respondTags(init);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
  if (originalVersion === undefined) delete process.env.LABER_VERSION;
  else process.env.LABER_VERSION = originalVersion;
});

async function getVersion(query = "") {
  const res = await app.handle(
    req(`/api/system/version${query}`, { headers: { cookie } })
  );
  return { status: res.status, body: (await res.json()) as VersionStatus };
}

describe("getLaberVersion", () => {
  it("prefers LABER_VERSION over the package version", () => {
    expect(getLaberVersion()).toBe("0.9.0");
    delete process.env.LABER_VERSION;
    expect(getLaberVersion()).toBe(packageJson.version);
  });
});

describe("pickLatestRelease", () => {
  it("orders by semver, not alphabetically", () => {
    expect(pickLatestRelease(["0.10.0", "0.9.0", "0.2.11"])).toBe(
      "0.10.0"
    );
  });

  it("ignores everything but strict release tags", () => {
    expect(
      pickLatestRelease(["latest", "v3.0.0", "2.0.0-rc.1", "2.0", "1.0.0"])
    ).toBe("1.0.0");
    expect(pickLatestRelease(["latest"])).toBeNull();
  });
});

describe("GET /api/system/version", () => {
  it("requires a session", async () => {
    const res = await app.handle(req("/api/system/version?refresh=1"));
    expect(res.status).toBe(401);
    expect(requests).toHaveLength(0);
  });

  it("reports an available update using an anonymous token", async () => {
    const { status, body } = await getVersion("?refresh=1");
    expect(status).toBe(200);
    expect(body).toEqual({
      current: "0.9.0",
      latest: "0.10.0",
      updateAvailable: true,
      checkedAt: expect.any(Number),
    });
    expect(requests.map(({ url }) => url.origin + url.pathname)).toEqual([
      "https://ghcr.io/token",
      "https://ghcr.io/v2/simpros/laber/tags/list",
    ]);
    expect(requests[0]!.url.searchParams.get("scope")).toBe(
      "repository:simpros/laber:pull"
    );
    expect(requests.map((r) => r.authorization)).toEqual([
      null,
      "Bearer anonymous",
    ]);
  });

  it.each(["0.10.0", "0.11.0"])(
    "reports no update when running %s",
    async (version) => {
      process.env.LABER_VERSION = version;
      const { body } = await getVersion("?refresh=1");
      expect(body).toMatchObject({
        current: version,
        latest: "0.10.0",
        updateAvailable: false,
      });
      expect(body.error).toBeUndefined();
    }
  );

  it("explains a running version it cannot compare", async () => {
    process.env.LABER_VERSION = "dev";
    const { status, body } = await getVersion("?refresh=1");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      current: "dev",
      latest: "0.10.0",
      updateAvailable: false,
      error: "The running version is not a release version",
    });
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    [
      "an error status",
      () => new Response("nope", { status: 503 }),
      "Registry responded with 503",
    ],
    [
      "a network error",
      () => Promise.reject(new TypeError("connect failed")),
      "Could not reach the registry",
    ],
    [
      "invalid JSON",
      () => new Response("<html>"),
      "Registry sent an unexpected response",
    ],
    [
      "an unexpected shape",
      () => Response.json({ tags: null }),
      "Registry sent an unexpected response",
    ],
    [
      "no release tags",
      () => Response.json({ tags: ["latest"] }),
      "No published release found",
    ],
  ])("survives %s from the registry", async (_name, respond, error) => {
    respondTags = respond;
    const { status, body } = await getVersion("?refresh=1");
    expect(status).toBe(200);
    expect(body).toEqual({
      current: "0.9.0",
      latest: null,
      updateAvailable: false,
      checkedAt: expect.any(Number),
      error,
    });
  });

  it("gives up on a registry that never answers", async () => {
    const createTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
      createTimeout(10)
    );
    try {
      respondTags = (init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      const { status, body } = await getVersion("?refresh=1");
      expect(timeout).toHaveBeenCalledWith(5_000);
      expect(status).toBe(200);
      expect(body).toMatchObject({
        latest: null,
        error: "Registry did not respond in time",
      });
    } finally {
      timeout.mockRestore();
    }
  });

  it("caches the registry result until it expires or is refreshed", async () => {
    const start = Date.now();
    setSystemTime(start);
    await getVersion("?refresh=1");
    expect(requests).toHaveLength(2);

    tags = ["0.12.0"];
    setSystemTime(start + 9 * 60_000);
    expect((await getVersion()).body).toMatchObject({
      latest: "0.10.0",
      checkedAt: start,
    });
    expect(requests).toHaveLength(2);

    expect((await getVersion("?refresh=1")).body.latest).toBe("0.12.0");
    expect(requests).toHaveLength(4);

    tags = ["0.13.0"];
    setSystemTime(start + 20 * 60_000);
    expect((await getVersion()).body.latest).toBe("0.13.0");
    expect(requests).toHaveLength(6);
  });

  it("caches failures as well", async () => {
    respondTags = () => new Response(null, { status: 500 });
    await getVersion("?refresh=1");
    expect((await getVersion()).body.latest).toBeNull();
    expect(requests).toHaveLength(2);
  });

  it("shares one check between concurrent requests", async () => {
    await Promise.all([
      getVersionStatus({ refresh: true }),
      getVersionStatus({ refresh: true }),
    ]);
    expect(requests).toHaveLength(2);
  });

  it("rejects an unknown refresh value", async () => {
    const { status } = await getVersion("?refresh=yes");
    expect(status).toBe(422);
    expect(requests).toHaveLength(0);
  });
});
