import "./setup";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  db,
  deploymentLogs,
  repositories,
  stackEnvVars,
  stacks,
  stackSecrets,
} from "@laber/db";
import { eq, isNull } from "drizzle-orm";
import { app } from "../src/app";
import { getRepoDir, getRepoPinsDir } from "../src/libs/config";
import { ActionFailedError } from "../src/libs/errors";
import { fetchOriginCommit, pullRepo } from "../src/libs/git";
import { setUpstreamDigestResolver } from "../src/libs/image-updates";
import type {
  RepositoryWire,
  StackStateWire,
  StackWire,
} from "../src/libs/wire";
import { dockerStub, resetDockerStub } from "./docker-stub";
import { jsonReq, ownerSession, req } from "./helpers";

const STACK = "state-web";
const OTHER = "state-other";
const COMPOSE = "docker-compose.yaml";

let cookie = "";
let roots: string[] = [];

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

afterEach(async () => {
  setSystemTime();
  resetDockerStub();
  setUpstreamDigestResolver(null);
  const rows = await db.select().from(repositories);
  for (const row of rows) {
    if (!row.name.startsWith("state-test")) continue;
    await db.delete(stacks).where(eq(stacks.repositoryId, row.id));
    await db.delete(repositories).where(eq(repositories.id, row.id));
    rmSync(getRepoDir(row.id), { recursive: true, force: true });
    rmSync(getRepoPinsDir(row.id), { recursive: true, force: true });
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    { cwd: dir, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }
  ).trim();
}

const composeFor = (image: string) =>
  `services:\n  web:\n    image: ${image}\n`;

type Fixture = {
  bare: string;
  push: (message: string, files: Record<string, string>) => string;
  remove: (path: string) => void;
};

function createOrigin(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "laber-state-"));
  roots.push(root);
  const bare = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(work);
  git(root, "init", "--bare", "-b", "main", bare);
  git(work, "init", "-b", "main");
  git(work, "remote", "add", "origin", bare);
  return {
    bare,
    push(message, files) {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(work, path, ".."), { recursive: true });
        writeFileSync(join(work, path), content);
      }
      git(work, "add", "-A");
      git(work, "commit", "-m", message);
      git(work, "push", "origin", "main");
      return git(work, "rev-parse", "HEAD");
    },
    remove(path) {
      git(work, "rm", "-r", path);
      git(work, "commit", "-m", `remove ${path}`);
      git(work, "push", "origin", "main");
    },
  };
}

const composePath = (stack: string) => `stacks/${stack}/${COMPOSE}`;

async function addRepo(url: string): Promise<string> {
  const res = await app.handle(
    jsonReq(
      "/api/repositories",
      "POST",
      { name: `state-test-${crypto.randomUUID()}`, url, branch: "main" },
      cookie
    )
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { repository: { id: string } }).repository
    .id;
}

async function setup() {
  const origin = createOrigin();
  const first = origin.push("initial", {
    [composePath(STACK)]: composeFor("nginx:1"),
    [composePath(OTHER)]: composeFor("redis:1"),
  });
  const repoId = await addRepo(`file://${origin.bare}`);
  return { origin, first, repoId };
}

async function call(path: string, method: string, body: unknown = {}) {
  const res = await app.handle(jsonReq(path, method, body, cookie));
  return { status: res.status, body: (await res.json()) as unknown };
}

