import "./setup";
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
} from "bun:test";
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { db, coreConfig, deploymentLogs } from "@laber/db";
import { and, eq } from "drizzle-orm";
import { app } from "../src/app";
import type {
  CoreConfigEntry,
  CoreKey,
} from "../src/routes/core/core-keys";
import { ownerSession, req, jsonReq } from "./helpers";
import { ActionFailedError } from "../src/libs/errors";
import type { ContainerInfo } from "../src/libs/types";
import { getCoreComposePath } from "../src/libs/core-identity";
import { dockerStub, resetDockerStub } from "./docker-stub";
import { parse } from "yaml";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

afterEach(async () => {
  resetDockerStub();
  await db.delete(coreConfig);
});

describe("GET /api/core", () => {
  it("returns the config map with hasValue masking", async () => {
    const res = await app.handle(
      req("/api/core", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      config: Record<CoreKey, CoreConfigEntry>;
      coreServices: unknown[];
      isConfigured: boolean;
    };
    expect(data.config.ROOT_DOMAIN).toBeDefined();
    expect(data.config.CF_DNS_API_TOKEN.isSecret).toBe(true);
    expect(Object.keys(data.config).sort()).toEqual([
      "ACME_EMAIL",
      "CF_DNS_API_TOKEN",
      "EXTRA_NETWORKS",
      "HTTP_TIMEOUT",
      "LOG_LEVEL",
      "POLLING_INTERVAL",
      "PROPAGATION_TIMEOUT",
      "ROOT_DOMAIN",
    ]);
    expect(Array.isArray(data.coreServices)).toBe(true);
    expect(typeof data.isConfigured).toBe("boolean");
  });
});

describe("PUT /api/core/config", () => {
  it("sets values, leaves null unchanged, clears empty strings", async () => {
    await db.delete(coreConfig);

    const save = await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        {
          ROOT_DOMAIN: "example.com",
          CF_DNS_API_TOKEN: "tok",
          ACME_EMAIL: null,
        },
        cookie
      )
    );
    expect(save.status).toBe(200);

    const get = (await (
      await app.handle(req("/api/core", { headers: { cookie } }))
    ).json()) as {
      config: Record<CoreKey, CoreConfigEntry>;
      isConfigured: boolean;
    };
    expect(get.config.ROOT_DOMAIN.value).toBe("example.com");
    expect(get.config.ROOT_DOMAIN.hasValue).toBe(true);
    expect(get.config.CF_DNS_API_TOKEN.value).toBe("");
    expect(get.config.CF_DNS_API_TOKEN.hasValue).toBe(true);
    expect(get.config.ACME_EMAIL.hasValue).toBe(false);
    expect(get.isConfigured).toBe(true);

    await app.handle(
      jsonReq("/api/core/config", "PUT", { ROOT_DOMAIN: null }, cookie)
    );
    const kept = (await (
      await app.handle(req("/api/core", { headers: { cookie } }))
    ).json()) as typeof get;
    expect(kept.config.ROOT_DOMAIN.value).toBe("example.com");

    await app.handle(
      jsonReq("/api/core/config", "PUT", { ROOT_DOMAIN: "" }, cookie)
    );
    const cleared = (await (
      await app.handle(req("/api/core", { headers: { cookie } }))
    ).json()) as typeof get;
    expect(cleared.config.ROOT_DOMAIN.hasValue).toBe(false);

    const bad = await app.handle(
      jsonReq("/api/core/config", "PUT", { NOPE: "x" }, cookie)
    );
    expect(bad.status).toBe(422);

    await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        { ROOT_DOMAIN: "example.com", CF_DNS_API_TOKEN: "tok" },
        cookie
      )
    );
  });

  it("rejects invalid ROOT_DOMAIN values and stores canonical hostnames", async () => {
    const bad = await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        { ROOT_DOMAIN: "evil`example.com", CF_DNS_API_TOKEN: "tok" },
        cookie
      )
    );
    expect(bad.status).toBe(400);

    const good = await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        { ROOT_DOMAIN: " Example.COM. ", CF_DNS_API_TOKEN: "tok" },
        cookie
      )
    );
    expect(good.status).toBe(200);

    const get = (await (
      await app.handle(req("/api/core", { headers: { cookie } }))
    ).json()) as {
      config: Record<CoreKey, CoreConfigEntry>;
    };
    expect(get.config.ROOT_DOMAIN.value).toBe("example.com");
  });
});

