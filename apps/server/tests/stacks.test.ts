import "./setup";
import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  statSync,
  symlinkSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  db,
  repositories,
  stacks,
  stackEnvVars,
  stackSecrets,
  deploymentLogs,
  coreConfig,
} from "@laber/db";
import { eq } from "drizzle-orm";
import { app } from "../src/app";
import { ownerSession, req, jsonReq } from "./helpers";
import { getRepoDir } from "../src/libs/config";
import {
  getManagedSecretPath,
  getStackSecretsDir,
} from "../src/libs/stack-secret-files";
import { ActionFailedError } from "../src/libs/errors";
import { dockerStub, resetDockerStub } from "./docker-stub";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

afterEach(() => {
  resetDockerStub();
});

const BASIC_COMPOSE = [
  "services:",
  "  web:",
  "    image: nginx:latest",
  "    environment:",
  "      - FOO=${FOO}",
  "",
].join("\n");

const SECRET_COMPOSE = [
  "services:",
  "  web:",
  "    image: nginx:latest",
  "    environment:",
  "      - FOO=${FOO}",
  "    secrets:",
  "      - mysecret",
  "secrets:",
  "  mysecret:",
  "    file: ./mysecret.txt",
  "",
].join("\n");

async function seedStack(name: string, composeYaml: string) {
  const suffix = name.replace(/[^a-z0-9-]/gi, "");
  const [repo] = await db
    .insert(repositories)
    .values({
      name: `${suffix}-repo`,
      url: "https://example.com/x.git",
      branch: "main",
      stacksPath: "stacks",
    })
    .returning();
  const relativePath = join("stacks", suffix);
  const dir = join(getRepoDir(repo.id), relativePath);
  mkdirSync(dir, { recursive: true });
  const composePath = join(dir, "docker-compose.yaml");
  writeFileSync(composePath, composeYaml, "utf-8");
  const [stack] = await db
    .insert(stacks)
    .values({
      repositoryId: repo.id,
      name,
      relativePath,
      composeFile: "docker-compose.yaml",
    })
    .returning();
  return { repo, stack, composePath };
}

