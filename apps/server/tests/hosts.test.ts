import "./setup";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { execFileSync } from "child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  backupJobs,
  db,
  deploymentLogs,
  hosts,
  repositories,
  stackEnvVars,
  stacks,
  stackSecrets,
} from "@laber/db";
import { eq } from "drizzle-orm";
import { parse } from "yaml";
import { app } from "../src/app";
import { getPinTreeDir, getRepoDir } from "../src/libs/config";
import { RemovableClearance } from "../src/libs/stack-presence";
import { migrateAllStackSecrets } from "../src/libs/stack-secret-migration";
import { getStackSecretsDir } from "../src/libs/stack-secret-files";
import type { ContainerInfo } from "../src/libs/types";
import { dockerStub, resetDockerStub } from "./docker-stub";
import { jsonReq, ownerSession, req } from "./helpers";
import { rejectSsh, stubSsh, type CannedResult } from "./ssh-stub";

const PRIVATE_KEY = "-----BEGIN KEY-----\nprivate-key-material\n";
const SECRET_VALUE = "s3cret-file-value";
const ENV_VALUE = "env value with spaces";

const COMPOSE = [
  "services:",
  "  web:",
  "    image: nginx:latest",
  "    environment:",
  "      - FOO=${FOO}",
  "    secrets:",
  "      - my secret",
  "    networks:",
  "      - proxy",
  "secrets:",
  "  my secret:",
  "    file: ./mysecret.txt",
  "networks:",
  "  proxy:",
  "    external: true",
  "    name: proxy",
  "",
].join("\n");

let cookie = "";
let remoteRoot = "";
let counter = 0;
let localDockerCalls: string[] = [];

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

beforeEach(() => {
  // The space and quote exercise quoting on the remote shell.
  const base = mkdtempSync(join(tmpdir(), "laber-remote-"));
  remoteRoot = join(base, "it's laber");
  localDockerCalls = [];
  const target = dockerStub as unknown as Record<string, unknown>;
  for (const name of Object.keys(dockerStub)) {
    target[name] = async () => {
      localDockerCalls.push(name);
      throw new Error(`local docker helper ${name} was called`);
    };
  }
});

afterEach(() => {
  resetDockerStub();
  rejectSsh();
  rmSync(dirname(remoteRoot), { recursive: true, force: true });
});

function send(path: string, method = "GET", body?: unknown) {
  return app.handle(
    body === undefined
      ? req(path, { method, headers: { cookie } })
      : jsonReq(path, method, body, cookie)
  );
}

async function seedHost() {
  const [host] = await db
    .insert(hosts)
    .values({
      name: `box-${++counter}`,
      sshHost: "box.lan",
      sshUser: "deploy",
      sshPrivateKey: PRIVATE_KEY,
      remoteRoot,
    })
    .returning();
  return host;
}

async function seedStack(hostId: string | null) {
  const name = `remote-${++counter}`;
  const [repo] = await db
    .insert(repositories)
    .values({ name: `${name}-repo`, url: "https://example.com/x.git" })
    .returning();
  const relativePath = join("stacks", name);
  const dir = join(getRepoDir(repo.id), relativePath);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "docker-compose.yaml"), COMPOSE);
  const [stack] = await db
    .insert(stacks)
    .values({ repositoryId: repo.id, name, relativePath, hostId })
    .returning();
  await db
    .insert(stackEnvVars)
    .values({ stackId: stack.id, key: "FOO", value: ENV_VALUE });
  await db
    .insert(stackSecrets)
    .values({ stackId: stack.id, name: "my secret", value: SECRET_VALUE });
  return { repo, stack, name, dir };
}

async function seedRemoteStack() {
  const host = await seedHost();
  return { host, ...(await seedStack(host.id)) };
}

function psLine(name: string, state = "running"): CannedResult {
  return {
    stdout: `${JSON.stringify({ ID: `${name}-id`, Names: `${name}-web-1`, State: state })}\n`,
  };
}

// Not readdir's recursive mode: Bun descends into symlinked directories there.
function remoteFiles(dir = remoteRoot): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? remoteFiles(join(dir, entry.name)).map((f) =>
            join(entry.name, f)
          )
        : [entry.name]
    )
    .sort();
}

const mode = (path: string) => statSync(path).mode & 0o777;