async function get<T>(path: string): Promise<T> {
  const res = await app.handle(req(path, { headers: { cookie } }));
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

async function mutate(path: string, method: string, body?: unknown) {
  const res = await call(path, method, body);
  expect(res.status).toBe(200);
  return res.body;
}

const deploy = (name = STACK) =>
  mutate(`/api/stacks/${name}/deploy`, "POST");
const redeploy = (name = STACK) =>
  call(`/api/stacks/${name}/redeploy`, "POST");
const sync = async (repoId: string) =>
  (await mutate(`/api/repositories/${repoId}/sync`, "POST")) as {
    affectedStacks: string[];
  };
const pin = (commit: string | null) =>
  mutate(`/api/stacks/${STACK}/pin`, "PUT", { commit });

type Detail = { stack: StackWire; composeDiff: string | null };
const detail = (name = STACK) => get<Detail>(`/api/stacks/${name}`);

async function stateOf(name = STACK): Promise<StackStateWire> {
  const list = await get<StackWire[]>("/api/stacks");
  const fromList = list.find((stack) => stack.name === name)!.state;
  expect((await detail(name)).stack.state).toEqual(fromList);
  return fromList;
}

const repoWire = (id: string) =>
  get<RepositoryWire>(`/api/repositories/${id}`);

async function stackRow(name = STACK) {
  const [row] = await db
    .select()
    .from(stacks)
    .where(eq(stacks.name, name));
  return row;
}

const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

describe("deployed commit", () => {
  it("is recorded by a successful deploy and survives a failed one and a stop", async () => {
    const { origin, first, repoId } = await setup();
    expect((await stackRow()).deployedCommit).toBeNull();
    await deploy();
    const recorded = await stackRow();
    expect(recorded.deployedCommit).toBe(first);
    expect(recorded.deployedAt).toBeInstanceOf(Date);

    origin.push("bump", { [composePath(STACK)]: composeFor("nginx:2") });
    await sync(repoId);
    later(60_000);
    dockerStub.runComposeCommand = async () => {
      throw new Error("compose failed");
    };
    const failed = await call(`/api/stacks/${STACK}/deploy`, "POST");
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const afterFailure = await stackRow();
    expect(afterFailure.status).toBe("error");
    expect(afterFailure.deployedCommit).toBe(first);
    expect(afterFailure.deployedAt).toEqual(recorded.deployedAt);

    dockerStub.downProject = async () => ({ output: "stopped\n" });
    await mutate(`/api/stacks/${STACK}/stop`, "POST");
    const afterStop = await stackRow();
    expect(afterStop.deployedCommit).toBe(first);
    expect(afterStop.deployedAt).toEqual(recorded.deployedAt);
  });
});

describe("stack state", () => {
  it("reports nulls and nothing pending without a recorded deploy", async () => {
    const { first } = await setup();
    await db.insert(stackEnvVars).values({
      stackId: (await stackRow()).id,
      key: "TOKEN",
      value: "x",
    });
    expect(await stateOf()).toEqual({
      deployedCommit: null,
      deployedShortSha: null,
      deployedAt: null,
      targetCommit: first,
      targetShortSha: first.slice(0, 7),
      pendingCommits: [],
      targetBehindBy: 0,
      composeChanged: false,
      envChanged: [],
      secretsChanged: [],
      newerImages: [],
      behindMain: null,
      incomingCommits: [],
    });
    expect((await detail()).composeDiff).toBeNull();
  });

  it("ignores commits outside the stack folder", async () => {
    const { origin, first, repoId } = await setup();
    await deploy();
    origin.push("other only", {
      [composePath(OTHER)]: composeFor("redis:2"),
    });
    await sync(repoId);

    const before = await stateOf();
    expect(before.deployedCommit).toBe(first);
    expect(before.targetCommit).toBe(first);
    expect(before.pendingCommits).toEqual([]);
    expect(before.composeChanged).toBe(false);

    // Deployed at a HEAD that does not touch the folder.
    await deploy();
    expect((await stackRow()).deployedCommit).not.toBe(first);
    expect((await stateOf()).deployedCommit).toBe(first);
  });

  it("resolves the stack's own commit in a fresh shallow clone", async () => {
    const origin = createOrigin();
    const first = origin.push("initial", {
      [composePath(STACK)]: composeFor("nginx:1"),
    });
    origin.push("unrelated", { "README.md": "hello\n" });
    await addRepo(`file://${origin.bare}`);
    expect((await stateOf()).targetCommit).toBe(first);
  });

  it("lists pending commits newest first with the compose flag and caps them", async () => {
    const { origin, first, repoId } = await setup();
    await deploy();
    const bump = origin.push("bump image", {
      [composePath(STACK)]: composeFor("nginx:2"),
    });
    const config = origin.push("tune config", {
      [`stacks/${STACK}/app.conf`]: "a=1\n",
    });
    await sync(repoId);

    const state = await stateOf();
    expect(state.deployedCommit).toBe(first);
    expect(state.targetCommit).toBe(config);
    expect(
      state.pendingCommits.map(({ sha, shortSha, subject, compose }) => ({
        sha,
        shortSha,
        subject,
        compose,
      }))
    ).toEqual([
      {
        sha: config,
        shortSha: config.slice(0, 7),
        subject: "tune config",
        compose: false,
      },
      {
        sha: bump,
        shortSha: bump.slice(0, 7),
        subject: "bump image",
        compose: true,
      },
    ]);
    expect(Date.parse(state.pendingCommits[0].date!)).not.toBeNaN();
    expect(state.targetBehindBy).toBe(0);
    expect(state.composeChanged).toBe(true);

    for (let i = 0; i < 20; i++) {
      origin.push(`tune ${i}`, {
        [`stacks/${STACK}/app.conf`]: `b=${i}\n`,
      });
    }
    await sync(repoId);
    const capped = (await stateOf()).pendingCommits;
    expect(capped).toHaveLength(20);
    expect(capped[0].subject).toBe("tune 19");
  });

  it("compares a pin that is ahead of or behind the deployed commit", async () => {
    const { origin, first, repoId } = await setup();
    const second = origin.push("second", {
      [composePath(STACK)]: composeFor("nginx:2"),
    });
    const third = origin.push("third", {
      [composePath(STACK)]: composeFor("nginx:3"),
    });
    await sync(repoId);
    await pin(first);
    await deploy();

    await pin(second);
    const ahead = await stateOf();
    expect(ahead.deployedCommit).toBe(first);
    expect(ahead.targetCommit).toBe(second);
    expect(ahead.pendingCommits.map((c) => c.sha)).toEqual([second]);
    expect(ahead.targetBehindBy).toBe(0);
    expect(ahead.behindMain).toBe(1);
    expect(ahead.composeChanged).toBe(true);
    const diff = (await detail()).composeDiff!;
    expect(diff).toContain("-    image: nginx:1");
    expect(diff).toContain("+    image: nginx:2");

    await pin(null);
    await deploy();
    const rolledBack = (await pin(first)) as StackWire;
    expect(rolledBack.state.deployedCommit).toBe(third);
    const behind = await stateOf();
    expect(behind.targetCommit).toBe(first);
    expect(behind.pendingCommits).toEqual([]);
    expect(behind.targetBehindBy).toBe(2);
    expect(behind.behindMain).toBe(2);

    // The list must not depend on the pin tree being on disk.
    rmSync(getRepoPinsDir(repoId), { recursive: true, force: true });
    const list = await get<StackWire[]>("/api/stacks");
    expect(
      list.find((stack) => stack.name === STACK)!.state.composeChanged
    ).toBe(true);
  });

  it("reports and diffs a compose file edited in the checkout, capped at 64 KB", async () => {
    await setup();
    await deploy();
    expect((await stateOf()).composeChanged).toBe(false);
    expect((await detail()).composeDiff).toBeNull();

    const save = (content: string) =>
      mutate(`/api/stacks/${STACK}/compose`, "PUT", { content });
    await save(composeFor("nginx:edited"));
    const state = await stateOf();
    expect(state.composeChanged).toBe(true);
    expect(state.pendingCommits).toEqual([]);
    const { composeDiff } = await detail();
    expect(composeDiff).toContain(`--- a/${COMPOSE}\n+++ b/${COMPOSE}\n`);
    expect(composeDiff).toContain("+    image: nginx:edited");
    expect(composeDiff).not.toContain(tmpdir());

    await save(
      composeFor("nginx:1") + "# größer als erlaubt\n".repeat(8000)
    );
    const capped = (await detail()).composeDiff!;
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(capped)).toBeGreaterThan(63 * 1024);
    expect(capped.endsWith("\n")).toBe(true);
  });

  it("names only env vars and secrets whose value changed after the deploy", async () => {
    await setup();
    const saveEnv = (values: Record<string, string | null>) =>
      mutate(`/api/stacks/${STACK}/env`, "PUT", {
        entries: Object.entries(values).map(([key, value]) => ({
          key,
          value,
          isSecret: false,
        })),
      });
    const saveSecrets = (values: Record<string, string | null>) =>
      mutate(`/api/stacks/${STACK}/secrets`, "PUT", {
        entries: Object.entries(values).map(([name, value]) => ({
          name,
          value,
        })),
      });
    await saveEnv({ KEEP: "1", EDIT: "1", DROP: "1" });
    await saveSecrets({ keep: "1", edit: "1", drop: "1" });
    later(5_000);
    await deploy();
    expect((await stateOf()).envChanged).toEqual([]);

    later(5_000);
    await saveEnv({ KEEP: null, EDIT: "2", ADDED: "1" });
    await saveSecrets({ keep: "1", edit: "2" });
    const state = await stateOf();
    expect(state.envChanged).toEqual(["ADDED", "EDIT"]);
    expect(state.secretsChanged).toEqual(["edit"]);
    const { id } = await stackRow();
    expect(
      await db
        .select()
        .from(stackSecrets)
        .where(eq(stackSecrets.stackId, id))
    ).toHaveLength(2);

    later(5_000);
    await deploy();
    const deployed = await stateOf();
    expect(deployed.envChanged).toEqual([]);
    expect(deployed.secretsChanged).toEqual([]);
  });

  it("keeps an env edit made while the deploy runs as pending", async () => {
    await setup();
    dockerStub.runComposeCommand = async () => {
      later(5_000);
      await mutate(`/api/stacks/${STACK}/env`, "PUT", {
        entries: [{ key: "LATE", value: "1", isSecret: false }],
      });
      later(5_000);
      return { output: "deployed\n" };
    };
    await deploy();
    expect((await stateOf()).envChanged).toEqual(["LATE"]);
  });

  it("claims nothing when the deployed commit is gone from the repository", async () => {
    await setup();
    const lost = "a".repeat(40);
    await db
      .update(stacks)
      .set({ deployedCommit: lost, deployedAt: new Date() })
      .where(eq(stacks.name, STACK));
    const state = await stateOf();
    expect(state.deployedCommit).toBe(lost);
    expect(state.pendingCommits).toEqual([]);
    expect(state.composeChanged).toBe(false);
  });
});