describe("PUT /api/core/config with EXTRA_NETWORKS", () => {
  it("stores the list trimmed, deduped and without main", async () => {
    await db.delete(coreConfig);

    const save = await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        {
          ROOT_DOMAIN: "example.com",
          CF_DNS_API_TOKEN: "tok",
          EXTRA_NETWORKS: " auth , monitor, auth, main ",
        },
        cookie
      )
    );
    expect(save.status).toBe(200);

    const get = (await (
      await app.handle(req("/api/core", { headers: { cookie } }))
    ).json()) as {
      config: Record<CoreKey, CoreConfigEntry>;
    };
    expect(get.config.EXTRA_NETWORKS.value).toBe("auth, monitor");
    expect(get.config.EXTRA_NETWORKS.hasValue).toBe(true);
  });

  it("rejects invalid network names", async () => {
    const res = await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        { EXTRA_NETWORKS: "auth net" },
        cookie
      )
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toContain("Invalid network name");
  });

  it("writes the extra networks into the deployed core compose", async () => {
    await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        {
          ROOT_DOMAIN: "example.com",
          CF_DNS_API_TOKEN: "tok",
          EXTRA_NETWORKS: "auth, monitor",
        },
        cookie
      )
    );

    const deploy = await app.handle(
      jsonReq("/api/core/deploy", "POST", {}, cookie)
    );
    expect(deploy.status).toBe(200);

    const live = parse(readFileSync(getCoreComposePath(), "utf-8"));
    expect(Object.keys(live.networks)).toEqual([
      "main",
      "auth",
      "monitor",
    ]);
    expect(live.services["reverse-proxy"].networks).toEqual([
      "main",
      "auth",
      "monitor",
    ]);
  });
});

describe("POST /api/core/deploy|stop|restart", () => {
  it("requires the mandatory config", async () => {
    await db.delete(coreConfig);
    const res = await app.handle(
      jsonReq("/api/core/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toContain("required");
  });

  it("deploys, stops and restarts with docker stubbed", async () => {
    await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        { ROOT_DOMAIN: "example.com", CF_DNS_API_TOKEN: "tok" },
        cookie
      )
    );
    dockerStub.runComposeCommand = async (
      _composePath,
      command,
      _projectName,
      _onOutput
    ) => ({
      output: command.includes("up") ? "core up" : "mocked",
    });

    const deploy = await app.handle(
      jsonReq("/api/core/deploy", "POST", {}, cookie)
    );
    expect(deploy.status).toBe(200);
    const deployBody = (await deploy.json()) as {
      output: string;
    };
    expect(deployBody.output).toContain("core up");

    const livePath = getCoreComposePath();
    expect(existsSync(livePath)).toBe(true);
    expect(readFileSync(livePath, "utf-8")).toContain("example.com");

    for (const action of ["stop", "restart"] as const) {
      const res = await app.handle(
        jsonReq(`/api/core/${action}`, "POST", {}, cookie)
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { output: string }).output).toBe(
        "mocked"
      );
    }
  });

  it("returns 500 when the core deploy command fails", async () => {
    await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        { ROOT_DOMAIN: "example.com", CF_DNS_API_TOKEN: "tok" },
        cookie
      )
    );
    dockerStub.runComposeCommand = async (
      _composePath,
      _command,
      _projectName,
      onOutput
    ) => {
      onOutput?.("core blew up");
      throw new ActionFailedError("Compose up -d failed for laber-core");
    };

    const res = await app.handle(
      jsonReq("/api/core/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toContain("Deploying Traefik failed");
    expect(body.detail).not.toContain("core blew up");

    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.isCore, true));
    expect(
      logs.some((l) => (l.output ?? "").includes("core blew up"))
    ).toBe(true);
  });
});