describe("GET /api/stacks", () => {
  it("lists stacks with repo info and env var counts", async () => {
    const { stack } = await seedStack("list-me", BASIC_COMPOSE);
    await db.insert(stackEnvVars).values([
      { stackId: stack.id, key: "A", value: "1", isSecret: false },
      { stackId: stack.id, key: "B", value: "2", isSecret: false },
    ]);

    const res = await app.handle(
      req("/api/stacks", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as Array<{
      name: string;
      repoName: string;
      envVarCount: number;
      createdAt: string;
      updatedAt: string;
    }>;
    const row = data.find((s) => s.name === "list-me");
    expect(row).toBeDefined();
    expect(row!.repoName).toBe("list-me-repo");
    expect(row!.envVarCount).toBe(2);
    expect(typeof row!.createdAt).toBe("string");
    expect(typeof row!.updatedAt).toBe("string");
  });
});

describe("GET /api/stacks/:name", () => {
  it("returns 404 for an unknown stack", async () => {
    const res = await app.handle(
      req("/api/stacks/no-such-stack", { headers: { cookie } })
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toBe("Stack not found");
  });

  it("masks secret values and reports hasValue only", async () => {
    const { stack } = await seedStack("secret-contract", SECRET_COMPOSE);
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "TOKEN",
      value: "hidden-value",
      isSecret: true,
    });
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "PLAIN",
      value: "visible",
      isSecret: false,
    });
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "file-secret-value",
    });

    const res = await app.handle(
      req("/api/stacks/secret-contract", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      stack: { createdAt: string; updatedAt: string };
      envVars: Array<{
        key: string;
        value: string;
        hasValue: boolean;
        createdAt: string;
      }>;
      secrets: Array<{ name: string; hasValue: boolean }>;
      detectedEnvVars: string[];
      composeRaw: string;
      services: Array<{ name: string }>;
    };
    const text = JSON.stringify(data);
    expect(text).not.toContain("hidden-value");
    expect(text).not.toContain("file-secret-value");

    const token = data.envVars.find((e) => e.key === "TOKEN")!;
    expect(token.value).toBe("");
    expect(token.hasValue).toBe(true);
    expect(typeof token.createdAt).toBe("string");
    expect(typeof data.stack.createdAt).toBe("string");
    expect(typeof data.stack.updatedAt).toBe("string");
    const plain = data.envVars.find((e) => e.key === "PLAIN")!;
    expect(plain.value).toBe("visible");
    const secret = data.secrets.find((s) => s.name === "mysecret")!;
    expect(secret.hasValue).toBe(true);
    expect(data.detectedEnvVars).toContain("FOO");
    expect(data.services.map((s) => s.name)).toContain("web");
    expect(data.composeRaw).toContain("nginx");
  });

  it("returns deployment logs with ISO string timestamps", async () => {
    const { stack } = await seedStack("wire-log-detail", BASIC_COMPOSE);
    await db.insert(deploymentLogs).values({
      stackId: stack.id,
      action: "deploy",
      status: "success",
      output: "ok",
    });

    const res = await app.handle(
      req("/api/stacks/wire-log-detail", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      logs: Array<{ createdAt: string }>;
    };
    expect(data.logs.length).toBeGreaterThan(0);
    expect(typeof data.logs[0].createdAt).toBe("string");
  });

  it("detects variables referenced outside environment in stack detail", async () => {
    const compose = [
      "services:",
      "  prowlarr:",
      "    image: lscr.io/linuxserver/prowlarr:latest",
      "    environment:",
      "      - PUID=${PUID}",
      "    labels:",
      '      - "traefik.http.routers.prowlarr.rule=Host(`prowlarr.${ROOT_DOMAIN}`)"',
      "  sabnzbd:",
      "    image: lscr.io/linuxserver/sabnzbd:latest",
      "    hostname: sabnzbd.${ROOT_DOMAIN}",
      "    command:",
      "      - sh",
      "      - -c",
      "      - echo $STARTUP_FLAG",
      "",
    ].join("\n");
    await seedStack("doc-wide-env-vars", compose);

    const res = await app.handle(
      req("/api/stacks/doc-wide-env-vars", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      detectedEnvVars: string[];
      services: Array<{ name: string; envVars: string[] }>;
    };
    expect(data.detectedEnvVars).toContain("PUID");
    expect(data.detectedEnvVars).toContain("ROOT_DOMAIN");
    expect(data.detectedEnvVars).toContain("STARTUP_FLAG");
    const prowlarr = data.services.find((s) => s.name === "prowlarr")!;
    expect(prowlarr.envVars).toContain("PUID");
    expect(prowlarr.envVars).toContain("ROOT_DOMAIN");
    const sabnzbd = data.services.find((s) => s.name === "sabnzbd")!;
    expect(sabnzbd.envVars).toContain("ROOT_DOMAIN");
    expect(sabnzbd.envVars).toContain("STARTUP_FLAG");
  });

  it("returns 400 when the compose file is present but invalid", async () => {
    const { composePath } = await seedStack(
      "invalid-compose-detail",
      BASIC_COMPOSE
    );
    writeFileSync(composePath, "{unclosed: [", "utf-8");

    const res = await app.handle(
      req("/api/stacks/invalid-compose-detail", { headers: { cookie } })
    );
    expect(res.status).toBe(400);
  });

  it("resolves the traefik route host from ROOT_DOMAIN when configured", async () => {
    const TRAEFIK_COMPOSE = [
      "services:",
      "  grafana:",
      "    image: grafana/grafana:latest",
      "    labels:",
      "      - traefik.http.routers.grafana.rule=Host(`grafana.${ROOT_DOMAIN}`)",
      "      - traefik.http.services.grafana.loadbalancer.server.port=3000",
      "",
    ].join("\n");
    await seedStack("route-label", TRAEFIK_COMPOSE);
    await db.delete(coreConfig);

    const readHost = async () => {
      const res = await app.handle(
        req("/api/stacks/route-label", { headers: { cookie } })
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        services: Array<{
          traefikRoute?: { host: string; port: number };
        }>;
      };
      return data.services[0].traefikRoute;
    };

    expect((await readHost())!.host).toBe("grafana.");
    await db.insert(coreConfig).values({
      key: "ROOT_DOMAIN",
      value: "example.com",
      isSecret: false,
    });
    try {
      const route = await readHost();
      expect(route!.host).toBe("grafana.example.com");
      expect(route!.port).toBe(3000);
    } finally {
      await db.delete(coreConfig);
    }
  });

  it("substitutes compose interpolation rules for route hosts and stack env", async () => {
    const INTERPOLATION_COMPOSE = [
      "services:",
      "  bare:",
      "    image: nginx:latest",
      "    labels:",
      "      - traefik.http.routers.bare.rule=Host(`bare.$ROOT_DOMAIN`)",
      "  fallback:",
      "    image: nginx:latest",
      "    labels:",
      "      - traefik.http.routers.fallback.rule=Host(`fallback.${ROOT_DOMAIN:-fallback.test}`)",
      "  stackenv:",
      "    image: nginx:latest",
      "    labels:",
      "      - traefik.http.routers.stackenv.rule=Host(`${STACK_HOST}`)",
      "",
    ].join("\n");
    const { stack } = await seedStack(
      "route-interpolation",
      INTERPOLATION_COMPOSE
    );
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "STACK_HOST",
      value: "custom.example.test",
      isSecret: false,
    });
    await db.delete(coreConfig);
    await db.insert(coreConfig).values({
      key: "ROOT_DOMAIN",
      value: "example.com",
      isSecret: false,
    });
    try {
      const res = await app.handle(
        req("/api/stacks/route-interpolation", { headers: { cookie } })
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        services: Array<{
          name: string;
          traefikRoute?: { host: string };
        }>;
      };
      const hosts = Object.fromEntries(
        data.services.map((svc) => [svc.name, svc.traefikRoute?.host])
      );
      expect(hosts.bare).toBe("bare.example.com");
      expect(hosts.fallback).toBe("fallback.example.com");
      expect(hosts.stackenv).toBe("custom.example.test");
    } finally {
      await db.delete(coreConfig);
    }
  });

  it("keeps stack detail loadable when a route host uses required syntax", async () => {
    const REQUIRED_COMPOSE = [
      "services:",
      "  app:",
      "    image: nginx:latest",
      "    labels:",
      "      - traefik.http.routers.app.rule=Host(`app.${DOMAIN:?set DOMAIN}`)",
      "  raw:",
      "    image: nginx:latest",
      "    labels:",
      "      - traefik.http.routers.raw.rule=Host(`raw.${DOMAIN?set DOMAIN}`)",
      "",
    ].join("\n");
    await seedStack("route-required-missing", REQUIRED_COMPOSE);

    const res = await app.handle(
      req("/api/stacks/route-required-missing", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      services: Array<{
        name: string;
        traefikRoute?: { host: string };
      }>;
    };
    const hosts = Object.fromEntries(
      data.services.map((svc) => [svc.name, svc.traefikRoute?.host])
    );
    expect(hosts.app).toBe("app.");
    expect(hosts.raw).toBe("raw.");
  });

  it("returns empty compose sections when the compose file is missing", async () => {
    const { composePath } = await seedStack(
      "missing-compose-detail",
      BASIC_COMPOSE
    );
    rmSync(composePath);

    const res = await app.handle(
      req("/api/stacks/missing-compose-detail", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      composeRaw: string;
      services: unknown[];
    };
    expect(data.composeRaw).toBe("");
    expect(data.services).toEqual([]);
  });
});

