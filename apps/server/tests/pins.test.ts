import "./setup";
import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { db, deploymentLogs, repositories, stacks } from "@laber/db";
import { eq } from "drizzle-orm";
import { app } from "../src/app";
import { ownerSession, req, jsonReq } from "./helpers";
import {
  getPinTreeDir,
  getRepoDir,
  getRepoPinsDir,
} from "../src/libs/config";
import { subscribe } from "../src/libs/activity";
import { dockerStub, resetDockerStub } from "./docker-stub";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

afterEach(async () => {
  resetDockerStub();
  const rows = await db.select().from(repositories);
  for (const row of rows) {
    if (!row.name.startsWith("pin-test-")) continue;
    await db.delete(stacks).where(eq(stacks.repositoryId, row.id));
    await db.delete(repositories).where(eq(repositories.id, row.id));
    rmSync(getRepoDir(row.id), { recursive: true, force: true });
    rmSync(getRepoPinsDir(row.id), { recursive: true, force: true });
  }
});

function git(dir: string, args: string[]) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf-8" }).trim();
}

function commitAll(dir: string, message: string): string {
  git(dir, ["add", "-A"]);
  git(dir, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-m",
    message,
  ]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function writeCompose(dir: string, stack: string, image: string) {
  const stackDir = join(dir, "stacks", stack);
  mkdirSync(stackDir, { recursive: true });
  writeFileSync(
    join(stackDir, "docker-compose.yaml"),
    `services:\n  web:\n    image: ${image}\n`
  );
}

type PinFixture = {
  dir: string;
  c1: string;
  c2: string;
  c3: string;
};

function initPinFixture(): PinFixture {
  const dir = mkdtempSync(join(tmpdir(), "laber-pin-fixture-"));
  git(dir, ["init", "-b", "main"]);
  writeCompose(dir, "pin-monitoring", "nginx:initial");
  writeCompose(dir, "pin-arr", "nginx:arr-1");
  const c1 = commitAll(dir, "initial stacks");
  writeCompose(dir, "pin-monitoring", "nginx:pinned");
  const c2 = commitAll(dir, "monitoring pinned");
  writeCompose(dir, "pin-monitoring", "nginx:latest");
  writeCompose(dir, "pin-arr", "nginx:arr-2");
  const c3 = commitAll(dir, "latest stacks");
  return { dir, c1, c2, c3 };
}

async function addFixtureRepo(name: string, dir: string) {
  const res = await app.handle(
    jsonReq(
      "/api/repositories",
      "POST",
      {
        name,
        url: `file://${dir}`,
        branch: "main",
        stacksPath: "stacks",
      },
      cookie
    )
  );
  expect(res.status).toBe(201);
  const list = (await (
    await app.handle(req("/api/repositories", { headers: { cookie } }))
  ).json()) as {
    repositories: Array<{ id: string; name: string }>;
    stacks: Array<{ name: string; repositoryId: string }>;
  };
  return {
    repo: list.repositories.find((r) => r.name === name)!,
    stacks: list.stacks.filter(
      (s) =>
        s.repositoryId ===
        list.repositories.find((r) => r.name === name)!.id
    ),
  };
}

async function setPin(name: string, commit: string | null) {
  return app.handle(
    jsonReq(`/api/stacks/${name}/pin`, "PUT", { commit }, cookie)
  );
}

describe("per-stack commit pins", () => {
  it("pins a stack to an older commit and deploys pinned vs unpinned stacks in the same repo", async () => {
    const fixture = initPinFixture();
    try {
      const { repo } = await addFixtureRepo(
        "pin-test-repo-main",
        fixture.dir
      );
      const stacksBefore = await db
        .select()
        .from(stacks)
        .where(eq(stacks.repositoryId, repo.id));
      const monitoring = stacksBefore.find(
        (s) => s.name === "pin-monitoring"
      )!;
      const arr = stacksBefore.find((s) => s.name === "pin-arr")!;
      expect(monitoring.pinnedCommit).toBeNull();
      expect(arr.pinnedCommit).toBeNull();

      // Full clone HEAD should be c3.
      expect(git(getRepoDir(repo.id), ["rev-parse", "HEAD"])).toBe(
        fixture.c3
      );

      const pinRes = await setPin("pin-monitoring", fixture.c2);
      expect(pinRes.status).toBe(200);
      const pinnedWire = (await pinRes.json()) as {
        pinnedCommit: string;
        presentInMain: boolean;
      };
      expect(pinnedWire.pinnedCommit).toBe(fixture.c2);
      expect(pinnedWire.presentInMain).toBe(true);

      const pinDir = getPinTreeDir(repo.id, fixture.c2);
      expect(existsSync(pinDir)).toBe(true);
      expect(
        readFileSync(
          join(pinDir, "stacks", "pin-monitoring", "docker-compose.yaml"),
          "utf-8"
        )
      ).toContain("nginx:pinned");
      expect(git(getRepoDir(repo.id), ["rev-parse", "HEAD"])).toBe(
        fixture.c3
      );

      const detailRes = await app.handle(
        req("/api/stacks/pin-monitoring", { headers: { cookie } })
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        stack: { pinnedCommit: string; presentInMain: boolean };
        composeRaw: string;
        detectedEnvVars: string[];
        pin: {
          commit: string;
          shortSha: string;
          subject: string;
          date: string;
          behindBy: number;
          presentInMain: boolean;
        };
      };
      expect(detail.stack.pinnedCommit).toBe(fixture.c2);
      expect(detail.composeRaw).toContain("nginx:pinned");
      expect(detail.pin.commit).toBe(fixture.c2);
      expect(detail.pin.shortSha).toBe(fixture.c2.slice(0, 7));
      expect(detail.pin.subject).toBe("monitoring pinned");
      expect(Number.isNaN(Date.parse(detail.pin.date))).toBe(false);
      expect(detail.pin.behindBy).toBe(1);
      expect(detail.pin.presentInMain).toBe(true);

      const commitsRes = await app.handle(
        req("/api/stacks/pin-monitoring/commits", {
          headers: { cookie },
        })
      );
      expect(commitsRes.status).toBe(200);
      const commitsBody = (await commitsRes.json()) as {
        commits: Array<{ sha: string; subject: string }>;
      };
      expect(commitsBody.commits.some((c) => c.sha === fixture.c2)).toBe(
        true
      );
      expect(commitsBody.commits.some((c) => c.sha === fixture.c3)).toBe(
        true
      );

      let deployedContent = "";
      dockerStub.runComposeCommand = async (composePathArg) => {
        deployedContent = readFileSync(composePathArg, "utf-8");
        return { output: "deployed\n" };
      };

      const activities: string[] = [];
      const unsubscribe = subscribe((event) => {
        if (event.type === "output") activities.push(event.chunk);
      });
      try {
        const deployPinned = await app.handle(
          jsonReq("/api/stacks/pin-monitoring/deploy", "POST", {}, cookie)
        );
        expect(deployPinned.status).toBe(200);
        expect(deployedContent).toContain("nginx:pinned");
        expect(deployedContent).not.toContain("nginx:latest");

        const deployUnpinned = await app.handle(
          jsonReq("/api/stacks/pin-arr/deploy", "POST", {}, cookie)
        );
        expect(deployUnpinned.status).toBe(200);
        expect(deployedContent).toContain("nginx:arr-2");
      } finally {
        unsubscribe();
      }
      expect(activities.join("")).toContain(fixture.c2);
      expect(activities.join("")).toContain(fixture.c3);

      const monitoringLogs = await db
        .select()
        .from(deploymentLogs)
        .where(eq(deploymentLogs.stackId, monitoring.id));
      expect(
        monitoringLogs.some((log) =>
          (log.output ?? "").includes(fixture.c2)
        )
      ).toBe(true);
      const arrLogs = await db
        .select()
        .from(deploymentLogs)
        .where(eq(deploymentLogs.stackId, arr.id));
      expect(
        arrLogs.some((log) => (log.output ?? "").includes(fixture.c3))
      ).toBe(true);

      // Restart/stop resolve the pin tree as well.
      let restartPath = "";
      dockerStub.runComposeCommand = async (composePathArg) => {
        restartPath = composePathArg;
        return { output: "restarted\n" };
      };
      const restartRes = await app.handle(
        jsonReq("/api/stacks/pin-monitoring/restart", "POST", {}, cookie)
      );
      expect(restartRes.status).toBe(200);
      expect(readFileSync(restartPath, "utf-8")).toContain("nginx:pinned");

      let stopPath = "";
      dockerStub.downProject = async (options) => {
        stopPath = options.composePath ?? "";
        return { output: "stopped\n" };
      };
      const stopRes = await app.handle(
        jsonReq("/api/stacks/pin-monitoring/stop", "POST", {}, cookie)
      );
      expect(stopRes.status).toBe(200);
      expect(readFileSync(stopPath, "utf-8")).toContain("nginx:pinned");
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed, branch and unknown SHAs without pinning or leaving trees", async () => {
    const fixture = initPinFixture();
    try {
      const { repo } = await addFixtureRepo(
        "pin-test-repo-invalid",
        fixture.dir
      );
      const [stack] = await db
        .select()
        .from(stacks)
        .where(eq(stacks.name, "pin-monitoring"));
      expect(stack.repositoryId).toBe(repo.id);

      for (const bad of [
        "main",
        "HEAD",
        fixture.c2.slice(0, 12),
        `${fixture.c2}0`,
        "z".repeat(40),
      ]) {
        const res = await setPin("pin-monitoring", bad);
        expect(res.status).toBe(422);
        expect(res.headers.get("content-type")).toBe(
          "application/problem+json"
        );
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe("validation");
        const [row] = await db
          .select()
          .from(stacks)
          .where(eq(stacks.id, stack.id));
        expect(row.pinnedCommit).toBeNull();
      }

      const unknown = "f".repeat(40);
      const unknownRes = await setPin("pin-monitoring", unknown);
      expect(unknownRes.status).toBe(400);
      const unknownBody = (await unknownRes.json()) as { detail: string };
      expect(unknownBody.detail).toContain(unknown);
      const [row] = await db
        .select()
        .from(stacks)
        .where(eq(stacks.id, stack.id));
      expect(row.pinnedCommit).toBeNull();
      expect(existsSync(getPinTreeDir(repo.id, unknown))).toBe(false);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("keeps a pinned stack that vanished from main, marks it absent, unpins to HEAD and prunes trees", async () => {
    const fixture = initPinFixture();
    try {
      const { repo } = await addFixtureRepo(
        "pin-test-repo-sync",
        fixture.dir
      );
      const [monitoring] = await db
        .select()
        .from(stacks)
        .where(eq(stacks.name, "pin-monitoring"));

      expect((await setPin("pin-monitoring", fixture.c2)).status).toBe(
        200
      );
      expect((await setPin("pin-arr", fixture.c2)).status).toBe(200);
      const sharedTree = getPinTreeDir(repo.id, fixture.c2);
      expect(existsSync(sharedTree)).toBe(true);

      rmSync(join(fixture.dir, "stacks", "pin-monitoring"), {
        recursive: true,
        force: true,
      });
      const c4 = commitAll(fixture.dir, "remove monitoring from main");

      const syncRes = await app.handle(
        jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
      );
      expect(syncRes.status).toBe(200);
      const syncBody = (await syncRes.json()) as {
        removedStacks: string[];
        newStacks: number;
      };
      expect(syncBody.removedStacks).toEqual([]);
      expect(syncBody.newStacks).toBe(0);

      const rowsAfterSync = await db
        .select()
        .from(stacks)
        .where(eq(stacks.repositoryId, repo.id));
      expect(rowsAfterSync.some((s) => s.id === monitoring.id)).toBe(true);
      const monitoringRow = rowsAfterSync.find(
        (s) => s.id === monitoring.id
      )!;
      expect(monitoringRow.pinnedCommit).toBe(fixture.c2);
      expect(existsSync(sharedTree)).toBe(true);

      const detailRes = await app.handle(
        req("/api/stacks/pin-monitoring", { headers: { cookie } })
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        stack: { presentInMain: boolean; pinnedCommit: string };
        pin: { presentInMain: boolean; behindBy: number };
        composeRaw: string;
      };
      expect(detail.stack.presentInMain).toBe(false);
      expect(detail.pin.presentInMain).toBe(false);
      expect(detail.pin.behindBy).toBe(2);
      expect(detail.composeRaw).toContain("nginx:pinned");

      // Unpin one of two stacks sharing the tree: tree stays referenced.
      const unpinOne = await setPin("pin-arr", null);
      expect(unpinOne.status).toBe(200);
      expect(
        ((await unpinOne.json()) as { pinnedCommit: string | null })
          .pinnedCommit
      ).toBeNull();
      expect(existsSync(sharedTree)).toBe(true);

      const unpinRes = await setPin("pin-monitoring", null);
      expect(unpinRes.status).toBe(200);
      const unpinBody = (await unpinRes.json()) as {
        pinnedCommit: string | null;
      };
      expect(unpinBody.pinnedCommit).toBeNull();
      expect(existsSync(sharedTree)).toBe(false);

      // Unpinned now follows HEAD: next sync removes it because main dropped it.
      dockerStub.listContainers = async () => [];
      const sync2 = await app.handle(
        jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
      );
      expect(sync2.status).toBe(200);
      const sync2Body = (await sync2.json()) as {
        removedStacks: string[];
      };
      expect(sync2Body.removedStacks).toEqual(["pin-monitoring"]);
      expect(git(getRepoDir(repo.id), ["rev-parse", "HEAD"])).toBe(c4);
      const remaining = await db
        .select()
        .from(stacks)
        .where(eq(stacks.id, monitoring.id));
      expect(remaining).toHaveLength(0);

      // Repository delete removes any remaining pin trees.
      expect((await setPin("pin-arr", fixture.c2)).status).toBe(200);
      expect(existsSync(getPinTreeDir(repo.id, fixture.c2))).toBe(true);
      const delRes = await app.handle(
        req(`/api/repositories/${repo.id}`, {
          method: "DELETE",
          headers: { cookie },
        })
      );
      expect(delRes.status).toBe(200);
      expect(existsSync(getRepoPinsDir(repo.id))).toBe(false);
      const repoRows = await db
        .select()
        .from(repositories)
        .where(eq(repositories.id, repo.id));
      expect(repoRows).toHaveLength(0);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("rejects pinning to a commit where the stack does not exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laber-pin-missing-"));
    try {
      git(dir, ["init", "-b", "main"]);
      writeCompose(dir, "pin-other", "nginx:other");
      const before = commitAll(dir, "before stack exists");
      writeCompose(dir, "pin-later", "nginx:later");
      commitAll(dir, "add stack");

      const { repo } = await addFixtureRepo(
        "pin-test-repo-missing-stack",
        dir
      );
      const [stack] = await db
        .select()
        .from(stacks)
        .where(eq(stacks.name, "pin-later"));
      expect(stack).toBeDefined();

      const res = await setPin("pin-later", before);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { detail: string };
      expect(body.detail).toContain("pin-later");
      const [row] = await db
        .select()
        .from(stacks)
        .where(eq(stacks.id, stack.id));
      expect(row.pinnedCommit).toBeNull();
      expect(row.composeFile).toBe("docker-compose.yaml");
      expect(existsSync(getPinTreeDir(repo.id, before))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-resolves the compose file when pinning to an older filename and unpinning to main", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laber-pin-rename-"));
    try {
      git(dir, ["init", "-b", "main"]);
      const stackDir = join(dir, "stacks", "pin-rename");
      mkdirSync(stackDir, { recursive: true });
      writeFileSync(
        join(stackDir, "docker-compose.yaml"),
        "services:\n  web:\n    image: nginx:old\n"
      );
      const old = commitAll(dir, "old filename");
      rmSync(join(stackDir, "docker-compose.yaml"));
      writeFileSync(
        join(stackDir, "compose.yaml"),
        "services:\n  web:\n    image: nginx:new\n"
      );
      commitAll(dir, "rename compose file");

      const { repo } = await addFixtureRepo(
        "pin-test-repo-rename-compose",
        dir
      );
      const [initial] = await db
        .select()
        .from(stacks)
        .where(eq(stacks.name, "pin-rename"));
      expect(initial.composeFile).toBe("compose.yaml");

      const pinRes = await setPin("pin-rename", old);
      expect(pinRes.status).toBe(200);
      const pinned = (await pinRes.json()) as {
        pinnedCommit: string;
        composeFile: string;
      };
      expect(pinned.pinnedCommit).toBe(old);
      expect(pinned.composeFile).toBe("docker-compose.yaml");

      let deployedContent = "";
      dockerStub.runComposeCommand = async (composePathArg) => {
        deployedContent = readFileSync(composePathArg, "utf-8");
        return { output: "deployed\n" };
      };
      const deployPinned = await app.handle(
        jsonReq("/api/stacks/pin-rename/deploy", "POST", {}, cookie)
      );
      expect(deployPinned.status).toBe(200);
      expect(deployedContent).toContain("nginx:old");

      const syncRes = await app.handle(
        jsonReq(`/api/repositories/${repo.id}/sync`, "POST", {}, cookie)
      );
      expect(syncRes.status).toBe(200);
      const [afterSync] = await db
        .select()
        .from(stacks)
        .where(eq(stacks.name, "pin-rename"));
      expect(afterSync.composeFile).toBe("docker-compose.yaml");

      const unpinRes = await setPin("pin-rename", null);
      expect(unpinRes.status).toBe(200);
      const unpinned = (await unpinRes.json()) as {
        pinnedCommit: string | null;
        composeFile: string;
      };
      expect(unpinned.pinnedCommit).toBeNull();
      expect(unpinned.composeFile).toBe("compose.yaml");

      const deployUnpinned = await app.handle(
        jsonReq("/api/stacks/pin-rename/deploy", "POST", {}, cookie)
      );
      expect(deployUnpinned.status).toBe(200);
      expect(deployedContent).toContain("nginx:new");
      expect(existsSync(getPinTreeDir(repo.id, old))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the last-deployed pin tree through re-pin and unpin until a successful redeploy or stop", async () => {
    const fixture = initPinFixture();
    try {
      const { repo } = await addFixtureRepo(
        "pin-test-repo-keep-deployed-tree",
        fixture.dir
      );
      const c2Tree = getPinTreeDir(repo.id, fixture.c2);
      const c3Tree = getPinTreeDir(repo.id, fixture.c3);

      expect((await setPin("pin-monitoring", fixture.c2)).status).toBe(
        200
      );
      const deployPinned = await app.handle(
        jsonReq("/api/stacks/pin-monitoring/deploy", "POST", {}, cookie)
      );
      expect(deployPinned.status).toBe(200);
      expect(existsSync(c2Tree)).toBe(true);

      expect((await setPin("pin-monitoring", fixture.c3)).status).toBe(
        200
      );
      expect(existsSync(c2Tree)).toBe(true);
      expect(existsSync(c3Tree)).toBe(true);

      expect((await setPin("pin-monitoring", null)).status).toBe(200);
      expect(existsSync(c2Tree)).toBe(true);
      expect(existsSync(c3Tree)).toBe(false);

      const deployUnpinned = await app.handle(
        jsonReq("/api/stacks/pin-monitoring/deploy", "POST", {}, cookie)
      );
      expect(deployUnpinned.status).toBe(200);
      expect(existsSync(c2Tree)).toBe(false);

      expect((await setPin("pin-monitoring", fixture.c2)).status).toBe(
        200
      );
      expect(
        (
          await app.handle(
            jsonReq(
              "/api/stacks/pin-monitoring/deploy",
              "POST",
              {},
              cookie
            )
          )
        ).status
      ).toBe(200);
      expect((await setPin("pin-monitoring", null)).status).toBe(200);
      expect(existsSync(c2Tree)).toBe(true);
      const stopRes = await app.handle(
        jsonReq("/api/stacks/pin-monitoring/stop", "POST", {}, cookie)
      );
      expect(stopRes.status).toBe(200);
      expect(existsSync(c2Tree)).toBe(false);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("preserves unreferenced pin trees that contain untracked files", async () => {
    const fixture = initPinFixture();
    try {
      const { repo } = await addFixtureRepo(
        "pin-test-repo-untracked-data",
        fixture.dir
      );
      const tree = getPinTreeDir(repo.id, fixture.c2);
      expect((await setPin("pin-monitoring", fixture.c2)).status).toBe(
        200
      );
      expect(
        (
          await app.handle(
            jsonReq(
              "/api/stacks/pin-monitoring/deploy",
              "POST",
              {},
              cookie
            )
          )
        ).status
      ).toBe(200);
      const dataDir = join(tree, "stacks", "pin-monitoring", "data");
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, "db"), "runtime data");

      expect((await setPin("pin-monitoring", null)).status).toBe(200);
      expect(existsSync(tree)).toBe(true);
      expect(
        (
          await app.handle(
            jsonReq(
              "/api/stacks/pin-monitoring/deploy",
              "POST",
              {},
              cookie
            )
          )
        ).status
      ).toBe(200);
      expect(existsSync(join(dataDir, "db"))).toBe(true);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("rejects compose edits while pinned and accepts them after unpinning", async () => {
    const fixture = initPinFixture();
    try {
      const { repo } = await addFixtureRepo(
        "pin-test-repo-compose-save",
        fixture.dir
      );
      const tree = getPinTreeDir(repo.id, fixture.c2);
      expect((await setPin("pin-monitoring", fixture.c2)).status).toBe(
        200
      );
      const edited = "services:\n  web:\n    image: nginx:edited\n";
      const rejected = await app.handle(
        jsonReq(
          "/api/stacks/pin-monitoring/compose",
          "PUT",
          { content: edited },
          cookie
        )
      );
      expect(rejected.status).toBe(409);
      expect(
        readFileSync(
          join(tree, "stacks", "pin-monitoring", "docker-compose.yaml"),
          "utf-8"
        )
      ).toContain("nginx:pinned");

      expect((await setPin("pin-monitoring", null)).status).toBe(200);
      const allowed = await app.handle(
        jsonReq(
          "/api/stacks/pin-monitoring/compose",
          "PUT",
          { content: edited },
          cookie
        )
      );
      expect(allowed.status).toBe(200);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});