describe("newer images", () => {
  const digest = (char: string) => `sha256:${char.repeat(64)}`;
  let held = digest("a");

  beforeEach(() => {
    held = digest("a");
    dockerStub.inspectImage = async () => ({
      repoTags: [],
      repoDigests: [`nginx@${held}`, `redis@${digest("b")}`],
    });
  });

  it("names the service until a pull brings the image", async () => {
    setUpstreamDigestResolver(async () => digest("b"));
    await setup();
    expect((await stateOf()).newerImages).toEqual(["web"]);
    expect((await stateOf(OTHER)).newerImages).toEqual([]);

    dockerStub.runComposeCommand = async () => {
      held = digest("b");
      return { output: "pulled\n" };
    };
    await mutate(`/api/stacks/${STACK}/pull`, "POST");
    expect((await stateOf()).newerImages).toEqual([]);
  });

  it("checks again after a deploy", async () => {
    setUpstreamDigestResolver(async () => digest("b"));
    await setup();
    expect((await stateOf()).newerImages).toEqual(["web"]);
    dockerStub.runComposeCommand = async () => {
      held = digest("b");
      return { output: "deployed\n" };
    };
    await deploy();
    expect((await stateOf()).newerImages).toEqual([]);
  });

  it("resolves the image with the stack's variables", async () => {
    const asked: string[] = [];
    setUpstreamDigestResolver(async ({ tag }) => {
      asked.push(tag);
      return digest("b");
    });
    await setup();
    await mutate(`/api/stacks/${STACK}/compose`, "PUT", {
      content: composeFor("nginx:${TAG:-1}"),
    });
    await mutate(`/api/stacks/${STACK}/env`, "PUT", {
      entries: [{ key: "TAG", value: "9", isSecret: false }],
    });
    expect((await stateOf()).newerImages).toEqual(["web"]);
    expect(asked).toContain("9");
    expect(asked).not.toContain("");
  });

  it("answers within one budget while no registry responds", async () => {
    setUpstreamDigestResolver(() => new Promise(() => {}));
    await setup();
    const started = performance.now();
    const list = await get<StackWire[]>("/api/stacks");
    expect(performance.now() - started).toBeLessThan(7_000);
    for (const { state } of list) expect(state.newerImages).toEqual([]);
  });
});