describe("hosts API", () => {
  const input = {
    name: "frigate",
    sshHost: "100.64.0.7",
    sshUser: "deploy",
    sshPrivateKey: PRIVATE_KEY,
  };

  it("requires a session", async () => {
    expect((await app.handle(req("/api/hosts"))).status).toBe(401);
    expect(
      (await app.handle(jsonReq("/api/hosts", "POST", input))).status
    ).toBe(401);
  });

  it("creates, lists, updates and deletes hosts without exposing keys", async () => {
    const created = await send("/api/hosts", "POST", input);
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain("private-key-material");
    const { host } = JSON.parse(createdText);
    expect(host).toMatchObject({
      name: "frigate",
      isLocal: false,
      sshPort: 22,
      remoteRoot: "/opt/laber",
      hasPrivateKey: true,
      stackCount: 0,
    });

    const listText = await (await send("/api/hosts")).text();
    expect(listText).not.toContain("private-key-material");
    const listed = JSON.parse(listText).hosts;
    expect(listed[0]).toEqual({
      id: "local",
      name: "Local",
      isLocal: true,
    });
    expect(listed.map((h: { id: string }) => h.id)).toContain(host.id);

    const key = async () =>
      (await db.select().from(hosts).where(eq(hosts.id, host.id)))[0]
        .sshPrivateKey;
    const path = `/api/hosts/${host.id}`;
    const kept = await send(path, "PUT", {
      sshPort: 2222,
      sshPrivateKey: null,
    });
    expect(kept.status).toBe(200);
    expect(((await kept.json()) as { host: unknown }).host).toMatchObject({
      sshPort: 2222,
      sshHost: "100.64.0.7",
      hasPrivateKey: true,
    });
    expect(await key()).toBe(PRIVATE_KEY);
    await send(path, "PUT", { sshPrivateKey: "replaced" });
    expect(await key()).toBe("replaced");
    const cleared = await send(path, "PUT", { sshPrivateKey: "" });
    expect(await cleared.json()).toMatchObject({
      host: { hasPrivateKey: false },
    });
    expect(await key()).toBeNull();

    expect((await send("/api/hosts", "POST", input)).status).toBe(409);
    expect((await send(path, "DELETE")).status).toBe(200);
    expect((await send(path, "DELETE")).status).toBe(404);
    expect((await send(path, "PUT", { name: "x" })).status).toBe(404);
  });

  it("rejects invalid connection settings on create and update", async () => {
    const host = await seedHost();
    for (const [bad, status] of [
      [{ name: " " }, 422],
      [{ name: "local" }, 400],
      [{ sshHost: "-oProxyCommand=id" }, 422],
      [{ sshHost: "a b" }, 422],
      [{ sshUser: "root;id" }, 422],
      [{ sshPort: 70000 }, 422],
      [{ remoteRoot: "relative" }, 422],
      [{ remoteRoot: "/opt/../etc" }, 422],
    ] as const) {
      const name = `bad-${++counter}`;
      const payload: Record<string, unknown> = { ...input, name };
      Object.assign(payload, bad);
      const created = await send("/api/hosts", "POST", payload);
      expect(created.status).toBe(status);
      const updated = await send(`/api/hosts/${host.id}`, "PUT", bad);
      expect(updated.status).toBe(status);
    }
  });

  it("refuses deleting a host with assigned stacks", async () => {
    const { host, stack } = await seedRemoteStack();
    const res = await send(`/api/hosts/${host.id}`, "DELETE");
    expect(res.status).toBe(409);
    const [row] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(row.hostId).toBe(host.id);
  });

  it("reports versions or a readable error from the test endpoint", async () => {
    const host = await seedHost();
    const path = `/api/hosts/${host.id}/test`;
    stubSsh(({ command }) =>
      command.includes("'compose'")
        ? { stdout: "2.40.0\n" }
        : command.includes("'version'")
          ? { stdout: "29.1.0\n" }
          : undefined
    );
    const ok = await send(path, "POST");
    expect(await ok.json()).toEqual({
      success: true,
      dockerVersion: "29.1.0",
      composeVersion: "2.40.0",
    });

    stubSsh(() => ({
      exitCode: 255,
      stderr: "deploy@box.lan: Permission denied (publickey).",
    }));
    const denied = await send(path, "POST");
    expect(denied.status).toBe(500);
    expect(await denied.json()).toEqual({
      type: "ACTION_FAILED",
      code: "ACTION_FAILED",
      title: "Internal Server Error",
      status: 500,
      detail: `Could not run docker on host ${host.name}: SSH authentication failed`,
    });
    expect((await send("/api/hosts/nope/test", "POST")).status).toBe(422);
    expect(
      (await send(`/api/hosts/${"a".repeat(21)}/test`, "POST")).status
    ).toBe(404);
  });
});