describe("POST /api/stacks/:name/deploy", () => {
  it("deploys end to end with managed secret files outside the clone", async () => {
    const { stack, composePath } = await seedStack(
      "deploy-me",
      SECRET_COMPOSE
    );
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "FOO",
      value: "bar",
      isSecret: false,
    });
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    let snapshotContent = "";
    const commands: string[][] = [];
    dockerStub.runComposeCommand = async (
      composePathArg,
      command,
      projectName,
      onOutput
    ) => {
      snapshotContent = readFileSync(composePathArg, "utf-8");
      commands.push(command.slice(2));
      const envFlag = command.indexOf("--env-file");
      expect(envFlag).toBeGreaterThanOrEqual(0);
      const envContent = readFileSync(command[envFlag + 1], "utf-8");
      expect(envContent).toContain("FOO=bar");
      expect(projectName).toBe("deploy-me");
      expect(snapshotContent).toContain(managedPath);
      if (command.includes("pull")) {
        expect(existsSync(managedPath)).toBe(false);
        return { output: "pulled\n" };
      }
      expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
      onOutput?.("deploying...\n");
      return { output: "deployed\n" };
    };

    const res = await app.handle(
      jsonReq("/api/stacks/deploy-me/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      output: string;
    };
    expect(commands).toEqual([
      ["pull", "--ignore-buildable"],
      ["up", "-d"],
    ]);
    expect(body.output).toBe("pulled\ndeployed\n");

    const [updated] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(updated.status).toBe("deployed");

    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(logs.some((l) => l.action === "deploy")).toBe(true);

    const cloneSecretPath = join(composePath, "..", "mysecret.txt");
    expect(existsSync(cloneSecretPath)).toBe(false);
    expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
    expect(statSync(managedPath).mode & 0o777).toBe(0o644);
    expect(statSync(getStackSecretsDir(stack.id)).mode & 0o777).toBe(
      0o700
    );
    expect(managedPath.startsWith(getRepoDir(stack.repositoryId))).toBe(
      false
    );
    expect(snapshotContent).toContain(managedPath);
    expect(readFileSync(composePath, "utf-8")).toContain("./mysecret.txt");
  });

  it("resolves managed secrets on a second deploy of the same stack", async () => {
    const { stack } = await seedStack("redeploy-secret", SECRET_COMPOSE);
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    const snapshots: string[] = [];
    dockerStub.runComposeCommand = async (composePathArg, command) => {
      if (command.includes("pull")) return { output: "pulled\n" };
      snapshots.push(readFileSync(composePathArg, "utf-8"));
      expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
      return { output: "deployed\n" };
    };

    for (let i = 0; i < 2; i++) {
      const res = await app.handle(
        jsonReq("/api/stacks/redeploy-secret/deploy", "POST", {}, cookie)
      );
      expect(res.status).toBe(200);
    }
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toContain(managedPath);
    expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
  });

  it("restart uses a rewritten snapshot pointing at managed secrets", async () => {
    const { stack } = await seedStack("restart-secret", SECRET_COMPOSE);
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    const res = await app.handle(
      jsonReq("/api/stacks/restart-secret/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(200);
    expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");

    let restartComposePath = "";
    dockerStub.runComposeCommand = async (composePathArg) => {
      restartComposePath = composePathArg;
      expect(readFileSync(composePathArg, "utf-8")).toContain(managedPath);
      return { output: "restarted\n" };
    };
    const restartRes = await app.handle(
      jsonReq("/api/stacks/restart-secret/restart", "POST", {}, cookie)
    );
    expect(restartRes.status).toBe(200);
    expect(restartComposePath).not.toBe(
      join(
        getRepoDir(stack.repositoryId),
        stack.relativePath,
        stack.composeFile
      )
    );
    expect(existsSync(restartComposePath)).toBe(false);
  });

  it("materialises managed secrets on restart when only the stored value exists", async () => {
    const { stack } = await seedStack(
      "restart-legacy-secret",
      SECRET_COMPOSE
    );
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    expect(existsSync(managedPath)).toBe(false);

    let restartComposePath = "";
    dockerStub.runComposeCommand = async (composePathArg) => {
      restartComposePath = composePathArg;
      expect(readFileSync(composePathArg, "utf-8")).toContain(managedPath);
      return { output: "restarted\n" };
    };
    const restartRes = await app.handle(
      jsonReq(
        "/api/stacks/restart-legacy-secret/restart",
        "POST",
        {},
        cookie
      )
    );
    expect(restartRes.status).toBe(200);
    expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
    expect(statSync(managedPath).mode & 0o777).toBe(0o644);
    expect(existsSync(restartComposePath)).toBe(false);
  });

  it("falls back to the legacy clone secret path when no managed copy exists", async () => {
    const { stack, composePath } = await seedStack(
      "restart-fallback-secret",
      SECRET_COMPOSE
    );
    const legacyPath = join(composePath, "..", "mysecret.txt");
    writeFileSync(legacyPath, "LEGACY", "utf-8");
    expect(existsSync(getManagedSecretPath(stack.id, "mysecret"))).toBe(
      false
    );

    let snapshot = "";
    dockerStub.runComposeCommand = async (composePathArg) => {
      snapshot = readFileSync(composePathArg, "utf-8");
      return { output: "restarted\n" };
    };
    const res = await app.handle(
      jsonReq(
        "/api/stacks/restart-fallback-secret/restart",
        "POST",
        {},
        cookie
      )
    );
    expect(res.status).toBe(200);
    expect(snapshot).toContain(legacyPath);
    expect(readFileSync(legacyPath, "utf-8")).toBe("LEGACY");
  });

  it("removes a legacy clone secret file after a successful deploy", async () => {
    const { stack, composePath } = await seedStack(
      "legacy-deploy-secret",
      SECRET_COMPOSE
    );
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const repoDir = getRepoDir(stack.repositoryId);
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync(
      "git",
      ["add", "stacks/legacy-deploy-secret/docker-compose.yaml"],
      { cwd: repoDir }
    );
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "init",
      ],
      { cwd: repoDir }
    );
    const legacyPath = join(composePath, "..", "mysecret.txt");
    writeFileSync(legacyPath, "OLD", "utf-8");

    const res = await app.handle(
      jsonReq(
        "/api/stacks/legacy-deploy-secret/deploy",
        "POST",
        {},
        cookie
      )
    );
    expect(res.status).toBe(200);
    expect(existsSync(legacyPath)).toBe(false);
    expect(
      readFileSync(getManagedSecretPath(stack.id, "mysecret"), "utf-8")
    ).toBe("s3cr3t");
  });

  it("injects ROOT_DOMAIN into the deploy env and lets stack env override it", async () => {
    const ROOT_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    labels:",
      "      - traefik.http.routers.web.rule=Host(`web.${ROOT_DOMAIN}`)",
      "",
    ].join("\n");
    const { stack } = await seedStack("deploy-root-domain", ROOT_COMPOSE);
    await db.delete(coreConfig);
    await db.insert(coreConfig).values({
      key: "ROOT_DOMAIN",
      value: "example.com",
      isSecret: false,
    });
    const envContents: string[] = [];
    dockerStub.runComposeCommand = async (_composePath, command) => {
      const flag = command.indexOf("--env-file");
      envContents.push(readFileSync(command[flag + 1]!, "utf-8"));
      return { output: "deployed\n" };
    };
    try {
      const res = await app.handle(
        jsonReq(
          "/api/stacks/deploy-root-domain/deploy",
          "POST",
          {},
          cookie
        )
      );
      expect(res.status).toBe(200);
      // One env file for the pull and one for up.
      expect(envContents).toEqual([
        "ROOT_DOMAIN=example.com",
        "ROOT_DOMAIN=example.com",
      ]);
      envContents.length = 0;

      await db.insert(stackEnvVars).values({
        stackId: stack.id,
        key: "ROOT_DOMAIN",
        value: "override.example.com",
        isSecret: false,
      });
      const overrideRes = await app.handle(
        jsonReq(
          "/api/stacks/deploy-root-domain/deploy",
          "POST",
          {},
          cookie
        )
      );
      expect(overrideRes.status).toBe(200);
      expect(envContents).toEqual([
        "ROOT_DOMAIN=override.example.com",
        "ROOT_DOMAIN=override.example.com",
      ]);
    } finally {
      await db.delete(coreConfig);
    }
  });

  it("skips images that are built from the repository when pulling", async () => {
    await seedStack(
      "deploy-buildable",
      "services:\n  web:\n    image: local/web:1\n    build: .\n  db:\n    image: postgres:17\n"
    );
    const commands: string[][] = [];
    dockerStub.runComposeCommand = async (_composePath, command) => {
      commands.push(command);
      return { output: "ok\n" };
    };
    const res = await app.handle(
      jsonReq("/api/stacks/deploy-buildable/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(200);
    expect(commands).toEqual([
      ["pull", "--ignore-buildable"],
      ["up", "-d"],
    ]);
  });

  it("pulls no image that another service builds, also through a merge key", async () => {
    await seedStack(
      "deploy-shared-image",
      [
        "x-app: &app",
        "  build: .",
        "  image: local/app:1",
        "services:",
        "  web:",
        "    <<: *app",
        "  worker:",
        "    image: local/app:1",
        "  db:",
        "    image: postgres:17",
        "",
      ].join("\n")
    );
    const commands: string[][] = [];
    dockerStub.runComposeCommand = async (_composePath, command) => {
      commands.push(command);
      return { output: "ok\n" };
    };
    const res = await app.handle(
      jsonReq("/api/stacks/deploy-shared-image/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(200);
    expect(commands).toEqual([
      ["pull", "--ignore-buildable", "web", "db"],
      ["up", "-d"],
    ]);
  });

  it("returns 400 when secret values are missing", async () => {
    await seedStack("missing-secret", SECRET_COMPOSE);
    const res = await app.handle(
      jsonReq("/api/stacks/missing-secret/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toContain(
      "missing values for secret(s): mysecret"
    );
  });

  it("returns 400 when the compose file is broken", async () => {
    const { composePath } = await seedStack(
      "broken-compose",
      BASIC_COMPOSE
    );
    writeFileSync(composePath, "{unclosed: [", "utf-8");
    const res = await app.handle(
      jsonReq("/api/stacks/broken-compose/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toContain("failed to parse compose file");
  });

  it("returns 404 for an unknown stack", async () => {
    const res = await app.handle(
      jsonReq("/api/stacks/no-such-stack/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(404);
  });

  it("returns 500 when the deploy command fails", async () => {
    const { stack } = await seedStack("failed-deploy", BASIC_COMPOSE);
    dockerStub.runComposeCommand = async (
      _composePath,
      _command,
      _projectName,
      onOutput
    ) => {
      onOutput?.("boom");
      throw new ActionFailedError(
        "Compose up -d failed for failed-deploy"
      );
    };

    const res = await app.handle(
      jsonReq("/api/stacks/failed-deploy/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toContain("Deploying failed-deploy failed");
    expect(body.detail).not.toContain("boom");

    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(logs.some((l) => (l.output ?? "").includes("boom"))).toBe(true);
  });

  it("marks the stack error when the deploy command fails", async () => {
    const { stack } = await seedStack(
      "failed-deploy-status",
      BASIC_COMPOSE
    );
    dockerStub.runComposeCommand = async () => {
      throw new ActionFailedError("Compose up -d failed");
    };

    const res = await app.handle(
      jsonReq(
        "/api/stacks/failed-deploy-status/deploy",
        "POST",
        {},
        cookie
      )
    );
    expect(res.status).toBe(500);

    const [updated] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(updated.status).toBe("error");
  });

  it("fails the deploy when Traefik attach fails", async () => {
    const NETWORK_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "networks:",
      "  frontend:",
      "    name: traefik-net",
      "    external: true",
      "",
    ].join("\n");
    const { stack } = await seedStack("traefik-deploy", NETWORK_COMPOSE);
    dockerStub.runComposeCommand = async () => ({ output: "up\n" });
    dockerStub.connectTraefikToNetwork = async () => {
      throw new Error("network traefik-net not found");
    };
    const downCalls: string[] = [];
    dockerStub.downProject = async (options) => {
      downCalls.push(options.projectName);
      return { output: "down\n" };
    };

    const res = await app.handle(
      jsonReq("/api/stacks/traefik-deploy/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(500);
    expect(downCalls).toEqual(["traefik-deploy"]);

    const [updated] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(updated.status).toBe("error");

    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(
      logs.some((l) => (l.output ?? "").includes("traefik-net"))
    ).toBe(true);
  });

  it("removes written secret files when the deploy fails", async () => {
    const { stack, composePath } = await seedStack(
      "failed-secret-deploy",
      SECRET_COMPOSE
    );
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "FOO",
      value: "bar",
      isSecret: false,
    });
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });

    dockerStub.runComposeCommand = async (
      _composePath,
      _command,
      _projectName,
      _onOutput
    ) => {
      throw new ActionFailedError("Compose up -d failed");
    };

    const res = await app.handle(
      jsonReq(
        "/api/stacks/failed-secret-deploy/deploy",
        "POST",
        {},
        cookie
      )
    );
    expect(res.status).toBe(500);

    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    expect(existsSync(join(composePath, "..", "mysecret.txt"))).toBe(
      false
    );
    expect(existsSync(managedPath)).toBe(false);
    expect(existsSync(getStackSecretsDir(stack.id))).toBe(false);
  });

  it("rejects absolute secret paths outside allowed roots", async () => {
    const outsideDir = mkdtempSync(
      join(tmpdir(), "laber-outside-secret-")
    );
    try {
      const sentinel = join(outsideDir, "sentinel.txt");
      writeFileSync(sentinel, "ORIGINAL", "utf-8");
      const compose = [
        "services:",
        "  web:",
        "    image: nginx:latest",
        "    secrets:",
        "      - mysecret",
        "secrets:",
        "  mysecret:",
        `    file: ${sentinel}`,
        "",
      ].join("\n");
      const { stack } = await seedStack("absolute-escape-secret", compose);
      await db.insert(stackSecrets).values({
        stackId: stack.id,
        name: "mysecret",
        value: "OVERWRITE",
      });

      const res = await app.handle(
        jsonReq(
          "/api/stacks/absolute-escape-secret/deploy",
          "POST",
          {},
          cookie
        )
      );
      expect(res.status).toBe(400);
      expect(readFileSync(sentinel, "utf-8")).toBe("ORIGINAL");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("rejects relative secret paths that escape the stack directory", async () => {
    const compose = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - mysecret",
      "secrets:",
      "  mysecret:",
      "    file: ../../escaped.txt",
      "",
    ].join("\n");
    const { stack } = await seedStack("relative-escape-secret", compose);
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });

    const res = await app.handle(
      jsonReq(
        "/api/stacks/relative-escape-secret/deploy",
        "POST",
        {},
        cookie
      )
    );
    expect(res.status).toBe(400);
  });

  it("rejects secret paths that escape via symlink", async () => {
    const outsideDir = mkdtempSync(
      join(tmpdir(), "laber-symlink-secret-")
    );
    try {
      const sentinel = join(outsideDir, "sentinel.txt");
      writeFileSync(sentinel, "ORIGINAL", "utf-8");
      const compose = [
        "services:",
        "  web:",
        "    image: nginx:latest",
        "    secrets:",
        "      - mysecret",
        "secrets:",
        "  mysecret:",
        "    file: ./leak.txt",
        "",
      ].join("\n");
      const { stack, composePath } = await seedStack(
        "symlink-escape-secret",
        compose
      );
      symlinkSync(sentinel, join(composePath, "..", "leak.txt"));
      await db.insert(stackSecrets).values({
        stackId: stack.id,
        name: "mysecret",
        value: "OVERWRITE",
      });

      const res = await app.handle(
        jsonReq(
          "/api/stacks/symlink-escape-secret/deploy",
          "POST",
          {},
          cookie
        )
      );
      expect(res.status).toBe(400);
      expect(readFileSync(sentinel, "utf-8")).toBe("ORIGINAL");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("accepts secret paths inside a configured allowed root", async () => {
    const allowedRoot = mkdtempSync(join(tmpdir(), "laber-homelab-"));
    const previous = process.env.SECRET_FILE_ROOTS;
    try {
      process.env.SECRET_FILE_ROOTS = allowedRoot;
      const secretPath = join(
        allowedRoot,
        "grafana",
        "admin-password.txt"
      );
      const compose = [
        "services:",
        "  web:",
        "    image: nginx:latest",
        "    secrets:",
        "      - admin_password",
        "secrets:",
        "  admin_password:",
        `    file: ${secretPath}`,
        "",
      ].join("\n");
      const { stack } = await seedStack("homelab-secret-root", compose);
      await db.insert(stackSecrets).values({
        stackId: stack.id,
        name: "admin_password",
        value: "homelab-secret",
      });

      const managedPath = getManagedSecretPath(stack.id, "admin_password");
      const res = await app.handle(
        jsonReq(
          "/api/stacks/homelab-secret-root/deploy",
          "POST",
          {},
          cookie
        )
      );
      expect(res.status).toBe(200);
      expect(readFileSync(managedPath, "utf-8")).toBe("homelab-secret");
      expect(existsSync(secretPath)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SECRET_FILE_ROOTS;
      else process.env.SECRET_FILE_ROOTS = previous;
      rmSync(allowedRoot, { recursive: true, force: true });
    }
  });

  it("removes only newly created secret files when the deploy fails", async () => {
    const TWO_SECRET_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - existing_secret",
      "      - new_secret",
      "secrets:",
      "  existing_secret:",
      "    file: ./existing.txt",
      "  new_secret:",
      "    file: ./new.txt",
      "",
    ].join("\n");
    const { stack, composePath } = await seedStack(
      "partial-secret-cleanup",
      TWO_SECRET_COMPOSE
    );
    await db.insert(stackSecrets).values([
      { stackId: stack.id, name: "existing_secret", value: "updated" },
      { stackId: stack.id, name: "new_secret", value: "fresh" },
    ]);
    const existingPath = getManagedSecretPath(stack.id, "existing_secret");
    const newPath = getManagedSecretPath(stack.id, "new_secret");
    mkdirSync(getStackSecretsDir(stack.id), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(existingPath, "PRE-EXISTING", "utf-8");
    dockerStub.runComposeCommand = async () => {
      throw new ActionFailedError("Compose up -d failed");
    };

    const res = await app.handle(
      jsonReq(
        "/api/stacks/partial-secret-cleanup/deploy",
        "POST",
        {},
        cookie
      )
    );
    expect(res.status).toBe(500);
    expect(readFileSync(existingPath, "utf-8")).toBe("PRE-EXISTING");
    expect(existsSync(newPath)).toBe(false);
    expect(existsSync(join(composePath, "..", "existing.txt"))).toBe(
      false
    );
    expect(existsSync(join(composePath, "..", "new.txt"))).toBe(false);
  });

  it("does not write secrets that no service references", async () => {
    const UNUSED_SECRET_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "secrets:",
      "  unused_secret:",
      "    file: ./unused.txt",
      "",
    ].join("\n");
    const { stack, composePath } = await seedStack(
      "unused-secret-skip",
      UNUSED_SECRET_COMPOSE
    );
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "unused_secret",
      value: "unused",
    });

    const res = await app.handle(
      jsonReq("/api/stacks/unused-secret-skip/deploy", "POST", {}, cookie)
    );
    expect(res.status).toBe(200);
    expect(existsSync(join(composePath, "..", "unused.txt"))).toBe(false);
    expect(
      existsSync(getManagedSecretPath(stack.id, "unused_secret"))
    ).toBe(false);
  });

  it("wipes secrets and brings the project down when Traefik attach fails", async () => {
    const NETWORK_SECRET_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - mysecret",
      "    networks:",
      "      - frontend",
      "secrets:",
      "  mysecret:",
      "    file: ./mysecret.txt",
      "networks:",
      "  frontend:",
      "    name: traefik-net",
      "    external: true",
      "",
    ].join("\n");
    const { composePath } = await seedStack(
      "traefik-secret-deploy",
      NETWORK_SECRET_COMPOSE
    );
    const [row] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.name, "traefik-secret-deploy"));
    await db.insert(stackSecrets).values({
      stackId: row.id,
      name: "mysecret",
      value: "s3cr3t",
    });

    dockerStub.runComposeCommand = async () => ({ output: "up\n" });
    dockerStub.connectTraefikToNetwork = async () => {
      throw new Error("network traefik-net not found");
    };
    const downCalls: string[] = [];
    dockerStub.downProject = async (options) => {
      downCalls.push(options.projectName);
      return { output: "down\n" };
    };

    const res = await app.handle(
      jsonReq(
        "/api/stacks/traefik-secret-deploy/deploy",
        "POST",
        {},
        cookie
      )
    );
    expect(res.status).toBe(500);
    expect(existsSync(join(composePath, "..", "mysecret.txt"))).toBe(
      false
    );
    expect(existsSync(getManagedSecretPath(row.id, "mysecret"))).toBe(
      false
    );
    expect(downCalls).toEqual(["traefik-secret-deploy"]);
  });

  it("rejects a duplicate stack name", async () => {
    const { repo } = await seedStack("dupe-name", BASIC_COMPOSE);
    expect(() =>
      db
        .insert(stacks)
        .values({
          repositoryId: repo.id,
          name: "dupe-name",
          relativePath: join("stacks", "other"),
          composeFile: "docker-compose.yaml",
        })
        .run()
    ).toThrow();
  });
});

describe("POST /api/stacks/:name/stop|restart|pull", () => {
  it("stops with a snapshot pointing migrated secrets at managed paths", async () => {
    const { stack, composePath } = await seedStack(
      "stop-migrated-secret",
      SECRET_COMPOSE
    );
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    mkdirSync(getStackSecretsDir(stack.id), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(managedPath, "s3cr3t", {
      mode: 0o600,
      encoding: "utf-8",
    });
    const legacyPath = join(composePath, "..", "mysecret.txt");
    expect(existsSync(legacyPath)).toBe(false);

    let stopComposePath = "";
    let snapshotContent = "";
    dockerStub.downProject = async (options) => {
      stopComposePath = options.composePath ?? "";
      snapshotContent = readFileSync(stopComposePath, "utf-8");
      return { output: "stopped" };
    };

    const res = await app.handle(
      jsonReq("/api/stacks/stop-migrated-secret/stop", "POST", {}, cookie)
    );
    expect(res.status).toBe(200);
    expect(stopComposePath).not.toBe(composePath);
    expect(snapshotContent).toContain(managedPath);
    expect(existsSync(stopComposePath)).toBe(false);
    expect(readFileSync(composePath, "utf-8")).toContain("./mysecret.txt");
  });

  it("stops a stack and marks it stopped", async () => {
    const { stack } = await seedStack("stop-me", BASIC_COMPOSE);
    await db
      .update(stacks)
      .set({ status: "deployed" })
      .where(eq(stacks.id, stack.id));
    dockerStub.downProject = async () => ({
      output: "stopped",
    });

    const res = await app.handle(
      jsonReq("/api/stacks/stop-me/stop", "POST", {}, cookie)
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { output: string }).output).toBe(
      "stopped"
    );
    const [updated] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(updated.status).toBe("stopped");
  });

  it("returns 500 when stopping fails", async () => {
    const { stack } = await seedStack("unstoppable", BASIC_COMPOSE);
    dockerStub.downProject = async (options) => {
      options.onOutput?.("down blew up");
      throw new ActionFailedError("Cannot bring down unstoppable");
    };

    const res = await app.handle(
      jsonReq("/api/stacks/unstoppable/stop", "POST", {}, cookie)
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toContain("Stopping unstoppable failed");
    expect(body.detail).not.toContain("down blew up");

    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(
      logs.some((l) => (l.output ?? "").includes("down blew up"))
    ).toBe(true);

    const [updated] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(updated.status).toBe("error");
  });

  it("leaves a deployed stack deployed when pull fails", async () => {
    const { stack } = await seedStack("failed-pull", BASIC_COMPOSE);
    await db
      .update(stacks)
      .set({ status: "deployed" })
      .where(eq(stacks.id, stack.id));
    dockerStub.runComposeCommand = async () => {
      throw new ActionFailedError("Compose pull failed");
    };

    const res = await app.handle(
      jsonReq("/api/stacks/failed-pull/pull", "POST", {}, cookie)
    );
    expect(res.status).toBe(500);

    const [updated] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(updated.status).toBe("deployed");

    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(logs.some((l) => l.action === "pull")).toBe(true);
  });

  it("leaves status alone when restart fails", async () => {
    const { stack } = await seedStack("failed-restart", BASIC_COMPOSE);
    await db
      .update(stacks)
      .set({ status: "stopped" })
      .where(eq(stacks.id, stack.id));
    dockerStub.runComposeCommand = async () => {
      throw new ActionFailedError("Compose restart failed");
    };

    const res = await app.handle(
      jsonReq("/api/stacks/failed-restart/restart", "POST", {}, cookie)
    );
    expect(res.status).toBe(500);

    const [updated] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(updated.status).toBe("stopped");

    const restartLogs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(restartLogs.some((l) => l.action === "restart")).toBe(true);
  });

  it("restarts and pulls without changing status", async () => {
    await seedStack("bounce-me", BASIC_COMPOSE);
    for (const action of ["restart", "pull"] as const) {
      const res = await app.handle(
        jsonReq(`/api/stacks/bounce-me/${action}`, "POST", {}, cookie)
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { output: string }).output).toBe(
        "mocked"
      );
    }
  });

  it("returns 404 for unknown stacks", async () => {
    for (const action of ["stop", "restart", "pull"] as const) {
      const res = await app.handle(
        jsonReq(`/api/stacks/no-such-stack/${action}`, "POST", {}, cookie)
      );
      expect(res.status).toBe(404);
    }
  });
});

describe("PUT /api/stacks/:name/env", () => {
  it("saves entries, keeps null values unchanged, validates shape", async () => {
    const { stack } = await seedStack("env-save", BASIC_COMPOSE);
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "KEEP",
      value: "keep-me",
      isSecret: false,
    });

    const putRes = await app.handle(
      jsonReq(
        "/api/stacks/env-save/env",
        "PUT",
        {
          entries: [
            { key: "KEEP", value: null, isSecret: false },
            { key: "NEW", value: "n", isSecret: true },
          ],
        },
        cookie
      )
    );
    expect(putRes.status).toBe(200);

    const getRes = await app.handle(
      req("/api/stacks/env-save", { headers: { cookie } })
    );
    const data = (await getRes.json()) as {
      envVars: Array<{ key: string; value: string; hasValue: boolean }>;
    };
    const keep = data.envVars.find((e) => e.key === "KEEP")!;
    expect(keep.value).toBe("keep-me");
    const added = data.envVars.find((e) => e.key === "NEW")!;
    expect(added.value).toBe("");
    expect(added.hasValue).toBe(true);

    const bad = await app.handle(
      jsonReq(
        "/api/stacks/env-save/env",
        "PUT",
        { entries: "nope" },
        cookie
      )
    );
    expect(bad.status).toBe(422);

    const badKey = await app.handle(
      jsonReq(
        "/api/stacks/env-save/env",
        "PUT",
        { entries: [{ key: "BAD\nKEY", value: "v", isSecret: false }] },
        cookie
      )
    );
    expect(badKey.status).toBe(400);
  });
});

describe("PUT /api/stacks/:name/secrets", () => {
  it("saves secret entries and keeps null values unchanged", async () => {
    const { stack } = await seedStack("secrets-save", SECRET_COMPOSE);
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "original",
    });

    const putRes = await app.handle(
      jsonReq(
        "/api/stacks/secrets-save/secrets",
        "PUT",
        { entries: [{ name: "mysecret", value: null }] },
        cookie
      )
    );
    expect(putRes.status).toBe(200);

    const rows = await db
      .select()
      .from(stackSecrets)
      .where(eq(stackSecrets.stackId, stack.id));
    expect(rows.find((r) => r.name === "mysecret")?.value).toBe(
      "original"
    );

    await app.handle(
      jsonReq(
        "/api/stacks/secrets-save/secrets",
        "PUT",
        { entries: [{ name: "mysecret", value: "rotated" }] },
        cookie
      )
    );
    const rows2 = await db
      .select()
      .from(stackSecrets)
      .where(eq(stackSecrets.stackId, stack.id));
    expect(rows2.find((r) => r.name === "mysecret")?.value).toBe(
      "rotated"
    );
  });
});