describe("repository origin state", () => {
  it("caches the origin check, expires it and drops it after a sync", async () => {
    const { origin, first, repoId } = await setup();
    const initial = await repoWire(repoId);
    expect(initial.headCommit).toBe(first);
    expect(initial.originCommit).toBe(first);
    expect(initial.behindOrigin).toBe(0);
    expect(Date.parse(initial.checkedAt!)).not.toBeNaN();

    const bump = origin.push("bump", {
      [composePath(STACK)]: composeFor("nginx:2"),
    });
    const other = origin.push("other", {
      [composePath(OTHER)]: composeFor("redis:2"),
    });
    expect(await repoWire(repoId)).toEqual(initial);

    later(6 * 60_000);
    const [stale, sameCheck] = await Promise.all([
      repoWire(repoId),
      repoWire(repoId),
    ]);
    expect(sameCheck).toEqual(stale);
    expect(stale.headCommit).toBe(first);
    expect(stale.originCommit).toBe(other);
    expect(stale.behindOrigin).toBe(2);
    const listed = await get<{ repositories: RepositoryWire[] }>(
      "/api/repositories"
    );
    expect(listed.repositories.find((r) => r.id === repoId)).toEqual(
      stale
    );

    const state = await stateOf();
    expect(
      state.incomingCommits.map(({ sha, compose }) => ({ sha, compose }))
    ).toEqual([{ sha: bump, compose: true }]);
    expect(state.targetCommit).toBe(first);
    expect(
      (await stateOf(OTHER)).incomingCommits.map((c) => c.sha)
    ).toEqual([other]);

    const last = origin.push("last", { "README.md": "hi\n" });
    await sync(repoId);
    const synced = await repoWire(repoId);
    expect(synced.headCommit).toBe(last);
    expect(synced.originCommit).toBe(last);
    expect(synced.behindOrigin).toBe(0);
    expect((await stateOf()).incomingCommits).toEqual([]);
  });

  it("keeps the last good value when the remote is unreachable", async () => {
    const { origin, repoId } = await setup();
    origin.push("bump", { [composePath(STACK)]: composeFor("nginx:2") });
    later(6 * 60_000);
    const good = await repoWire(repoId);
    expect(good.behindOrigin).toBe(1);

    renameSync(origin.bare, `${origin.bare}.gone`);
    later(6 * 60_000);
    expect(await repoWire(repoId)).toEqual(good);
    expect((await stateOf()).incomingCommits).toHaveLength(1);
  });

  it("reports nulls when the origin was never reachable", async () => {
    const id = crypto.randomUUID().replaceAll("-", "").slice(0, 21);
    await db.insert(repositories).values({
      id,
      name: `state-test-${crypto.randomUUID()}`,
      url: "file:///nonexistent/repo.git",
    });
    expect(await repoWire(id)).toMatchObject({
      headCommit: null,
      originCommit: null,
      behindOrigin: null,
      checkedAt: null,
    });
  });

  it("fetches without touching the refs a concurrent pull relies on", async () => {
    const { origin, first, repoId } = await setup();
    const dir = getRepoDir(repoId);
    const fetchHead = join(dir, ".git", "FETCH_HEAD");
    const readFetchHead = () =>
      existsSync(fetchHead) ? readFileSync(fetchHead, "utf-8") : null;
    const before = readFetchHead();
    const pushed = origin.push("bump", { "README.md": "x\n" });

    expect(await fetchOriginCommit(dir, "main", undefined, 10_000)).toBe(
      pushed
    );
    expect(git(dir, "rev-parse", "origin/main")).toBe(first);
    expect(readFetchHead()).toBe(before);
  });

  it("gives up on a remote that never answers", async () => {
    const { repoId } = await setup();
    const dir = getRepoDir(repoId);
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    try {
      git(
        dir,
        "remote",
        "set-url",
        "origin",
        `http://user:hunter2@127.0.0.1:${server.port}/x.git`
      );
      const started = performance.now();
      await expect(
        fetchOriginCommit(dir, "main", undefined, 500)
      ).rejects.toThrow("timed out");
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      server.stop(true);
    }
    const error = await fetchOriginCommit(
      dir,
      "main",
      undefined,
      10_000
    ).catch((e: Error) => e.message);
    expect(error).not.toContain("hunter2");
  });
});

