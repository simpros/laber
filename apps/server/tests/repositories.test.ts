import "./setup";
import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
  rmSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  db,
  repositories,
  stacks,
  stackEnvVars,
  stackSecrets,
  stackConfigArchive,
} from "@laber/db";
import { eq } from "drizzle-orm";
import { app } from "../src/app";
import { ownerSession, req, jsonReq } from "./helpers";
import { getRepoDir } from "../src/libs/config";
import {
  getManagedSecretPath,
  getStackSecretsDir,
} from "../src/libs/stack-secret-files";
import { pruneOrphanStackSecrets } from "../src/routes/repositories/service";
import { subscribe } from "../src/libs/activity";
import { migrateAllStackSecrets } from "../src/libs/stack-secret-migration";
import { dockerStub, resetDockerStub } from "./docker-stub";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

afterEach(() => {
  resetDockerStub();
});

const fixtures: string[] = [];

function initFixtureRepo(stackNames: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "laber-fixture-"));
  fixtures.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  for (const name of stackNames) {
    const stackDir = join(dir, "stacks", name);
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "docker-compose.yaml"),
      `services:\n  web:\n    image: nginx:latest\n`
    );
  }
  execFileSync("git", ["add", "."], { cwd: dir });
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
    { cwd: dir }
  );
  return dir;
}