describe("PUT /api/stacks/:name/host", () => {
  it("assigns an external host and moves back to local", async () => {
    const host = await seedHost();
    const { name, stack } = await seedStack(null);
    dockerStub.listContainers = async () => [];
    const secretsDir = getStackSecretsDir(stack.id);
    mkdirSync(secretsDir, { recursive: true });

    const assigned = await send(`/api/stacks/${name}/host`, "PUT", {
      hostId: host.id,
    });
    expect(assigned.status).toBe(200);
    expect(await assigned.json()).toMatchObject({
      hostId: host.id,
      hostName: host.name,
      hostIsLocal: false,
    });
    expect(existsSync(secretsDir)).toBe(false);

    const list = (await (await send("/api/stacks")).json()) as Array<
      Record<string, unknown>
    >;
    expect(list.find((s) => s.name === name)).toMatchObject({
      hostName: host.name,
      hostIsLocal: false,
    });

    const remoteSecrets = join(remoteRoot, "secrets", stack.id);
    mkdirSync(remoteSecrets, { recursive: true });
    stubSsh();
    const local = await send(`/api/stacks/${name}/host`, "PUT", {
      hostId: "local",
    });
    expect(await local.json()).toMatchObject({
      hostId: null,
      hostName: "Local",
      hostIsLocal: true,
    });
    expect(existsSync(remoteSecrets)).toBe(false);
  });

  it("rejects unknown hosts and unknown stacks", async () => {
    const { name } = await seedStack(null);
    dockerStub.listContainers = async () => [];
    const path = `/api/stacks/${name}/host`;
    expect((await send(path, "PUT", { hostId: "nope" })).status).toBe(422);
    expect(
      (await send(path, "PUT", { hostId: "a".repeat(21) })).status
    ).toBe(404);
    expect((await send(path, "PUT", {})).status).toBe(422);
    expect(
      (await send("/api/stacks/nope/host", "PUT", { hostId: null })).status
    ).toBe(404);
  });

  it("rejects a switch while containers exist or cannot be checked", async () => {
    const target = await seedHost();
    const local = await seedStack(null);
    dockerStub.listContainers = async () => [
      { id: "x", state: "exited" } as ContainerInfo,
    ];
    const res = await send(`/api/stacks/${local.name}/host`, "PUT", {
      hostId: target.id,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { detail: string }).detail).toContain(
      "Stop it first"
    );

    const remote = await seedRemoteStack();
    const path = `/api/stacks/${remote.name}/host`;
    stubSsh(() => psLine(remote.name));
    expect((await send(path, "PUT", { hostId: null })).status).toBe(409);
    stubSsh(() => ({ exitCode: 255 }));
    expect((await send(path, "PUT", { hostId: null })).status).toBe(500);
  });

  it("keeps backup jobs and external hosts apart", async () => {
    const host = await seedHost();
    const local = await seedStack(null);
    const remote = await seedStack(host.id);
    dockerStub.listContainers = async () => [];
    const job = {
      recipe: "sqlite",
      config: { container: "web", databasePath: "/data/app.db" },
    };
    const refused = await send("/api/backups/jobs", "POST", {
      ...job,
      name: `job-${++counter}`,
      stackId: remote.stack.id,
    });
    expect(refused.status).toBe(400);
    expect(
      ((await refused.json()) as { detail: string }).detail
    ).toContain("external host");

    const [existing] = await db
      .insert(backupJobs)
      .values({
        name: `job-${++counter}`,
        recipe: "sqlite",
        config: JSON.stringify(job.config),
        stackId: local.stack.id,
      })
      .returning();
    const moved = await send(`/api/backups/jobs/${existing.id}`, "PUT", {
      stackId: remote.stack.id,
    });
    expect(moved.status).toBe(400);
    const switched = await send(`/api/stacks/${local.name}/host`, "PUT", {
      hostId: host.id,
    });
    expect(switched.status).toBe(409);
    expect(
      ((await switched.json()) as { detail: string }).detail
    ).toContain(existing.name);
  });
});