describe("pullRepo", () => {
  it("gives up on a remote that never answers and hides credentials", async () => {
    const { repoId } = await setup();
    const dir = getRepoDir(repoId);
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    const pull = (timeoutMs: number) =>
      pullRepo(dir, undefined, timeoutMs).then(
        () => "",
        (e: Error) => e.message
      );
    try {
      git(
        dir,
        "remote",
        "set-url",
        "origin",
        `http://user:hunter2@127.0.0.1:${server.port}/x.git`
      );
      const started = performance.now();
      expect(await pull(500)).toContain("timed out");
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      server.stop(true);
    }
    const error = await pull(10_000);
    expect(error).toContain("127.0.0.1");
    expect(error).not.toContain("hunter2");
  });
});

type ComposeCall = { command: string[]; compose: string };

function recordCompose(
  respond: (command: string[]) => void = () => {}
): ComposeCall[] {
  const calls: ComposeCall[] = [];
  dockerStub.runComposeCommand = async (path, command) => {
    calls.push({ command, compose: readFileSync(path, "utf-8") });
    respond(command);
    return { output: `${command[0]} ok\n` };
  };
  return calls;
}

const logsOf = async (stackId: string) =>
  (
    await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stackId))
  ).filter((log) => log.action === "redeploy");

describe("POST /api/stacks/:name/redeploy", () => {
  it("syncs the source, pulls the images and recreates the containers", async () => {
    const { origin, repoId } = await setup();
    await deploy();
    const bump = origin.push("bump", {
      [composePath(STACK)]: composeFor("nginx:2"),
    });
    later(6 * 60_000);
    expect((await repoWire(repoId)).behindOrigin).toBe(1);

    const calls = recordCompose();
    const res = await redeploy();
    expect(res.status).toBe(200);
    expect(Object.keys(res.body as object)).toEqual(["output"]);
    const { output } = res.body as { output: string };
    expect(output).toContain("Pull complete");
    expect(output).toContain(`Deploying commit ${bump}`);
    expect(output).toEndWith("pull ok\nup ok\n");
    expect(calls).toEqual([
      {
        command: ["pull", "--ignore-buildable"],
        compose: composeFor("nginx:2"),
      },
      { command: ["up", "-d"], compose: composeFor("nginx:2") },
    ]);

    const row = await stackRow();
    expect(row.status).toBe("deployed");
    expect(row.deployedCommit).toBe(bump);
    expect((await logsOf(row.id)).map((log) => log.status)).toEqual([
      "success",
    ]);
    const synced = await repoWire(repoId);
    expect(synced.headCommit).toBe(bump);
    expect(synced.behindOrigin).toBe(0);
    expect((await stateOf()).pendingCommits).toEqual([]);
  });

  it("deploys a pinned stack from its pin without touching the checkout", async () => {
    const { origin, first, repoId } = await setup();
    await pin(first);
    origin.push("bump", { [composePath(STACK)]: composeFor("nginx:2") });

    const calls = recordCompose();
    expect((await redeploy()).status).toBe(200);
    expect(calls).toEqual([
      {
        command: ["pull", "--ignore-buildable"],
        compose: composeFor("nginx:1"),
      },
      { command: ["up", "-d"], compose: composeFor("nginx:1") },
    ]);
    expect(git(getRepoDir(repoId), "rev-parse", "HEAD")).toBe(first);
    const row = await stackRow();
    expect(row.deployedCommit).toBe(first);
    expect(row.deployedPinCommit).toBe(first);
  });

  it("stops before up when the image pull fails and keeps the deployed commit", async () => {
    const { origin, first } = await setup();
    await deploy();
    const { deployedAt } = await stackRow();
    origin.push("bump", { [composePath(STACK)]: composeFor("nginx:2") });
    later(60_000);

    const calls = recordCompose(() => {
      throw new ActionFailedError("Compose pull failed");
    });
    const downs: string[] = [];
    dockerStub.downProject = async ({ projectName }) => {
      downs.push(projectName);
      return { output: "" };
    };
    const res = await redeploy();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      type: "ACTION_FAILED",
      code: "ACTION_FAILED",
      title: "Internal Server Error",
      status: 500,
      detail: `Redeploying ${STACK} failed`,
    });
    expect(calls.map((c) => c.command)).toEqual([
      ["pull", "--ignore-buildable"],
    ]);
    expect(downs).toEqual([]);

    const row = await stackRow();
    expect(row.status).toBe("error");
    expect(row.deployedCommit).toBe(first);
    expect(row.deployedAt).toEqual(deployedAt);
    const [log] = await logsOf(row.id);
    expect(log.status).toBe("error");
    expect(log.output).toContain("Compose pull failed");
  });

  it("rebuilds services that are built from the repository", async () => {
    const { origin } = await setup();
    origin.push("build", {
      [composePath(STACK)]:
        "services:\n  web:\n    image: local/web:1\n    build: .\n",
    });
    const calls = recordCompose();
    expect((await redeploy()).status).toBe(200);
    expect(calls.map((c) => c.command)).toEqual([
      ["pull", "--ignore-buildable"],
      ["build"],
      ["up", "-d"],
    ]);
  });

  it("runs no compose command when the source cannot be synced", async () => {
    const { origin, first } = await setup();
    await deploy();
    renameSync(origin.bare, `${origin.bare}.gone`);
    const calls = recordCompose();
    expect((await redeploy()).status).toBe(500);
    expect(calls).toEqual([]);
    const row = await stackRow();
    expect(row.status).toBe("error");
    expect(row.deployedCommit).toBe(first);
  });

  it("reports a stack that the repository no longer contains", async () => {
    const { origin } = await setup();
    const { id } = await stackRow();
    origin.remove(`stacks/${STACK}`);
    dockerStub.listContainers = async () => [];
    const calls = recordCompose();
    const res = await redeploy();
    expect(res.status).toBe(404);
    expect((res.body as { detail: string }).detail).toContain(
      `stack ${STACK} no longer exists`
    );
    expect(calls).toEqual([]);
    expect(await stackRow()).toBeUndefined();
    expect(await logsOf(id)).toEqual([]);
    const orphaned = await db
      .select()
      .from(deploymentLogs)
      .where(isNull(deploymentLogs.stackId));
    expect(
      orphaned.some(
        (log) =>
          log.action === "redeploy" &&
          log.status === "error" &&
          log.output?.includes(`stack ${STACK} no longer exists`)
      )
    ).toBe(true);
  });

  it("serializes with a concurrent sync and keeps the checkout still meanwhile", async () => {
    const { origin, first, repoId } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let pulling!: () => void;
    const pullStarted = new Promise<void>(
      (resolve) => (pulling = resolve)
    );
    dockerStub.runComposeCommand = async (_path, command) => {
      if (command.includes("pull")) {
        pulling();
        await gate;
      }
      return { output: "ok\n" };
    };
    const running = redeploy();
    await pullStarted;
    const second = origin.push("bump", {
      [composePath(STACK)]: composeFor("nginx:2"),
    });
    let synced = false;
    const syncing = sync(repoId).then((result) => {
      synced = true;
      return result;
    });
    await Bun.sleep(300);
    expect(synced).toBe(false);
    expect(git(getRepoDir(repoId), "rev-parse", "HEAD")).toBe(first);

    release();
    expect((await running).status).toBe(200);
    // Relative to the redeploy that finished first.
    expect((await syncing).affectedStacks).toEqual([STACK]);
    expect((await stackRow()).deployedCommit).toBe(first);
    expect(git(getRepoDir(repoId), "rev-parse", "HEAD")).toBe(second);
  });
});

describe("affected stacks of a sync", () => {
  it("names only the stacks that the sync gave new work", async () => {
    const { origin, first, repoId } = await setup();
    await deploy();
    await deploy(OTHER);
    expect((await sync(repoId)).affectedStacks).toEqual([]);

    origin.push("bump", { [composePath(STACK)]: composeFor("nginx:2") });
    expect((await sync(repoId)).affectedStacks).toEqual([STACK]);
    // Still pending, but not because of this sync.
    expect((await sync(repoId)).affectedStacks).toEqual([]);

    origin.push("docs", { "README.md": "hi\n" });
    expect((await sync(repoId)).affectedStacks).toEqual([]);

    await pin(first);
    origin.push("both", {
      [composePath(STACK)]: composeFor("nginx:3"),
      [composePath(OTHER)]: composeFor("redis:2"),
    });
    expect((await sync(repoId)).affectedStacks).toEqual([OTHER, STACK]);
  });
});