describe("repositories", () => {
  it("lists repositories and stacks", async () => {
    const res = await app.handle(
      req("/api/repositories", { headers: { cookie } })
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      repositories: Array<{ lastSyncedAt: string | null }>;
      stacks: Array<{ createdAt: string; updatedAt: string }>;
    };
    expect(Array.isArray(data.repositories)).toBe(true);
    expect(Array.isArray(data.stacks)).toBe(true);
    for (const repo of data.repositories) {
      expect(
        repo.lastSyncedAt === null || typeof repo.lastSyncedAt === "string"
      ).toBe(true);
    }
    for (const stack of data.stacks) {
      expect(typeof stack.createdAt).toBe("string");
      expect(typeof stack.updatedAt).toBe("string");
    }
  });

  it("rejects invalid input", async () => {
    const res = await app.handle(
      jsonReq("/api/repositories", "POST", { name: "", url: "" }, cookie)
    );
    expect(res.status).toBe(422);
  });

  it("adds, syncs and removes a repository end to end", async () => {
    const fixtureDir = initFixtureRepo(["demo"]);

    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);
    expect(
      ((await addRes.json()) as { discovered: number }).discovered
    ).toBe(1);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
      stacks: Array<{ name: string }>;
    };
    const repo = list.repositories.find((r) => r.name === "fixture")!;
    expect(repo).toBeDefined();
    expect(list.stacks.map((s) => s.name)).toContain("demo");

    const second = join(fixtureDir, "stacks", "second");
    mkdirSync(second, { recursive: true });
    writeFileSync(
      join(second, "docker-compose.yaml"),
      `services:\n  web:\n    image: nginx:latest\n`
    );
    execFileSync("git", ["add", "."], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "second",
      ],
      { cwd: fixtureDir }
    );

    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as {
      newStacks: number;
      updatedStacks: number;
      removedStacks: string[];
      archiveRetentionDays: number;
    };
    expect(syncBody.newStacks).toBe(1);
    expect(syncBody.archiveRetentionDays).toBe(30);

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    const remaining = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, repo.id));
    expect(remaining).toHaveLength(0);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("keeps stack id and config when docker-compose.yaml is renamed to compose.yaml", async () => {
    const fixtureDir = initFixtureRepo(["rename-me"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "rename-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "rename-fixture"
    )!;
    const [stack] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "KEEP",
      value: "kept",
      isSecret: false,
    });
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });

    const stackDir = join(fixtureDir, "stacks", "rename-me");
    rmSync(join(stackDir, "docker-compose.yaml"));
    writeFileSync(
      join(stackDir, "compose.yaml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );
    execFileSync("git", ["add", "-A"], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "rename compose",
      ],
      { cwd: fixtureDir }
    );
    dockerStub.listContainers = async () => [];

    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(200);
    const body = (await syncRes.json()) as {
      newStacks: number;
      updatedStacks: number;
      removedStacks: string[];
      preservedEnvVars: number;
      preservedSecrets: number;
    };
    expect(body.newStacks).toBe(0);
    expect(body.updatedStacks).toBe(1);
    expect(body.removedStacks).toEqual([]);
    expect(body.preservedEnvVars).toBe(0);
    expect(body.preservedSecrets).toBe(0);

    const rows = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(stack.id);
    expect(rows[0].composeFile).toBe("compose.yaml");
    const envRows = await db
      .select()
      .from(stackEnvVars)
      .where(eq(stackEnvVars.stackId, stack.id));
    expect(envRows).toHaveLength(1);
    expect(envRows[0].value).toBe("kept");
    const secretRows = await db
      .select()
      .from(stackSecrets)
      .where(eq(stackSecrets.stackId, stack.id));
    expect(secretRows).toHaveLength(1);
    expect(secretRows[0].value).toBe("s3cr3t");

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("archives removed stack config, reports counts, deletes managed secrets, and restores on return", async () => {
    const fixtureDir = initFixtureRepo(["keep-config"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "archive-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);
    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "archive-fixture"
    )!;
    const [stack] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db.insert(stackEnvVars).values({
      stackId: stack.id,
      key: "KEEP",
      value: "kept",
      isSecret: false,
    });
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const managedDir = getStackSecretsDir(stack.id);
    mkdirSync(managedDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(managedDir, "mysecret"), "s3cr3t", {
      mode: 0o600,
    });
    const orphanManagedDir = getStackSecretsDir("orphan-managed-stack");
    mkdirSync(orphanManagedDir, { recursive: true, mode: 0o700 });

    const stackDir = join(fixtureDir, "stacks", "keep-config");
    rmSync(stackDir, { recursive: true, force: true });
    execFileSync("git", ["add", "-A"], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "remove keep-config",
      ],
      { cwd: fixtureDir }
    );
    dockerStub.listContainers = async () => [];

    const chunks: string[] = [];
    let activityId: string | null = null;
    const unsubscribe = subscribe((event) => {
      if (
        event.type === "start" &&
        event.activity.title === "Syncing archive-fixture"
      ) {
        activityId = event.activity.id;
      }
      if (event.type === "output" && event.id === activityId) {
        chunks.push(event.chunk);
      }
    });
    let syncBody: {
      removedStacks: string[];
      preservedEnvVars: number;
      preservedSecrets: number;
    };
    try {
      const syncRes = await app.handle(
        jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
      );
      expect(syncRes.status).toBe(200);
      syncBody = (await syncRes.json()) as typeof syncBody;
    } finally {
      unsubscribe();
    }
    expect(syncBody.removedStacks).toEqual(["keep-config"]);
    expect(syncBody.preservedEnvVars).toBe(1);
    expect(syncBody.preservedSecrets).toBe(1);
    const transcript = chunks.join("");
    expect(transcript).toContain("1 removed");
    expect(transcript).toContain("preserved 1 env var(s) / 1 secret(s)");

    expect(
      await db
        .select()
        .from(stacks)
        .where(eq(stacks.repositoryId, repo.id))
    ).toHaveLength(0);
    const archives = await db
      .select()
      .from(stackConfigArchive)
      .where(eq(stackConfigArchive.repositoryId, repo.id));
    expect(archives).toHaveLength(1);
    expect(archives[0].relativePath).toBe(join("stacks", "keep-config"));
    expect(archives[0].name).toBe("keep-config");
    expect(existsSync(managedDir)).toBe(false);
    expect(existsSync(orphanManagedDir)).toBe(true);
    expect(await pruneOrphanStackSecrets()).toEqual([]);
    expect(existsSync(orphanManagedDir)).toBe(false);

    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "docker-compose.yaml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );
    execFileSync("git", ["add", "-A"], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "restore keep-config",
      ],
      { cwd: fixtureDir }
    );

    const readdRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(readdRes.status).toBe(200);
    const readdBody = (await readdRes.json()) as {
      newStacks: number;
      restoredEnvVars: number;
      restoredSecrets: number;
    };
    expect(readdBody.newStacks).toBe(1);
    expect(readdBody.restoredEnvVars).toBe(1);
    expect(readdBody.restoredSecrets).toBe(1);

    const restoredStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(restoredStacks).toHaveLength(1);
    const restoredEnv = await db
      .select()
      .from(stackEnvVars)
      .where(eq(stackEnvVars.stackId, restoredStacks[0].id));
    expect(restoredEnv.map((r) => [r.key, r.value])).toEqual([
      ["KEEP", "kept"],
    ]);
    const restoredSecrets = await db
      .select()
      .from(stackSecrets)
      .where(eq(stackSecrets.stackId, restoredStacks[0].id));
    expect(restoredSecrets.map((r) => [r.name, r.value])).toEqual([
      ["mysecret", "s3cr3t"],
    ]);
    expect(
      await db
        .select()
        .from(stackConfigArchive)
        .where(eq(stackConfigArchive.repositoryId, repo.id))
    ).toHaveLength(0);

    dockerStub.listContainers = async () => [];
    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("deploys secrets outside the clone, keeps git clean, and removes them with the repository", async () => {
    const SECRET_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - mysecret",
      "secrets:",
      "  mysecret:",
      "    file: ./mysecret.txt",
      "",
    ].join("\n");
    const fixtureDir = initFixtureRepo(["clean-clone"]);
    writeFileSync(
      join(fixtureDir, "stacks", "clean-clone", "docker-compose.yaml"),
      SECRET_COMPOSE
    );
    execFileSync("git", ["add", "."], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "add secret",
      ],
      { cwd: fixtureDir }
    );

    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "clean-clone-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);
    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "clean-clone-fixture"
    )!;
    const [stack] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });

    const deployRes = await app.handle(
      jsonReq("/api/stacks/clean-clone/deploy", "POST", {}, cookie)
    );
    expect(deployRes.status).toBe(200);
    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
    expect(statSync(managedPath).mode & 0o777).toBe(0o644);
    expect(statSync(getStackSecretsDir(stack.id)).mode & 0o777).toBe(
      0o700
    );
    expect(managedPath.startsWith(getRepoDir(repo.id))).toBe(false);
    const cloneDir = getRepoDir(repo.id);
    expect(
      existsSync(join(cloneDir, "stacks", "clean-clone", "mysecret.txt"))
    ).toBe(false);
    expect(
      execFileSync("git", ["status", "--porcelain"], {
        cwd: cloneDir,
        encoding: "utf-8",
      })
    ).toBe("");

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    expect(existsSync(getStackSecretsDir(stack.id))).toBe(false);
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("materialises stored secrets and removes legacy clone files on sync", async () => {
    const SECRET_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - mysecret",
      "secrets:",
      "  mysecret:",
      "    file: ./mysecret.txt",
      "",
    ].join("\n");
    const fixtureDir = initFixtureRepo(["legacy-sync"]);
    writeFileSync(
      join(fixtureDir, "stacks", "legacy-sync", "docker-compose.yaml"),
      SECRET_COMPOSE
    );
    execFileSync("git", ["add", "."], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "add secret",
      ],
      { cwd: fixtureDir }
    );

    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "legacy-sync-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);
    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "legacy-sync-fixture"
    )!;
    const [stack] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const legacyPath = join(
      getRepoDir(repo.id),
      "stacks",
      "legacy-sync",
      "mysecret.txt"
    );
    writeFileSync(legacyPath, "OLD", "utf-8");
    dockerStub.listContainers = async () => [];

    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(200);
    expect(existsSync(legacyPath)).toBe(false);
    expect(
      readFileSync(getManagedSecretPath(stack.id, "mysecret"), "utf-8")
    ).toBe("s3cr3t");

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("keeps git-tracked compose secret files on deploy, sync and startup migration", async () => {
    const SECRET_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - mysecret",
      "secrets:",
      "  mysecret:",
      "    file: ./mysecret.txt",
      "",
    ].join("\n");
    const fixtureDir = initFixtureRepo(["tracked-secret"]);
    const fixtureStackDir = join(fixtureDir, "stacks", "tracked-secret");
    writeFileSync(
      join(fixtureStackDir, "docker-compose.yaml"),
      SECRET_COMPOSE
    );
    writeFileSync(join(fixtureStackDir, "mysecret.txt"), "TRACKED");
    execFileSync("git", ["add", "."], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "add tracked secret",
      ],
      { cwd: fixtureDir }
    );

    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "tracked-secret-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);
    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "tracked-secret-fixture"
    )!;
    const [stack] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "mysecret",
      value: "s3cr3t",
    });
    const managedDir = getStackSecretsDir(stack.id);
    mkdirSync(managedDir, { recursive: true, mode: 0o700 });
    const managedPath = getManagedSecretPath(stack.id, "mysecret");
    writeFileSync(managedPath, "s3cr3t", { mode: 0o600 });

    const cloneDir = getRepoDir(repo.id);
    const legacyPath = join(
      cloneDir,
      "stacks",
      "tracked-secret",
      "mysecret.txt"
    );
    const gitStatus = () =>
      execFileSync("git", ["status", "--porcelain"], {
        cwd: cloneDir,
        encoding: "utf-8",
      });

    const deployRes = await app.handle(
      jsonReq("/api/stacks/tracked-secret/deploy", "POST", {}, cookie)
    );
    expect(deployRes.status).toBe(200);
    expect(readFileSync(legacyPath, "utf-8")).toBe("TRACKED");
    expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
    expect(gitStatus()).toBe("");

    dockerStub.listContainers = async () => [];
    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(200);
    expect(readFileSync(legacyPath, "utf-8")).toBe("TRACKED");
    expect(gitStatus()).toBe("");

    await migrateAllStackSecrets();
    expect(readFileSync(legacyPath, "utf-8")).toBe("TRACKED");
    expect(readFileSync(managedPath, "utf-8")).toBe("s3cr3t");
    expect(gitStatus()).toBe("");

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("returns 409 when a second repo discovers an already-registered stack name", async () => {
    const firstDir = initFixtureRepo(["collision-demo"]);
    const firstRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "collision-first",
          url: firstDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(firstRes.status).toBe(201);

    const secondDir = initFixtureRepo(["collision-demo"]);
    const secondRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "collision-second",
          url: secondDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(secondRes.status).toBe(409);
    const body = (await secondRes.json()) as { detail: string };
    expect(body.detail).toMatch(/already registered/);
    expect(body.detail).toContain("collision-demo");

    const ghosts = await db
      .select()
      .from(repositories)
      .where(eq(repositories.name, "collision-second"));
    expect(ghosts).toHaveLength(0);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const first = list.repositories.find(
      (r) => r.name === "collision-first"
    )!;
    const delRes = await app.handle(
      req(`/api/repositories/${first.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);

    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  });

  it("returns 404 for unknown repositories", async () => {
    const sync = await app.handle(
      jsonReq(
        "/api/repositories/AAAAAAAAAAAAAAAAAAAAA/sync",
        "POST",
        {},
        cookie
      )
    );
    expect(sync.status).toBe(404);
    const del = await app.handle(
      req("/api/repositories/AAAAAAAAAAAAAAAAAAAAA", {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(del.status).toBe(404);
  });

  it("brings deployed stacks down instead of refusing the delete", async () => {
    const fixtureDir = initFixtureRepo(["doomed"]);

    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "doomed-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "doomed-fixture"
    )!;
    const repoStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(repoStacks).toHaveLength(1);
    await db
      .update(stacks)
      .set({ status: "deployed" })
      .where(eq(stacks.id, repoStacks[0].id));

    const downs: Array<{ projectName: string; composePath?: string }> = [];
    dockerStub.downProject = async (options) => {
      downs.push({
        projectName: options.projectName,
        composePath: options.composePath,
      });
      return { output: "down" };
    };

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    expect(downs).toHaveLength(1);
    expect(downs[0].projectName).toBe("doomed");
    expect(downs[0].composePath).toContain("docker-compose.yaml");

    const remaining = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, repo.id));
    expect(remaining).toHaveLength(0);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("brings down a migrated secret stack through a rewritten snapshot when deleting", async () => {
    const SECRET_COMPOSE = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - mysecret",
      "secrets:",
      "  mysecret:",
      "    file: ./mysecret.txt",
      "",
    ].join("\n");
    const fixtureDir = initFixtureRepo(["doomed-secret"]);
    writeFileSync(
      join(fixtureDir, "stacks", "doomed-secret", "docker-compose.yaml"),
      SECRET_COMPOSE
    );
    execFileSync("git", ["add", "."], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "add secret",
      ],
      { cwd: fixtureDir }
    );
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "doomed-secret-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);
    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as { repositories: Array<{ id: string; name: string }> };
    const repo = list.repositories.find(
      (r) => r.name === "doomed-secret-fixture"
    )!;
    const [stack] = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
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
    writeFileSync(managedPath, "s3cr3t", { mode: 0o600 });

    let downSnapshot = "";
    let downPath = "";
    dockerStub.downProject = async (options) => {
      downPath = options.composePath ?? "";
      downSnapshot = readFileSync(downPath, "utf-8");
      return { output: "down" };
    };

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    expect(downSnapshot).toContain(managedPath);
    expect(existsSync(downPath)).toBe(false);
    expect(existsSync(getStackSecretsDir(stack.id))).toBe(false);
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("returns 500 when cloning fails and logs the failure once", async () => {
    const chunks: string[] = [];
    let activityId: string | null = null;
    const unsubscribe = subscribe((event) => {
      if (
        event.type === "start" &&
        event.activity.title === "Cloning broken-once"
      ) {
        activityId = event.activity.id;
      }
      if (event.type === "output" && event.id === activityId) {
        chunks.push(event.chunk);
      }
    });
    try {
      const res = await app.handle(
        jsonReq(
          "/api/repositories",
          "POST",
          { name: "broken-once", url: "/nonexistent/path-xyz" },
          cookie
        )
      );
      expect(res.status).toBe(500);
    } finally {
      unsubscribe();
    }
    const output = chunks.join("");
    expect(output.match(/Clone failed/g)).toHaveLength(1);
  });

  it("brings live containers down instead of refusing on a stale status", async () => {
    const fixtureDir = initFixtureRepo(["stale"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "stale-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "stale-fixture"
    )!;
    const repoStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db
      .update(stacks)
      .set({ status: "stopped" })
      .where(eq(stacks.id, repoStacks[0].id));
    dockerStub.listContainers = async () => [
      {
        id: "abc",
        name: "stale-web-1",
        image: "nginx:latest",
        state: "running",
        status: "Up",
        ports: [],
        labels: {},
        networks: [],
        createdAt: new Date().toISOString(),
      },
    ];
    const downs: string[] = [];
    dockerStub.downProject = async (options) => {
      downs.push(options.projectName);
      return { output: "down" };
    };

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    expect(downs).toEqual(["stale"]);

    const remaining = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, repo.id));
    expect(remaining).toHaveLength(0);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("syncs away a deployed-status stack when no containers run (status is history, Docker decides)", async () => {
    const fixtureDir = initFixtureRepo(["guarded"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "guarded-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "guarded-fixture"
    )!;
    const repoStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db
      .update(stacks)
      .set({ status: "deployed" })
      .where(eq(stacks.id, repoStacks[0].id));

    rmSync(join(fixtureDir, "stacks", "guarded"), {
      recursive: true,
      force: true,
    });
    execFileSync("git", ["add", "-A"], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "remove guarded",
      ],
      { cwd: fixtureDir }
    );
    dockerStub.listContainers = async () => [];

    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(200);

    const remaining = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(remaining).toHaveLength(0);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("refuses to sync away a stack when the daemon is unreadable (fail-closed)", async () => {
    const fixtureDir = initFixtureRepo(["opaque"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "opaque-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "opaque-fixture"
    )!;

    rmSync(join(fixtureDir, "stacks", "opaque"), {
      recursive: true,
      force: true,
    });
    execFileSync("git", ["add", "-A"], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "remove opaque",
      ],
      { cwd: fixtureDir }
    );

    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(500);

    const remaining = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(remaining).toHaveLength(1);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("refuses to sync away a stack with live containers even if status is stale", async () => {
    const fixtureDir = initFixtureRepo(["live"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "live-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find((r) => r.name === "live-fixture")!;
    const repoStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db
      .update(stacks)
      .set({ status: "stopped" })
      .where(eq(stacks.id, repoStacks[0].id));
    dockerStub.listContainers = async () => [
      {
        id: "abc",
        name: "live-web-1",
        image: "nginx:latest",
        state: "running",
        status: "Up",
        ports: [],
        labels: {},
        networks: [],
        createdAt: new Date().toISOString(),
      },
    ];

    rmSync(join(fixtureDir, "stacks", "live"), {
      recursive: true,
      force: true,
    });
    execFileSync("git", ["add", "-A"], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "remove live",
      ],
      { cwd: fixtureDir }
    );

    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(409);

    const remaining = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(remaining).toHaveLength(1);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("fails hard without deleting rows when bringing a stack down fails", async () => {
    const fixtureDir = initFixtureRepo(["stubborn"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "stubborn-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "stubborn-fixture"
    )!;
    dockerStub.downProject = async () => {
      throw new Error("down blew up");
    };

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(500);

    const remaining = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, repo.id));
    expect(remaining).toHaveLength(1);
    const remainingStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(remainingStacks).toHaveLength(1);
    expect(remainingStacks[0].status).toBe("discovered");

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("refuses to sync away a stack when Docker is unreadable", async () => {
    const fixtureDir = initFixtureRepo(["dark"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "dark-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find((r) => r.name === "dark-fixture")!;
    const repoStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    await db
      .update(stacks)
      .set({ status: "stopped" })
      .where(eq(stacks.id, repoStacks[0].id));
    dockerStub.listContainers = async () => {
      throw new Error("daemon down");
    };

    rmSync(join(fixtureDir, "stacks", "dark"), {
      recursive: true,
      force: true,
    });
    execFileSync("git", ["add", "-A"], { cwd: fixtureDir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-m",
        "remove dark",
      ],
      { cwd: fixtureDir }
    );

    const syncRes = await app.handle(
      jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
    );
    expect(syncRes.status).toBe(500);

    const remaining = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(remaining).toHaveLength(1);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("refuses to delete when the compose file is gone and Docker is unreadable", async () => {
    const fixtureDir = initFixtureRepo(["ghost"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "ghost-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "ghost-fixture"
    )!;
    rmSync(join(getRepoDir(repo.id), "stacks", "ghost"), {
      recursive: true,
      force: true,
    });
    dockerStub.listContainers = async () => {
      throw new Error("daemon down");
    };
    dockerStub.downProject = async (options) => {
      await dockerStub.listContainers(options.projectName);
      return { output: "" };
    };

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(500);

    const remaining = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, repo.id));
    expect(remaining).toHaveLength(1);
    const remainingStacks = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, repo.id));
    expect(remainingStacks).toHaveLength(1);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("deletes when the compose file is gone and no containers remain", async () => {
    const fixtureDir = initFixtureRepo(["vanished"]);
    const addRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "vanished-fixture",
          url: fixtureDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(addRes.status).toBe(201);

    const list = (await (
      await app.handle(req("/api/repositories", { headers: { cookie } }))
    ).json()) as {
      repositories: Array<{ id: string; name: string }>;
    };
    const repo = list.repositories.find(
      (r) => r.name === "vanished-fixture"
    )!;
    rmSync(join(getRepoDir(repo.id), "stacks", "vanished"), {
      recursive: true,
      force: true,
    });
    dockerStub.listContainers = async () => [];
    const seen: string[] = [];
    dockerStub.downProject = async (options) => {
      seen.push(options.projectName);
      await dockerStub.listContainers(options.projectName);
      return { output: "" };
    };

    const delRes = await app.handle(
      req(`/api/repositories/${repo.id}`, {
        method: "DELETE",
        headers: { cookie },
      })
    );
    expect(delRes.status).toBe(200);
    expect(seen).toEqual(["vanished"]);

    const remaining = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, repo.id));
    expect(remaining).toHaveLength(0);

    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("never serializes sshPrivateKey in repository list, detail or create responses", async () => {
    const DUMMY_KEY =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-real-key\n-----END OPENSSH PRIVATE KEY-----\n";
    const WIRE_KEYS = [
      "behindOrigin",
      "branch",
      "checkedAt",
      "createdAt",
      "hasSshKey",
      "headCommit",
      "id",
      "lastSyncedAt",
      "name",
      "originCommit",
      "stacksPath",
      "updatedAt",
      "url",
    ].sort();

    const keyedDir = initFixtureRepo(["keyed-stack"]);
    const plainDir = initFixtureRepo(["plain-stack"]);

    const keyedRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "keyed-repo",
          url: keyedDir,
          branch: "main",
          stacksPath: "stacks",
          sshPrivateKey: DUMMY_KEY,
        },
        cookie
      )
    );
    expect(keyedRes.status).toBe(201);
    const keyedText = await keyedRes.text();
    expect(keyedText).not.toContain("sshPrivateKey");
    expect(keyedText).not.toContain("PRIVATE KEY");
    const keyedBody = JSON.parse(keyedText) as {
      discovered: number;
      repository: Record<string, unknown>;
    };
    expect(keyedBody.discovered).toBe(1);
    expect(Object.keys(keyedBody.repository).sort()).toEqual(WIRE_KEYS);
    expect(keyedBody.repository.hasSshKey).toBe(true);

    const plainRes = await app.handle(
      jsonReq(
        "/api/repositories",
        "POST",
        {
          name: "plain-repo",
          url: plainDir,
          branch: "main",
          stacksPath: "stacks",
        },
        cookie
      )
    );
    expect(plainRes.status).toBe(201);
    const plainText = await plainRes.text();
    expect(plainText).not.toContain("sshPrivateKey");
    expect(plainText).not.toContain("PRIVATE KEY");
    const plainBody = JSON.parse(plainText) as {
      discovered: number;
      repository: Record<string, unknown>;
    };
    expect(Object.keys(plainBody.repository).sort()).toEqual(WIRE_KEYS);
    expect(plainBody.repository.hasSshKey).toBe(false);

    const [storedKeyed] = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, keyedBody.repository.id as string));
    expect(storedKeyed.sshPrivateKey).toBe(DUMMY_KEY);

    const listRes = await app.handle(
      req("/api/repositories", { headers: { cookie } })
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("sshPrivateKey");
    expect(listText).not.toContain("PRIVATE KEY");
    const list = JSON.parse(listText) as {
      repositories: Array<Record<string, unknown>>;
    };
    const listedKeyed = list.repositories.find(
      (r) => r.name === "keyed-repo"
    )!;
    const listedPlain = list.repositories.find(
      (r) => r.name === "plain-repo"
    )!;
    expect(Object.keys(listedKeyed).sort()).toEqual(WIRE_KEYS);
    expect(Object.keys(listedPlain).sort()).toEqual(WIRE_KEYS);
    expect(listedKeyed.hasSshKey).toBe(true);
    expect(listedPlain.hasSshKey).toBe(false);

    for (const [id, hasSshKey] of [
      [keyedBody.repository.id, true],
      [plainBody.repository.id, false],
    ] as Array<[string, boolean]>) {
      const detailRes = await app.handle(
        req(`/api/repositories/${id}`, { headers: { cookie } })
      );
      expect(detailRes.status).toBe(200);
      const detailText = await detailRes.text();
      expect(detailText).not.toContain("sshPrivateKey");
      expect(detailText).not.toContain("PRIVATE KEY");
      const detail = JSON.parse(detailText) as Record<string, unknown>;
      expect(Object.keys(detail).sort()).toEqual(WIRE_KEYS);
      expect(detail.hasSshKey).toBe(hasSshKey);

      const delRes = await app.handle(
        req(`/api/repositories/${id}`, {
          method: "DELETE",
          headers: { cookie },
        })
      );
      expect(delRes.status).toBe(200);
    }

    rmSync(keyedDir, { recursive: true, force: true });
    rmSync(plainDir, { recursive: true, force: true });
  });

  it("returns 404 for an unknown repository detail", async () => {
    const res = await app.handle(
      req("/api/repositories/AAAAAAAAAAAAAAAAAAAAA", {
        headers: { cookie },
      })
    );
    expect(res.status).toBe(404);
  });
});