describe("remote deploy", () => {
  it("stages files, secrets and env, then runs compose on the host", async () => {
    const { host, name, stack, repo, dir } = await seedRemoteStack();
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "run.sh"), "#!/bin/sh\n");
    chmodSync(join(dir, "scripts", "run.sh"), 0o755);
    const longName = `${"n".repeat(120)}.conf`;
    writeFileSync(join(dir, longName), "x".repeat(1500));
    for (const skipped of [".git", "node_modules"]) {
      mkdirSync(join(dir, skipped));
      writeFileSync(join(dir, skipped, "file"), "skip");
    }
    writeFileSync(join(dir, "old.tmp"), "skip");
    writeFileSync(join(dir, "mysecret.txt"), "local plaintext");
    writeFileSync(join(getRepoDir(repo.id), "shared.conf"), "shared");
    symlinkSync("../../shared.conf", join(dir, "shared.conf"));
    symlinkSync(join(dir, "scripts"), join(dir, "bin"));
    symlinkSync("/etc/hostname", join(dir, "outside"));
    // Service data in a relative bind mount survives a deploy.
    const remoteDir = join(remoteRoot, "stacks", name);
    mkdirSync(join(remoteDir, "data"), { recursive: true });
    writeFileSync(join(remoteDir, "data", "live.db"), "live");

    const secretPath = join(
      remoteRoot,
      "secrets",
      stack.id,
      "my%20secret"
    );
    let compose = "";
    const ssh = stubSsh(({ command }) => {
      if (command.includes("'pull'")) {
        expect(command).toContain("'--env-file'");
        expect(existsSync(secretPath)).toBe(false);
      }
      if (!command.includes("'up'")) return undefined;
      const words = Bun.spawnSync([
        "/bin/sh",
        "-c",
        `printf '%s\\n' ${command}`,
      ]);
      const paths = words.stdout.toString().trimEnd().split("\n");
      const composePath = paths[paths.indexOf("-f") + 1];
      const envFile = paths[paths.indexOf("--env-file") + 1];
      expect(dirname(composePath)).toBe(remoteDir);
      compose = readFileSync(composePath, "utf-8");
      expect(mode(envFile)).toBe(0o600);
      expect(readFileSync(envFile, "utf-8")).toBe(`FOO="${ENV_VALUE}"`);
      expect(paths.slice(-2)).toEqual(["up", "-d"]);
      expect(paths[paths.indexOf("--project-name") + 1]).toBe(name);
      return { stderr: "Container started\n" };
    });

    const res = await send(`/api/stacks/${name}/deploy`, "POST");
    expect(res.status).toBe(200);
    const docker = ssh.dockerCommands();
    expect(docker).toHaveLength(3);
    expect(docker[0]).toEndWith(" config --format json");
    expect(docker[1]).toEndWith(" pull --ignore-buildable");
    expect(docker[2]).toEndWith(" up -d");
    expect(localDockerCalls).toEqual([]);
    expect(existsSync(getStackSecretsDir(stack.id))).toBe(false);

    expect(parse(compose).secrets).toEqual({
      "my secret": { file: secretPath },
    });
    expect(compose).not.toContain("./mysecret.txt");
    expect(readFileSync(secretPath, "utf-8")).toBe(SECRET_VALUE);
    expect(mode(secretPath)).toBe(0o644);
    expect(mode(dirname(secretPath))).toBe(0o700);
    expect(mode(join(remoteRoot, "secrets"))).toBe(0o700);

    expect(remoteFiles()).toEqual(
      [
        `secrets/${stack.id}/my%20secret`,
        `stacks/${name}/bin`,
        `stacks/${name}/data/live.db`,
        `stacks/${name}/docker-compose.yaml`,
        `stacks/${name}/${longName}`,
        `stacks/${name}/scripts/run.sh`,
        `stacks/${name}/shared.conf`,
      ].sort()
    );
    expect(mode(join(remoteDir, "scripts", "run.sh"))).toBe(0o755);
    expect(statSync(join(remoteDir, longName)).size).toBe(1500);
    expect(readlinkSync(join(remoteDir, "bin"))).toBe("scripts");
    expect(lstatSync(join(remoteDir, "shared.conf")).isFile()).toBe(true);

    const [row] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(row.status).toBe("deployed");
    const [log] = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(log.status).toBe("success");
    const visible = [
      log.output,
      await res.text(),
      ...ssh.calls.flatMap((call) => call.argv),
    ].join("\n");
    for (const hidden of [
      SECRET_VALUE,
      ENV_VALUE,
      "private-key-material",
    ]) {
      expect(visible).not.toContain(hidden);
    }
    expect(ssh.calls.every((call) => call.key === PRIVATE_KEY)).toBe(true);
    expect(host.remoteRoot).toBe(remoteRoot);
  });

  it("copies only tracked files, so stale local data never replaces remote data", async () => {
    const { name, stack, repo, dir } = await seedRemoteStack();
    const repoDir = getRepoDir(repo.id);
    mkdirSync(join(dir, "config"));
    writeFileSync(join(dir, "config", "app.yml"), "tracked");
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: repoDir }
      )
        .toString()
        .trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
    const sha = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "config", "app.db"), "stale");
    const remoteDb = join(remoteRoot, "stacks", name, "config", "app.db");
    mkdirSync(dirname(remoteDb), { recursive: true });
    writeFileSync(remoteDb, "live");
    stubSsh();

    const deployed = await send(`/api/stacks/${name}/deploy`, "POST");
    expect(deployed.status).toBe(200);
    expect(readFileSync(remoteDb, "utf-8")).toBe("live");
    const remoteConfig = join(dirname(remoteDb), "app.yml");
    expect(readFileSync(remoteConfig, "utf-8")).toBe("tracked");

    await db
      .update(stacks)
      .set({ pinnedCommit: sha })
      .where(eq(stacks.id, stack.id));
    writeFileSync(join(dir, "config", "app.yml"), "newer than the pin");
    const pinned = await send(`/api/stacks/${name}/deploy`, "POST");
    expect(pinned.status).toBe(200);
    expect(readFileSync(remoteConfig, "utf-8")).toBe("tracked");
    expect(readFileSync(remoteDb, "utf-8")).toBe("live");
    expect(localDockerCalls).toEqual([]);
  });

  it("restores previous secrets and brings the project down when up fails", async () => {
    const { name, stack } = await seedRemoteStack();
    const secretPath = join(
      remoteRoot,
      "secrets",
      stack.id,
      "my%20secret"
    );
    mkdirSync(dirname(secretPath), { recursive: true });
    writeFileSync(secretPath, "previous");
    const ssh = stubSsh(({ command }) =>
      command.includes("'up'")
        ? { exitCode: 1, stderr: "image not found\n" }
        : undefined
    );
    const res = await send(`/api/stacks/${name}/deploy`, "POST");
    expect(res.status).toBe(500);
    expect(readFileSync(secretPath, "utf-8")).toBe("previous");
    expect(remoteFiles(dirname(secretPath))).toEqual(["my%20secret"]);
    expect(remoteFiles().filter((file) => file.endsWith(".tmp"))).toEqual(
      []
    );
    const docker = ssh.dockerCommands();
    expect(docker).toHaveLength(4);
    expect(docker[1]).toEndWith("pull --ignore-buildable");
    expect(docker[2]).toEndWith("up -d");
    expect(docker[3]).toEndWith("down");
    expect(localDockerCalls).toEqual([]);
    const [log] = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(log.status).toBe("error");
    expect(log.output).toContain("image not found");
  });

  it("stops at a failed image pull for deploy and redeploy", async () => {
    const { name, stack } = await seedRemoteStack();
    // Pinned, so the redeploy needs no git remote.
    const sha = "b".repeat(40);
    const tree = getPinTreeDir(stack.repositoryId, sha);
    cpSync(getRepoDir(stack.repositoryId), tree, { recursive: true });
    await db
      .update(stacks)
      .set({ pinnedCommit: sha })
      .where(eq(stacks.id, stack.id));
    for (const action of ["deploy", "redeploy"]) {
      const ssh = stubSsh(({ command }) =>
        command.includes("'pull'")
          ? { exitCode: 1, stderr: "manifest unknown\n" }
          : undefined
      );
      const res = await send(`/api/stacks/${name}/${action}`, "POST");
      expect(res.status).toBe(500);
      expect(ssh.dockerCommands()).toHaveLength(2);
      expect(existsSync(join(remoteRoot, "secrets"))).toBe(false);
    }
    expect(localDockerCalls).toEqual([]);
    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(logs.map((log) => log.action).sort()).toEqual([
      "deploy",
      "redeploy",
    ]);
    for (const log of logs) {
      expect(log.status).toBe("error");
      expect(log.output).toContain("manifest unknown");
    }
  });

  it("rebuilds on redeploy only and stops at a failed build without logging the resolved config", async () => {
    const { name, stack } = await seedRemoteStack();
    const sha = "c".repeat(40);
    cpSync(
      getRepoDir(stack.repositoryId),
      getPinTreeDir(stack.repositoryId, sha),
      { recursive: true }
    );
    await db
      .update(stacks)
      .set({ pinnedCommit: sha })
      .where(eq(stacks.id, stack.id));
    const config = JSON.stringify({
      services: {
        web: {
          image: "local/app:1",
          build: { context: "." },
          environment: { FOO: ENV_VALUE },
        },
        worker: { image: "local/app:1" },
      },
    });
    const respond = ({ command }: { command: string }) => {
      if (command.includes("'config'")) return { stdout: config };
      return command.endsWith("'build'")
        ? { exitCode: 1, stderr: "build broke\n" }
        : undefined;
    };
    const actionsOf = (ssh: ReturnType<typeof stubSsh>) =>
      ssh.dockerCommands().map((command) => command.split(".tmp ").pop());

    const deploySsh = stubSsh(respond);
    expect((await send(`/api/stacks/${name}/deploy`, "POST")).status).toBe(
      200
    );
    expect(actionsOf(deploySsh)).toEqual([
      "config --format json",
      "pull --ignore-buildable web",
      "up -d",
    ]);

    const redeploySsh = stubSsh(respond);
    expect(
      (await send(`/api/stacks/${name}/redeploy`, "POST")).status
    ).toBe(500);
    expect(actionsOf(redeploySsh)).toEqual([
      "config --format json",
      "pull --ignore-buildable web",
      "build",
    ]);
    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(logs).toHaveLength(2);
    for (const log of logs) expect(log.output).not.toContain(ENV_VALUE);
  });

  it("removes newly created secrets on failure and never starts containers when staging fails", async () => {
    const { name, stack, dir } = await seedRemoteStack();
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "second",
      value: "two",
    });
    writeFileSync(
      join(dir, "docker-compose.yaml"),
      COMPOSE.replace(
        "      - my secret\n",
        "      - my secret\n      - second\n"
      ).replace(
        "networks:\n  proxy:",
        "  second:\n    file: ./second.txt\nnetworks:\n  proxy:"
      )
    );
    const ssh = stubSsh(({ command, stdin }) =>
      command.includes("cat > ") && stdin === "two"
        ? { exitCode: 255, stderr: "Connection reset" }
        : undefined
    );
    const res = await send(`/api/stacks/${name}/deploy`, "POST");
    expect(res.status).toBe(500);
    const docker = ssh.dockerCommands();
    expect(docker).toHaveLength(2);
    expect(docker[1]).toEndWith("pull --ignore-buildable");
    expect(existsSync(join(remoteRoot, "secrets", stack.id))).toBe(false);
    expect(remoteFiles().filter((file) => file.endsWith(".tmp"))).toEqual(
      []
    );
  });
});