describe("POST /api/core/start|pull", () => {
  const COMPOSE = "services: {} # as deployed\n";
  let calls: Array<{
    composePath: string;
    command: string[];
    projectName?: string;
    env?: string;
  }> = [];

  const post = (action: "start" | "pull") =>
    app.handle(jsonReq(`/api/core/${action}`, "POST", {}, cookie));
  const configure = () =>
    app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        {
          ROOT_DOMAIN: "example.com",
          CF_DNS_API_TOKEN: "tok",
          HTTP_TIMEOUT: "60",
        },
        cookie
      )
    );
  const coreLogs = (action: string) =>
    db
      .select()
      .from(deploymentLogs)
      .where(
        and(
          eq(deploymentLogs.isCore, true),
          eq(deploymentLogs.action, action)
        )
      );

  beforeEach(async () => {
    calls = [];
    await db.delete(deploymentLogs);
    writeFileSync(getCoreComposePath(), COMPOSE);
    dockerStub.runComposeCommand = async (
      composePath,
      command,
      projectName
    ) => {
      const flag = command.indexOf("--env-file");
      calls.push({
        composePath,
        command,
        projectName,
        env:
          flag >= 0
            ? readFileSync(command[flag + 1]!, "utf-8")
            : undefined,
      });
      return { output: "compose ok" };
    };
  });

  it("starts from the existing compose file with the generated env", async () => {
    await configure();
    const before = statSync(getCoreComposePath()).mtimeMs;
    const res = await post("start");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { output: string }).output).toBe(
      "compose ok"
    );

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    const envPath = call.command[1]!;
    expect(call.composePath).toBe(getCoreComposePath());
    expect(call.projectName).toBe("laber-core");
    expect(call.command).toEqual(["--env-file", envPath, "up", "-d"]);
    expect(call.env?.split("\n")).toEqual([
      "CF_DNS_API_TOKEN=tok",
      "HTTP_TIMEOUT=60",
    ]);
    expect(existsSync(envPath)).toBe(false);
    expect(readFileSync(getCoreComposePath(), "utf-8")).toBe(COMPOSE);
    expect(statSync(getCoreComposePath()).mtimeMs).toBe(before);
    expect(await coreLogs("start")).toMatchObject([
      { status: "success", output: "compose ok" },
    ]);
  });

  it("ensures the deployed networks exist before starting", async () => {
    await configure();
    writeFileSync(
      getCoreComposePath(),
      "networks:\n  main: { external: true }\n  auth: { external: true }\n"
    );
    const events: string[] = [];
    dockerStub.ensureNetwork = async (networkName) => {
      events.push(networkName);
      return true;
    };
    dockerStub.runComposeCommand = async () => {
      events.push("up");
      return { output: "compose ok" };
    };
    expect((await post("start")).status).toBe(200);
    expect(events).toEqual(["main", "auth", "up"]);
  });

  it("logs a failed start and removes the env file", async () => {
    await configure();
    let envPath = "";
    dockerStub.runComposeCommand = async (_path, command) => {
      envPath = command[1]!;
      throw new ActionFailedError("port is already allocated");
    };
    const res = await post("start");
    expect(res.status).toBe(500);
    expect(((await res.json()) as { detail: string }).detail).toBe(
      "Starting Traefik failed"
    );
    expect(envPath).not.toBe("");
    expect(existsSync(envPath)).toBe(false);
    const [log] = await coreLogs("start");
    expect(log?.status).toBe("error");
    expect(log?.output).toContain("port is already allocated");
  });

  it("validates the config before starting", async () => {
    const res = await post("start");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail: string }).detail).toContain(
      "required"
    );
    expect(calls).toEqual([]);
  });

  it("pulls the core project image and logs it", async () => {
    const res = await post("pull");
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      {
        composePath: getCoreComposePath(),
        command: ["pull"],
        projectName: "laber-core",
        env: undefined,
      },
    ]);
    expect(await coreLogs("pull")).toMatchObject([{ status: "success" }]);
  });

  it("asks for a deploy when no compose file exists", async () => {
    await configure();
    rmSync(getCoreComposePath());
    for (const action of ["start", "pull"] as const) {
      const res = await post(action);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { detail: string }).detail).toContain(
        "Deploy Traefik first"
      );
    }
    expect(calls).toEqual([]);

    const hasComposeFile = async () => {
      const overview = await app.handle(
        req("/api/core", { headers: { cookie } })
      );
      return ((await overview.json()) as { hasComposeFile: boolean })
        .hasComposeFile;
    };
    expect(await hasComposeFile()).toBe(false);
    writeFileSync(getCoreComposePath(), COMPOSE);
    expect(await hasComposeFile()).toBe(true);
  });
});