describe("PUT /api/stacks/:name/compose", () => {
  it("writes valid compose content and rejects invalid input", async () => {
    const { composePath } = await seedStack("compose-save", BASIC_COMPOSE);

    const updated = BASIC_COMPOSE.replace("nginx:latest", "nginx:stable");
    const ok = await app.handle(
      jsonReq(
        "/api/stacks/compose-save/compose",
        "PUT",
        { content: updated },
        cookie
      )
    );
    expect(ok.status).toBe(200);
    expect(readFileSync(composePath, "utf-8")).toContain("nginx:stable");

    const detail = (await (
      await app.handle(
        req("/api/stacks/compose-save", { headers: { cookie } })
      )
    ).json()) as { composeRaw: string };
    expect(detail.composeRaw).toContain("nginx:stable");

    const empty = await app.handle(
      jsonReq(
        "/api/stacks/compose-save/compose",
        "PUT",
        { content: "" },
        cookie
      )
    );
    expect(empty.status).toBe(422);

    const garbage = await app.handle(
      jsonReq(
        "/api/stacks/compose-save/compose",
        "PUT",
        { content: "{unclosed: [" },
        cookie
      )
    );
    expect(garbage.status).toBe(400);

    const noServices = await app.handle(
      jsonReq(
        "/api/stacks/compose-save/compose",
        "PUT",
        { content: "version: '3'\n" },
        cookie
      )
    );
    expect(noServices.status).toBe(400);

    const missing = await app.handle(
      jsonReq(
        "/api/stacks/no-such-stack/compose",
        "PUT",
        { content: updated },
        cookie
      )
    );
    expect(missing.status).toBe(404);
  });

  it("rejects writing through a symlinked compose file escaping the repo", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "laber-compose-link-"));
    try {
      const target = join(outsideDir, "target.yaml");
      writeFileSync(
        target,
        "services:\n  web:\n    image: original\n",
        "utf-8"
      );
      const { composePath } = await seedStack(
        "symlinked-compose-save",
        BASIC_COMPOSE
      );
      rmSync(composePath);
      symlinkSync(target, composePath);

      const ok = await app.handle(
        jsonReq(
          "/api/stacks/symlinked-compose-save/compose",
          "PUT",
          { content: BASIC_COMPOSE.replace("nginx:latest", "nginx:evil") },
          cookie
        )
      );
      expect(ok.status).toBe(400);
      expect(readFileSync(target, "utf-8")).toContain("original");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("returns 400 when compose detail is a symlink escaping the repo", async () => {
    const outsideDir = mkdtempSync(
      join(tmpdir(), "laber-compose-detail-")
    );
    try {
      const target = join(outsideDir, "target.yaml");
      writeFileSync(target, BASIC_COMPOSE, "utf-8");
      const { composePath } = await seedStack(
        "symlinked-compose-detail",
        BASIC_COMPOSE
      );
      rmSync(composePath);
      symlinkSync(target, composePath);

      const res = await app.handle(
        req("/api/stacks/symlinked-compose-detail", {
          headers: { cookie },
        })
      );
      expect(res.status).toBe(400);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("rejects compose content whose secrets envelope deploy cannot parse", async () => {
    await seedStack("bad-secrets-save", BASIC_COMPOSE);

    const res = await app.handle(
      jsonReq(
        "/api/stacks/bad-secrets-save/compose",
        "PUT",
        {
          content:
            "services:\n  web:\n    image: nginx:latest\nsecrets: not-a-map\n",
        },
        cookie
      )
    );
    expect(res.status).toBe(400);
  });
});