describe("remote lifecycle", () => {
  it("runs stop, restart and pull through the host", async () => {
    const { name, stack } = await seedRemoteStack();
    for (const [op, command] of [
      ["restart", "restart"],
      ["pull", "pull"],
      ["stop", "down"],
    ]) {
      const ssh = stubSsh(({ command }) =>
        command.startsWith("'docker'")
          ? { stdout: `${op} ok\n` }
          : undefined
      );
      const res = await send(`/api/stacks/${name}/${op}`, "POST");
      expect(res.status).toBe(200);
      expect(((await res.json()) as { output: string }).output).toBe(
        `${op} ok\n`
      );
      expect(ssh.dockerCommands()).toHaveLength(1);
      expect(ssh.dockerCommands()[0]).toEndWith(` ${command}`);
    }
    expect(localDockerCalls).toEqual([]);
    expect(existsSync(getStackSecretsDir(stack.id))).toBe(false);
    expect(remoteFiles()).toEqual([`stacks/${name}/docker-compose.yaml`]);
    const [row] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.id, stack.id));
    expect(row.status).toBe("stopped");
  });

  it("stops by project label when the compose file is gone", async () => {
    const { name, dir } = await seedRemoteStack();
    rmSync(join(dir, "docker-compose.yaml"));
    const ssh = stubSsh(({ command }) =>
      command.includes("'ps'") ? psLine(name) : undefined
    );
    const res = await send(`/api/stacks/${name}/stop`, "POST");
    expect(res.status).toBe(200);
    expect(ssh.dockerCommands().slice(1)).toEqual([
      `docker stop ${name}-id`,
      `docker rm ${name}-id`,
    ]);
    expect(localDockerCalls).toEqual([]);
  });

  it("does not write local secret files for remote stacks at startup", async () => {
    const { stack } = await seedRemoteStack();
    await migrateAllStackSecrets();
    expect(existsSync(getStackSecretsDir(stack.id))).toBe(false);
  });
});