describe("GET /api/core/logs", () => {
  const container = (
    id: string,
    name: string,
    state = "running",
    service = "reverse-proxy"
  ): ContainerInfo => ({
    id,
    name,
    image: "traefik:v3.8.2",
    state,
    status: "",
    ports: [],
    labels: { "com.docker.compose.service": service },
    networks: [],
    createdAt: new Date().toISOString(),
  });
  const old = container("old", "main-reverse-proxy-1");
  const laber = container("laber", "laber-reverse-proxy");
  const get = (query = "") =>
    app.handle(req(`/api/core/logs${query}`, { headers: { cookie } }));

  it("requires a session", async () => {
    const res = await app.handle(req("/api/core/logs"));
    expect(res.status).toBe(401);
  });

  it("returns a snapshot of the laber container across all projects", async () => {
    let label: string | undefined = "unset";
    dockerStub.listContainers = async (projectLabel) => {
      label = projectLabel;
      return [container("web", "web-1", "running", "web"), old, laber];
    };
    dockerStub.getContainerLogs = async ({ containerId, tail }) =>
      `${containerId}:${tail}`;
    const res = await get("?tail=50");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ logs: "laber:50" });
    expect(label).toBeUndefined();
    expect(await (await get()).json()).toEqual({ logs: "laber:100" });
  });

  it("uses a pre-laber Traefik when laber's own is not running", async () => {
    dockerStub.listContainers = async () => [
      container("laber", "laber-reverse-proxy", "exited"),
      old,
    ];
    dockerStub.getContainerLogs = async ({ containerId }) => containerId;
    expect(await (await get()).json()).toEqual({ logs: "old" });
  });

  it.each(["restarting", "exited"])(
    "serves snapshot and follow for a %s laber container",
    async (state) => {
      dockerStub.listContainers = async () => [
        container("web", "web-1", "running", "web"),
        container("old", "main-reverse-proxy-1", "exited"),
        container("laber", "laber-reverse-proxy", state),
      ];
      dockerStub.getContainerLogs = async ({ containerId }) => containerId;
      dockerStub.followContainerLogs = async ({ containerId }) =>
        new ReadableStream<string>({
          start(controller) {
            controller.enqueue(containerId);
            controller.close();
          },
        });

      const snapshot = await get();
      expect(snapshot.status).toBe(200);
      expect(await snapshot.json()).toEqual({ logs: "laber" });

      const follow = await get("?follow=true");
      expect(follow.status).toBe(200);
      // Resolves only because the response ends after the tail.
      expect(await follow.text()).toBe('data: "laber"\n\n');
    }
  );

  it("returns 404 for snapshot and follow without a Traefik container", async () => {
    dockerStub.listContainers = async () => [
      container("web", "web-1", "running", "web"),
    ];
    for (const query of ["", "?follow=true"]) {
      const res = await get(query);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({
        type: "NOT_FOUND",
        code: "NOT_FOUND",
        status: 404,
        detail: "No Traefik container found",
      });
    }
  });

  it("rejects duplicate query params", async () => {
    dockerStub.listContainers = async () => [laber];
    expect((await get("?tail=1&tail=2")).status).toBe(400);
  });

  it("streams JSON string frames and cancels the source on disconnect", async () => {
    let cancelled = false;
    dockerStub.listContainers = async () => [laber];
    dockerStub.followContainerLogs = async ({ containerId, tail }) => {
      expect({ containerId, tail }).toEqual({
        containerId: "laber",
        tail: 20,
      });
      return new ReadableStream<string>({
        start(controller) {
          controller.enqueue("line\n");
        },
        cancel() {
          cancelled = true;
        },
      });
    };
    const res = await get("?follow=true&tail=20");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe('data: "line\\n"\n\n');
    await reader.cancel();
    expect(cancelled).toBe(true);
  });
});