describe("remote status and logs", () => {
  it("shows remote containers and tolerates an unreachable host", async () => {
    const { host, name } = await seedRemoteStack();
    const detail = async () =>
      (await (await send(`/api/stacks/${name}`)).json()) as {
        stack: Record<string, unknown>;
        containers: ContainerInfo[];
      };
    stubSsh(() => psLine(name));
    const up = await detail();
    expect(up.containers.map((c) => c.id)).toEqual([`${name}-id`]);
    expect(up.stack).toMatchObject({
      hostId: host.id,
      hostName: host.name,
    });
    stubSsh(() => ({ exitCode: 255 }));
    expect((await detail()).containers).toEqual([]);
    expect(localDockerCalls).toEqual([]);
  });

  it("serves a snapshot, a 404 and an SSE follow that stops its child", async () => {
    const { name } = await seedRemoteStack();
    const path = `/api/stacks/${name}/logs`;
    stubSsh(() => ({ stdout: "" }));
    expect((await send(path)).status).toBe(404);

    const ssh = stubSsh(({ command }) => {
      if (command.includes("'ps'")) return psLine(name);
      if (!command.includes("'--follow'")) return { stdout: "a\nb\n" };
      return {
        stream: () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("live\n"));
            },
          }),
      };
    });
    const snapshot = await send(`${path}?tail=7`);
    expect(await snapshot.json()).toEqual({ logs: "a\nb\n" });
    expect(ssh.dockerCommands()[1]).toBe(
      `docker logs --tail 7 ${name}-id 2>&1`
    );

    const follow = await send(`${path}?follow=true`);
    const reader = follow.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe('data: "live\\n"\n\n');
    await reader.cancel();
    await Bun.sleep(10);
    expect(ssh.calls.at(-1)!.killed).toBe(true);
    expect(localDockerCalls).toEqual([]);
  });
});

describe("removing remote stacks", () => {
  it("clears a stack for removal against its own host only", async () => {
    const { repo, stack, name } = await seedRemoteStack();
    stubSsh(() => psLine(name));
    await expect(
      RemovableClearance.clear(repo.id, [stack])
    ).rejects.toThrow("still has running containers");
    stubSsh(() => ({ exitCode: 255 }));
    await expect(
      RemovableClearance.clear(repo.id, [stack])
    ).rejects.toThrow("cannot verify running containers");
    stubSsh(() => psLine(name, "exited"));
    const clearance = await RemovableClearance.clear(repo.id, [stack]);
    expect(clearance.names).toEqual([name]);
    expect(localDockerCalls).toEqual([]);
  });

  it("brings remote stacks down and removes their secrets with the repository", async () => {
    const { repo, stack } = await seedRemoteStack();
    const secretsDir = join(remoteRoot, "secrets", stack.id);
    mkdirSync(secretsDir, { recursive: true });
    const ssh = stubSsh();
    const res = await send(`/api/repositories/${repo.id}`, "DELETE");
    expect(await res.json()).toEqual({ success: true, warnings: [] });
    expect(ssh.dockerCommands()).toHaveLength(1);
    expect(ssh.dockerCommands()[0]).toEndWith("down");
    expect(existsSync(secretsDir)).toBe(false);
    expect(localDockerCalls).toEqual([]);
  });
});
