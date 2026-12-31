import "./setup";
import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  db,
  account,
  backupJobs,
  backupDestinations,
  backupArtifacts,
  backupRuns,
  repositories,
  stacks,
  coreConfig,
  stackEnvVars,
  stackSecrets,
  stackConfigArchive,
  deploymentLogs,
} from "@laber/db";
import { eq } from "drizzle-orm";
import { app } from "../src/app";
import { ownerSession, req, jsonReq } from "./helpers";
import { dockerStub, resetDockerStub } from "./docker-stub";
import {
  getBackupsRoot,
  getBackupsTmpRoot,
  getRepoDir,
} from "../src/libs/config";
import { recoverInterruptedBackupRuns } from "../src/routes/backups/service";
import {
  resetBackupSchedulerRuntime,
  setBackupSchedulerRuntime,
  startBackupScheduler,
  stopAllBackupSchedules,
  getScheduledBackupJobIds,
} from "../src/routes/backups/scheduler";
import {
  extractBackupArchive,
  inspectTarBytes,
  rewriteTarRootName,
  writeGzipArchiveToFile,
} from "../src/routes/backups/archive";
import { gzipSync } from "zlib";
import {
  buildDockerExecArgv,
  buildVolumeArchiveArgv,
} from "../src/routes/backups/docker-argv";

type TarTestEntry = {
  name: string;
  content?: string | Uint8Array;
  type?: string;
  mode?: number;
  uid?: number;
  gid?: number;
  linkname?: string;
};

function writeTarField(
  header: Uint8Array,
  offset: number,
  length: number,
  value: number
): void {
  const text = value.toString(8).padStart(length - 1, "0");
  for (let i = 0; i < length - 1; i++) {
    header[offset + i] = text.charCodeAt(i);
  }
  header[offset + length - 1] = 0;
}

function buildTar(entries: TarTestEntry[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const header = new Uint8Array(512);
    const name = encoder.encode(entry.name);
    header.set(name.subarray(0, 100), 0);
    writeTarField(header, 100, 8, entry.mode ?? 0o644);
    writeTarField(header, 108, 8, entry.uid ?? 0);
    writeTarField(header, 116, 8, entry.gid ?? 0);
    const content =
      typeof entry.content === "string"
        ? encoder.encode(entry.content)
        : (entry.content ?? new Uint8Array());
    const type = entry.type ?? "0";
    writeTarField(
      header,
      124,
      12,
      type === "0" || type === "7" ? content.length : 0
    );
    writeTarField(header, 136, 12, 1700000000);
    header.fill(32, 148, 156);
    header[156] = type.charCodeAt(0);
    if (entry.linkname) {
      header.set(encoder.encode(entry.linkname).subarray(0, 100), 157);
    }
    header.set(encoder.encode("ustar"), 257);
    header[262] = 0;
    header[263] = 48;
    header[264] = 48;
    header.set(encoder.encode("owner"), 265);
    header.set(encoder.encode("group"), 297);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    const checksumText = checksum.toString(8).padStart(6, "0");
    for (let i = 0; i < 6; i++) {
      header[148 + i] = checksumText.charCodeAt(i);
    }
    header[154] = 0;
    header[155] = 32;
    blocks.push(header);
    if (type === "0" || type === "7") {
      blocks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad > 0) blocks.push(new Uint8Array(pad));
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((sum, block) => sum + block.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
  await db.delete(backupJobs);
  await db.delete(backupDestinations);
  await db.delete(coreConfig);
});

afterEach(() => {
  resetDockerStub();
  resetBackupSchedulerRuntime();
});

async function api(
  path: string,
  method = "GET",
  body?: unknown
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ status: number; json: any }> {
  const res = await app.handle(
    method === "GET"
      ? req(path, { headers: { cookie } })
      : jsonReq(path, method, body, cookie)
  );
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function createJob(body: Record<string, unknown>) {
  const res = await api("/api/backups/jobs", "POST", {
    config: {},
    ...body,
  });
  expect(res.status).toBe(201);
  return res.json.job as { id: string; name: string };
}

async function runJob(jobId: string) {
  const started = await api(`/api/backups/jobs/${jobId}/run`, "POST");
  expect(started.status).toBe(201);
  return started.json.run as { id: string };
}

async function waitRun(runId: string) {
  for (let i = 0; i < 300; i++) {
    const res = await api(`/api/backups/runs/${runId}`);
    expect(res.status).toBe(200);
    if (res.json.run.status !== "running") return res.json.run;
    await Bun.sleep(15);
  }
  throw new Error("Backup run did not finish in time");
}

async function downloadArtifact(artifactId: string) {
  return app.handle(
    req(`/api/backups/artifacts/${artifactId}/download`, {
      headers: { cookie },
    })
  );
}

describe("backup configuration API", () => {
  it("exposes recipe metadata and lazily seeds the local destination", async () => {
    const recipes = await api("/api/backups/recipes");
    expect(recipes.status).toBe(200);
    const kinds = recipes.json.recipes.map(
      (r: { kind: string }) => r.kind
    );
    expect(kinds).toEqual(
      expect.arrayContaining([
        "container-files",
        "exec-export",
        "volume-archive",
        "sqlite",
      ])
    );
    const exec = recipes.json.recipes.find(
      (r: { kind: string }) => r.kind === "exec-export"
    );
    expect(exec.fields.map((f: { name: string }) => f.name)).toEqual([
      "container",
      "user",
      "argv",
      "outputPaths",
      "requirePaths",
      "createOutputPaths",
      "restore.argv",
      "restore.paths",
      "restore.user",
    ]);

    const destinations = await api("/api/backups/destinations");
    expect(destinations.status).toBe(200);
    expect(
      destinations.json.destinations.some(
        (d: { name: string; kind: string }) =>
          d.name === "local" && d.kind === "local"
      )
    ).toBe(true);
  });

  it("creates, updates, lists and deletes destinations with validation", async () => {
    const created = await api("/api/backups/destinations", "POST", {
      name: "second-local",
      kind: "local",
      config: {},
    });
    expect(created.status).toBe(201);
    const id = created.json.destination.id as string;

    expect(
      (
        await api("/api/backups/destinations", "POST", {
          name: "second-local",
          kind: "local",
        })
      ).status
    ).toBe(409);
    expect(
      (
        await api("/api/backups/destinations", "POST", {
          name: "bad-kind",
          kind: "s3",
        })
      ).status
    ).toBe(400);

    const nullConfig = await api(
      `/api/backups/destinations/${id}`,
      "PUT",
      { config: null }
    );
    expect(nullConfig.status).toBe(400);
    expect(nullConfig.json.detail).toContain("JSON object");

    const updated = await api(`/api/backups/destinations/${id}`, "PUT", {
      name: "renamed-local",
      config: {},
    });
    expect(updated.status).toBe(200);
    expect(updated.json.destination.name).toBe("renamed-local");

    const list = await api("/api/backups/destinations");
    const local = list.json.destinations.find(
      (d: { name: string }) => d.name === "local"
    );
    expect(
      (await api(`/api/backups/destinations/${local.id}`, "DELETE")).status
    ).toBe(409);

    expect(
      (await api(`/api/backups/destinations/${id}`, "DELETE")).status
    ).toBe(200);
  });

  it("validates job fields and recipe configs with 400 messages", async () => {
    const unknown = await api("/api/backups/jobs", "POST", {
      name: "unknown-recipe",
      recipe: "does-not-exist",
      config: {},
    });
    expect(unknown.status).toBe(400);
    expect(unknown.json.detail).toContain("Unknown backup recipe");

    const badPath = await api("/api/backups/jobs", "POST", {
      name: "bad-path",
      recipe: "container-files",
      config: { container: "grafana-1", paths: ["/etc/../secret"] },
    });
    expect(badPath.status).toBe(400);
    expect(badPath.json.detail).toContain("Invalid config");

    const traversal = await api("/api/backups/jobs", "POST", {
      name: "bad-name",
      recipe: "sqlite",
      config: {},
    });
    expect(traversal.status).toBe(201);
    const id = traversal.json.job.id as string;

    const conflict = await api("/api/backups/jobs", "POST", {
      name: "bad-name",
      recipe: "sqlite",
      config: {},
    });
    expect(conflict.status).toBe(409);

    const updated = await api(`/api/backups/jobs/${id}`, "PUT", {
      recipe: "exec-export",
      config: {
        container: "paperless-1",
        argv: ["document_exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.job.recipe).toBe("exec-export");
    expect(updated.json.job.config.argv).toEqual([
      "document_exporter",
      "/tmp/export",
    ]);

    const invalidUpdate = await api(`/api/backups/jobs/${id}`, "PUT", {
      recipe: "volume-archive",
      config: { volume: "bad volume name" },
    });
    expect(invalidUpdate.status).toBe(400);
    expect(invalidUpdate.json.detail).toContain("Invalid config");

    const removed = await api(`/api/backups/jobs/${id}`, "DELETE");
    expect(removed.status).toBe(200);
    expect((await api(`/api/backups/jobs/${id}`)).status).toBe(404);
  });

  it("validates Docker argv builders without shell strings", () => {
    expect(
      buildDockerExecArgv({
        container: "demo-1",
        argv: ["echo", "hi"],
        user: "1000:1000",
      })
    ).toEqual(["exec", "-u", "1000:1000", "demo-1", "echo", "hi"]);
    expect(
      buildDockerExecArgv({ container: "demo-1", argv: ["true"] })
    ).toEqual(["exec", "demo-1", "true"]);
    expect(
      buildVolumeArchiveArgv({ volume: "my_vol", helperImage: "alpine:3" })
    ).toEqual([
      "run",
      "--rm",
      "-v",
      "my_vol:/src:ro",
      "alpine:3",
      "tar",
      "-C",
      "/src",
      "-cf",
      "-",
      ".",
    ]);
  });
});

describe("backup runs", () => {
  it("runs the sqlite recipe, stores a checksummed archive and serves download", async () => {
    const [repo] = await db
      .insert(repositories)
      .values({
        name: "backup-repo",
        url: "https://example.com/backup.git",
        sshPrivateKey: "TOP-SECRET-KEY",
      })
      .returning();
    const [stack] = await db
      .insert(stacks)
      .values({
        repositoryId: repo.id,
        name: "backup-stack",
        relativePath: "stacks/backup-stack",
      })
      .returning();
    await db.insert(coreConfig).values([
      { key: "PUBLIC_KEY", value: "public-value", isSecret: false },
      { key: "SECRET_KEY", value: "secret-value", isSecret: true },
    ]);
    await db.insert(stackEnvVars).values([
      {
        stackId: stack.id,
        key: "PUBLIC_ENV",
        value: "public-env-value",
        isSecret: false,
      },
      {
        stackId: stack.id,
        key: "SECRET_ENV",
        value: "stack-env-secret-value",
        isSecret: true,
      },
    ]);
    await db.insert(stackSecrets).values({
      stackId: stack.id,
      name: "SECRET_FILE",
      value: "stack-file-secret-value",
    });
    await db.insert(stackConfigArchive).values({
      repositoryId: repo.id,
      relativePath: "stacks/archived-stack",
      name: "archived-stack",
      envVars: JSON.stringify([
        {
          key: "ARCHIVE_SECRET",
          value: "archive-env-secret",
          isSecret: true,
        },
      ]),
      secrets: JSON.stringify([
        { name: "ARCHIVE_FILE", value: "archive-file-secret" },
      ]),
    });
    const repoDir = join(getRepoDir(repo.id), "stacks/backup-stack");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(repoDir, "docker-compose.yaml"),
      "services:\n  app:\n    image: example/app:1.0\n"
    );

    const job = await createJob({
      name: "sqlite-nightly",
      stackId: stack.id,
      recipe: "sqlite",
      config: {},
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(finished.finishedAt).not.toBeNull();
    expect(finished.log).toContain("Snapshotting laber database");
    expect(finished.artifacts).toHaveLength(1);
    const artifact = finished.artifacts[0];
    expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.bytes).toBeGreaterThan(0);
    expect(artifact.key).toContain("sqlite-nightly");
    expect(artifact.downloadUrl).toBe(
      `/api/backups/artifacts/${artifact.id}/download`
    );
    const artifactPath = join(getBackupsRoot(), artifact.key);
    expect(statSync(artifactPath).mode & 0o777).toBe(0o600);
    expect(statSync(getBackupsRoot()).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(artifactPath)).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(dirname(artifactPath))).mode & 0o777).toBe(
      0o700
    );

    const manifest = artifact.manifest;
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.job.name).toBe("sqlite-nightly");
    expect(manifest.stack.name).toBe("backup-stack");
    expect(manifest.recipe).toBe("sqlite");
    expect(manifest.config).toEqual({});
    expect(typeof manifest.createdAt).toBe("string");
    expect(Array.isArray(manifest.imageRefs)).toBe(true);
    expect(typeof manifest.laberVersion).toBe("string");
    expect(manifest.compose).toBe(
      "services:\n  app:\n    image: example/app:1.0\n"
    );
    expect(manifest.files.map((f: { path: string }) => f.path)).toEqual(
      expect.arrayContaining(["db/laber.db", "config.json"])
    );

    const download = await downloadArtifact(artifact.id);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-length")).toBe(
      String(artifact.bytes)
    );
    const downloaded = new Uint8Array(await download.arrayBuffer());
    expect(downloaded.length).toBe(artifact.bytes);
    const sha = new Bun.CryptoHasher("sha256")
      .update(downloaded)
      .digest("hex");
    expect(sha).toBe(artifact.sha256);

    const archive = new Bun.Archive(downloaded);
    const files = await archive.files();
    expect(files.has("manifest.json")).toBe(true);
    expect(files.has("config.json")).toBe(true);
    expect(files.has("db/laber.db")).toBe(true);
    const embeddedManifest = JSON.parse(
      await files.get("manifest.json")!.text()
    );
    expect(embeddedManifest).toEqual(manifest);
    const configDump = JSON.parse(await files.get("config.json")!.text());
    const dumpedRepo = configDump.repositories.find(
      (r: { id: string }) => r.id === repo.id
    );
    expect(dumpedRepo).toBeDefined();
    expect(dumpedRepo.hasSshKey).toBe(true);
    expect(dumpedRepo.sshPrivateKey).toBeUndefined();
    const dumpedSecret = configDump.coreConfig.find(
      (c: { key: string }) => c.key === "SECRET_KEY"
    );
    expect(dumpedSecret.value).toBeNull();
    const dumpedPublic = configDump.coreConfig.find(
      (c: { key: string }) => c.key === "PUBLIC_KEY"
    );
    expect(dumpedPublic.value).toBe("public-value");
    expect(
      configDump.stacks.some((s: { id: string }) => s.id === stack.id)
    ).toBe(true);

    const dbSnapshot = new Uint8Array(
      await files.get("db/laber.db")!.arrayBuffer()
    );
    const [ownerAccount] = await db.select().from(account).limit(1);
    expect(ownerAccount?.password).toBeTruthy();
    const snapshotDir = mkdtempSync(
      join(tmpdir(), "laber-snapshot-test-")
    );
    const snapshotFile = join(snapshotDir, "laber.db");
    writeFileSync(snapshotFile, dbSnapshot);
    try {
      const snapshotDb = new Database(snapshotFile);
      try {
        const snapshotAccount = snapshotDb
          .query("SELECT password FROM account WHERE id = ?")
          .get(ownerAccount!.id) as { password: string | null } | null;
        expect(snapshotAccount?.password).toBe(ownerAccount!.password);
        const snapshotRepo = snapshotDb
          .query("SELECT ssh_private_key FROM repositories WHERE id = ?")
          .get(repo.id) as { ssh_private_key: string | null } | null;
        expect(snapshotRepo?.ssh_private_key).toBe("TOP-SECRET-KEY");
        const snapshotOptions = snapshotDb
          .query("SELECT value FROM core_config WHERE key = ?")
          .get("SECRET_KEY") as { value: string } | null;
        expect(snapshotOptions?.value).toBe("secret-value");
        const snapshotPublic = snapshotDb
          .query("SELECT value FROM core_config WHERE key = ?")
          .get("PUBLIC_KEY") as { value: string } | null;
        expect(snapshotPublic?.value).toBe("public-value");
        const snapshotEnv = snapshotDb
          .query("SELECT value FROM stack_env_vars WHERE key = ?")
          .get("SECRET_ENV") as { value: string } | null;
        expect(snapshotEnv?.value).toBe("stack-env-secret-value");
        const snapshotSecretFile = snapshotDb
          .query("SELECT value FROM stack_secrets WHERE name = ?")
          .get("SECRET_FILE") as { value: string } | null;
        expect(snapshotSecretFile?.value).toBe("stack-file-secret-value");
        const snapshotArchive = snapshotDb
          .query("SELECT env_vars, secrets FROM stack_config_archive")
          .get() as { env_vars: string; secrets: string } | null;
        expect(snapshotArchive?.env_vars).toContain("archive-env-secret");
        expect(snapshotArchive?.secrets).toContain("archive-file-secret");
      } finally {
        snapshotDb.close();
      }
    } finally {
      rmSync(snapshotDir, { recursive: true, force: true });
    }

    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs).toHaveLength(1);
    expect(runs.json.runs[0].artifacts).toHaveLength(1);

    const jobs = await api("/api/backups/jobs");
    const listed = jobs.json.jobs.find(
      (j: { id: string }) => j.id === job.id
    );
    expect(listed.stackName).toBe("backup-stack");
    expect(listed.lastRun.status).toBe("success");

    const tmpDir = getBackupsTmpRoot();
    if (existsSync(tmpDir)) {
      expect(readdirSync(tmpDir)).toEqual([]);
    }
  });

  it("reports each backup job's own newest run", async () => {
    const first = await createJob({
      name: "multi-run-first",
      recipe: "sqlite",
      config: {},
    });
    const second = await createJob({
      name: "multi-run-second",
      recipe: "sqlite",
      config: {},
    });
    const [firstOlder, firstNewest, secondNewest] = await db
      .insert(backupRuns)
      .values([
        {
          jobId: first.id,
          status: "error",
          error: "older failure",
          startedAt: new Date("2026-01-01T00:00:00Z"),
          finishedAt: new Date("2026-01-01T00:01:00Z"),
        },
        {
          jobId: first.id,
          status: "success",
          startedAt: new Date("2026-01-02T00:00:00Z"),
          finishedAt: new Date("2026-01-02T00:01:00Z"),
        },
        {
          jobId: second.id,
          status: "success",
          startedAt: new Date("2026-01-03T00:00:00Z"),
          finishedAt: new Date("2026-01-03T00:01:00Z"),
        },
      ])
      .returning();

    const jobs = await api("/api/backups/jobs");
    expect(jobs.status).toBe(200);
    const listedFirst = jobs.json.jobs.find(
      (job: { id: string }) => job.id === first.id
    );
    const listedSecond = jobs.json.jobs.find(
      (job: { id: string }) => job.id === second.id
    );
    expect(listedFirst.lastRun.id).toBe(firstNewest.id);
    expect(listedFirst.lastRun.id).not.toBe(firstOlder.id);
    expect(listedFirst.lastRun.status).toBe("success");
    expect(listedSecond.lastRun.id).toBe(secondNewest.id);

    const firstDetail = await api(`/api/backups/jobs/${first.id}`);
    expect(firstDetail.status).toBe(200);
    expect(firstDetail.json.job.lastRun.id).toBe(firstNewest.id);
    expect(firstDetail.json.job.lastRun.status).toBe("success");

    const secondDetail = await api(`/api/backups/jobs/${second.id}`);
    expect(secondDetail.status).toBe(200);
    expect(secondDetail.json.job.lastRun.id).toBe(secondNewest.id);
  });

  it("captures exec-export output with stubbed Docker and cleans up", async () => {
    const execCalls: Array<{ argv: string[]; user?: string }> = [];
    const existingDirs = new Set<string>();
    dockerStub.execInContainer = async (options) => {
      execCalls.push({ argv: options.argv, user: options.user });
      if (options.argv[0] === "mkdir") {
        for (const path of options.argv.slice(3)) existingDirs.add(path);
        return { exitCode: 0, output: "" };
      }
      if (options.argv[0] === "rm") {
        for (const path of options.argv.slice(3))
          existingDirs.delete(path);
        return { exitCode: 0, output: "" };
      }
      if (options.argv[0] === "document_exporter") {
        const target = options.argv[options.argv.length - 1];
        if (!existingDirs.has(target)) {
          return { exitCode: 1, output: "That path doesn't exist\n" };
        }
        return { exitCode: 0, output: "exported 2 documents\n" };
      }
      return { exitCode: 0, output: "" };
    };
    const manifestTar = buildTar([
      { name: "manifest.json", content: "{}" },
    ]);
    const exportTar = buildTar([
      { name: "export/manifest.json", content: "{}" },
      { name: "export/doc-1.txt", content: "hello world" },
    ]);
    dockerStub.getContainerArchive = async ({ path, destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      if (path === "/tmp/export/manifest.json") {
        writeFileSync(destPath, manifestTar);
        return;
      }
      if (path === "/tmp/export") {
        writeFileSync(destPath, exportTar);
        return;
      }
      throw new Error(`unexpected archive path ${path}`);
    };

    const job = await createJob({
      name: "paperless-export",
      recipe: "exec-export",
      config: {
        container: "paperless-webserver-1",
        user: "paperless",
        argv: ["document_exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
        requirePaths: ["/tmp/export/manifest.json"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(execCalls).toEqual([
      {
        argv: ["mkdir", "-p", "--", "/tmp/export"],
        user: "paperless",
      },
      {
        argv: ["document_exporter", "/tmp/export"],
        user: "paperless",
      },
      {
        argv: ["rm", "-rf", "--", "/tmp/export"],
        user: "paperless",
      },
    ]);

    const download = await downloadArtifact(finished.artifacts[0].id);
    const files = await new Bun.Archive(
      new Uint8Array(await download.arrayBuffer())
    ).files();
    expect(files.has("files/tmp/export/manifest.json")).toBe(false);
    const capturedTar = new Uint8Array(
      await files.get("files/tmp/export.tar")!.arrayBuffer()
    );
    expect(capturedTar).toEqual(exportTar);
  });

  it("lets exec-export opt out of creating output directories", async () => {
    const execCalls: string[][] = [];
    dockerStub.execInContainer = async (options) => {
      execCalls.push(options.argv);
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "export/a.txt", content: "a" }])
      );
    };
    const job = await createJob({
      name: "exec-no-mkdir",
      recipe: "exec-export",
      config: {
        container: "exporter-1",
        argv: ["exporter", "/out"],
        outputPaths: ["/out"],
        createOutputPaths: false,
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(execCalls).toEqual([
      ["exporter", "/out"],
      ["rm", "-rf", "--", "/out"],
    ]);
  });

  it("fails exec-export when the command exits 0 but leaves the created output directory empty", async () => {
    const execCalls: string[][] = [];
    dockerStub.execInContainer = async (options) => {
      execCalls.push(options.argv);
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "export/", type: "5", mode: 0o755 }])
      );
    };
    const job = await createJob({
      name: "exec-empty-dir",
      recipe: "exec-export",
      config: {
        container: "exporter-1",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("error");
    expect(finished.error).toContain("produced no files");
    expect(finished.artifacts).toEqual([]);
    expect(execCalls).toEqual([
      ["mkdir", "-p", "--", "/tmp/export"],
      ["exporter", "/tmp/export"],
      ["rm", "-rf", "--", "/tmp/export"],
    ]);
  });

  it("keeps the archive when exec-export cleanup fails after capture", async () => {
    const execCalls: string[][] = [];
    dockerStub.execInContainer = async (options) => {
      execCalls.push(options.argv);
      if (options.argv[0] === "rm") {
        return { exitCode: 1, output: "Device or resource busy\n" };
      }
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "export/a.txt", content: "a" }])
      );
    };
    const job = await createJob({
      name: "paperless-mounted-export",
      recipe: "exec-export",
      config: {
        container: "paperless-webserver-1",
        argv: ["document_exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(finished.artifacts).toHaveLength(1);
    expect(finished.log).toContain("Warning:");
    expect(finished.log).toContain("Device or resource busy");
    expect(finished.log).not.toContain(
      "exited with code 1\nBackup failed"
    );
  });

  it("records failed runs with error and log, cleans up and creates no artifact", async () => {
    const execCalls: string[][] = [];
    dockerStub.execInContainer = async (options) => {
      execCalls.push(options.argv);
      if (options.argv[0] === "document_exporter") {
        return { exitCode: 2, output: "fatal: export failed\n" };
      }
      return { exitCode: 0, output: "" };
    };

    const job = await createJob({
      name: "paperless-failing",
      recipe: "exec-export",
      config: {
        container: "paperless-webserver-1",
        argv: ["document_exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("error");
    expect(finished.error).toContain("exited with code 2");
    expect(finished.log).toContain("fatal: export failed");
    expect(finished.log).toContain("Cleaning up");
    expect(finished.artifacts).toEqual([]);
    expect(execCalls).toEqual([
      ["mkdir", "-p", "--", "/tmp/export"],
      ["document_exporter", "/tmp/export"],
      ["rm", "-rf", "--", "/tmp/export"],
    ]);

    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs[0].status).toBe("error");
    expect(runs.json.runs[0].artifacts).toEqual([]);
    const artifacts = await db
      .select()
      .from(backupArtifacts)
      .where(eq(backupArtifacts.runId, finished.id));
    expect(artifacts).toHaveLength(0);
  });

  it("captures container files with stop/start sequencing and always restarts", async () => {
    const events: string[] = [];
    dockerStub.stopContainer = async (container) => {
      events.push(`stop:${container}`);
    };
    dockerStub.startContainer = async (container) => {
      events.push(`start:${container}`);
    };
    const grafanaTar = buildTar([
      { name: "grafana/grafana.ini", content: "a=1" },
      {
        name: "grafana/provisioning/dashboards.yaml",
        content: "apiVersion: 1",
      },
    ]);
    const dashboardsTar = buildTar([
      { name: "dashboards/d.json", content: "{}" },
    ]);
    dockerStub.getContainerArchive = async ({ path, destPath }) => {
      events.push(`archive:${path}`);
      if (!destPath) throw new Error("missing destPath");
      if (path === "/etc/grafana") {
        writeFileSync(destPath, grafanaTar);
        return;
      }
      if (path === "/var/lib/grafana/dashboards") {
        writeFileSync(destPath, dashboardsTar);
        return;
      }
      throw new Error(`unexpected path ${path}`);
    };

    const job = await createJob({
      name: "grafana-files",
      recipe: "container-files",
      config: {
        container: "grafana-1",
        paths: ["/etc/grafana", "/var/lib/grafana/dashboards"],
        stop: ["grafana-1"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(events).toEqual([
      "stop:grafana-1",
      "archive:/etc/grafana",
      "archive:/var/lib/grafana/dashboards",
      "start:grafana-1",
    ]);

    const download = await downloadArtifact(finished.artifacts[0].id);
    const files = await new Bun.Archive(
      new Uint8Array(await download.arrayBuffer())
    ).files();
    expect(
      new Uint8Array(
        await files.get("files/etc/grafana.tar")!.arrayBuffer()
      )
    ).toEqual(grafanaTar);
    expect(
      new Uint8Array(
        await files
          .get("files/var/lib/grafana/dashboards.tar")!
          .arrayBuffer()
      )
    ).toEqual(dashboardsTar);

    const failureEvents: string[] = [];
    dockerStub.stopContainer = async (container) => {
      failureEvents.push(`stop:${container}`);
    };
    dockerStub.startContainer = async (container) => {
      failureEvents.push(`start:${container}`);
    };
    dockerStub.getContainerArchive = async () => {
      failureEvents.push("archive");
      throw new Error("docker failed");
    };
    const failedJob = await createJob({
      name: "grafana-failure",
      recipe: "container-files",
      config: {
        container: "grafana-1",
        paths: ["/etc/grafana"],
        stop: ["grafana-1"],
      },
    });
    const failedRun = await runJob(failedJob.id);
    const failed = await waitRun(failedRun.id);
    expect(failed.status).toBe("error");
    expect(failed.error).toContain("Could not read /etc/grafana");
    expect(failureEvents).toEqual([
      "stop:grafana-1",
      "archive",
      "start:grafana-1",
    ]);
  });

  it("captures a volume archive and stops/restarts containers", async () => {
    const events: string[] = [];
    const capturedArg: {
      value: { volume: string; helperImage: string } | null;
    } = { value: null };
    const volumeTar = buildTar([
      { name: "file.txt", content: "volume-data" },
      { name: "nested/x.txt", content: "nested-data" },
    ]);
    dockerStub.stopContainer = async (container) => {
      events.push(`stop:${container}`);
    };
    dockerStub.startContainer = async (container) => {
      events.push(`start:${container}`);
    };
    dockerStub.captureVolumeArchive = async (options) => {
      capturedArg.value = {
        volume: options.volume,
        helperImage: options.helperImage,
      };
      events.push("volume");
      if (!options.destPath) throw new Error("missing destPath");
      writeFileSync(options.destPath, volumeTar);
    };

    const job = await createJob({
      name: "volume-job",
      recipe: "volume-archive",
      config: { volume: "paperless_media", stop: ["paperless-1"] },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(capturedArg.value).toEqual({
      volume: "paperless_media",
      helperImage: "alpine:3",
    });
    expect(events).toEqual([
      "stop:paperless-1",
      "volume",
      "start:paperless-1",
    ]);

    const download = await downloadArtifact(finished.artifacts[0].id);
    const files = await new Bun.Archive(
      new Uint8Array(await download.arrayBuffer())
    ).files();
    expect(
      new Uint8Array(
        await files.get("volumes/paperless_media.tar")!.arrayBuffer()
      )
    ).toEqual(volumeTar);
  });

  it("preserves raw Docker tar entries including links, modes and owners", async () => {
    const rawTar = buildTar([
      {
        name: "a",
        content: "hello",
        mode: 0o755,
        uid: 1001,
        gid: 2002,
      },
      {
        name: "sym",
        type: "2",
        linkname: "a",
        mode: 0o777,
        uid: 12,
        gid: 34,
      },
      { name: "hard", type: "1", linkname: "a" },
      { name: "empty/", type: "5", mode: 0o700, uid: 3, gid: 4 },
      { name: "weird\\name", content: "backslash" },
    ]);
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(destPath, rawTar);
    };
    const job = await createJob({
      name: "raw-tar-job",
      recipe: "container-files",
      config: { container: "demo-1", paths: ["/data/payload"] },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");

    const download = await downloadArtifact(finished.artifacts[0].id);
    const files = await new Bun.Archive(
      new Uint8Array(await download.arrayBuffer())
    ).files();
    const storedTar = new Uint8Array(
      await files.get("files/data/payload.tar")!.arrayBuffer()
    );
    expect(storedTar).toEqual(rawTar);
  });

  it("fails volume runs when the volume is missing and does not stop containers", async () => {
    const events: string[] = [];
    dockerStub.volumeExists = async () => false;
    dockerStub.stopContainer = async (container) => {
      events.push(`stop:${container}`);
    };
    const job = await createJob({
      name: "missing-volume",
      recipe: "volume-archive",
      config: { volume: "typo_volume", stop: ["app-1"] },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("error");
    expect(finished.error).toContain("does not exist");
    expect(events).toEqual([]);
    expect(finished.artifacts).toEqual([]);
  });

  it("fails volume and container captures that contain no files", async () => {
    const events: string[] = [];
    dockerStub.stopContainer = async (container) => {
      events.push(`stop:${container}`);
    };
    dockerStub.startContainer = async (container) => {
      events.push(`start:${container}`);
    };
    dockerStub.captureVolumeArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: ".", type: "5", mode: 0o755 }])
      );
    };
    const volumeJob = await createJob({
      name: "empty-volume",
      recipe: "volume-archive",
      config: { volume: "empty_volume", stop: ["app-1"] },
    });
    const volumeRun = await runJob(volumeJob.id);
    const volumeFinished = await waitRun(volumeRun.id);
    expect(volumeFinished.status).toBe("error");
    expect(volumeFinished.error).toContain("produced no files");
    expect(events).toEqual(["stop:app-1", "start:app-1"]);

    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "empty/", type: "5", mode: 0o755 }])
      );
    };
    const containerJob = await createJob({
      name: "empty-container",
      recipe: "container-files",
      config: { container: "demo-1", paths: ["/empty"] },
    });
    const containerRun = await runJob(containerJob.id);
    const containerFinished = await waitRun(containerRun.id);
    expect(containerFinished.status).toBe("error");
    expect(containerFinished.error).toContain("produced no files");
    expect(containerFinished.artifacts).toEqual([]);
  });

  it("recovers runs left running by a restart and cleans temp state", async () => {
    const job = await createJob({
      name: "interrupted-job",
      recipe: "sqlite",
      config: {},
    });
    const [run] = await db
      .insert(backupRuns)
      .values({
        jobId: job.id,
        trigger: "manual",
        status: "running",
        log: "before crash\n",
        startedAt: new Date(),
      })
      .returning();
    const workDir = join(getBackupsTmpRoot(), `backup-run-${run.id}`);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, "stopped-containers.json"),
      JSON.stringify(["db-1"])
    );
    const artifactDir = join(getBackupsRoot(), "interrupted-job");
    mkdirSync(artifactDir, { recursive: true });
    const partial = join(artifactDir, `thing.tar.gz.partial-${run.id}`);
    writeFileSync(partial, "partial");
    const started: string[] = [];
    dockerStub.startContainer = async (container) => {
      started.push(container);
    };

    await recoverInterruptedBackupRuns();

    const [updated] = await db
      .select()
      .from(backupRuns)
      .where(eq(backupRuns.id, run.id));
    expect(updated.status).toBe("error");
    expect(updated.error).toContain("Interrupted by restart");
    expect(updated.error).toContain("restarted container(s): db-1");
    expect(updated.error).not.toContain("failed to restart");
    expect(updated.finishedAt).not.toBeNull();
    expect(updated.log).toContain("before crash");
    expect(started).toEqual(["db-1"]);
    expect(existsSync(workDir)).toBe(false);
    expect(existsSync(partial)).toBe(false);
  });

  it("keeps workdirs whose stopped-container state is corrupt", async () => {
    const job = await createJob({
      name: "corrupt-state-job",
      recipe: "sqlite",
      config: {},
    });
    const [run] = await db
      .insert(backupRuns)
      .values({
        jobId: job.id,
        trigger: "manual",
        status: "running",
        log: "crashing\n",
        startedAt: new Date(),
      })
      .returning();
    const workDir = join(getBackupsTmpRoot(), `backup-run-${run.id}`);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, "stopped-containers.json"), "{not json");
    const started: string[] = [];
    dockerStub.startContainer = async (container) => {
      started.push(container);
    };

    await recoverInterruptedBackupRuns();

    const [updated] = await db
      .select()
      .from(backupRuns)
      .where(eq(backupRuns.id, run.id));
    expect(updated.status).toBe("error");
    expect(started).toEqual([]);
    expect(existsSync(workDir)).toBe(true);
    expect(
      readFileSync(join(workDir, "stopped-containers.json"), "utf-8")
    ).toBe("{not json");
    rmSync(workDir, { recursive: true, force: true });
  });

  it("drops stopped-container state and temp files when stop returns 404", async () => {
    const events: string[] = [];
    dockerStub.stopContainer = async (container) => {
      events.push(`stop:${container}`);
      throw Object.assign(new Error("No such container"), {
        statusCode: 404,
      });
    };
    const job = await createJob({
      name: "missing-stop-container",
      recipe: "container-files",
      config: {
        container: "demo-1",
        paths: ["/data"],
        stop: ["missing-1"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("error");
    expect(finished.error).toContain("No such container");
    expect(finished.artifacts).toEqual([]);
    expect(events).toEqual(["stop:missing-1"]);
    expect(readdirSync(getBackupsTmpRoot())).toEqual([]);
  });

  it("keeps stop state for ambiguous stop failures such as timeouts", async () => {
    dockerStub.stopContainer = async () => {
      throw Object.assign(new Error("Docker stop timed out"), {
        code: "ETIMEDOUT",
      });
    };
    const job = await createJob({
      name: "stop-timeout-container",
      recipe: "container-files",
      config: {
        container: "demo-1",
        paths: ["/data"],
        stop: ["slow-1"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("error");
    expect(finished.error).toContain("Docker stop timed out");
    const workDir = join(getBackupsTmpRoot(), `backup-run-${finished.id}`);
    expect(existsSync(workDir)).toBe(true);
    expect(
      readFileSync(join(workDir, "stopped-containers.json"), "utf-8")
    ).toBe('["slow-1"]');
    dockerStub.startContainer = async () => {};
    await recoverInterruptedBackupRuns();
    expect(existsSync(workDir)).toBe(false);
  });

  it("records stop intent before stopping so a crash still restarts the container", async () => {
    let stateDuringStop = "";
    dockerStub.stopContainer = async () => {
      const tmpDir = getBackupsTmpRoot();
      const workDir = readdirSync(tmpDir)
        .filter((entry) => entry.startsWith("backup-run-"))
        .map((entry) => join(tmpDir, entry))[0];
      if (workDir) {
        const statePath = join(workDir, "stopped-containers.json");
        if (existsSync(statePath))
          stateDuringStop = readFileSync(statePath, "utf-8");
      }
      return true;
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(destPath, buildTar([{ name: "x.txt", content: "x" }]));
    };
    const job = await createJob({
      name: "stop-intent-job",
      recipe: "container-files",
      config: {
        container: "demo-1",
        paths: ["/data"],
        stop: ["early-1"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(stateDuringStop).toContain("early-1");
    expect(readdirSync(getBackupsTmpRoot())).toEqual([]);
  });

  it("retains failed restart state across recoveries until the container restarts", async () => {
    const job = await createJob({
      name: "retry-restart-job",
      recipe: "sqlite",
      config: {},
    });
    const [run] = await db
      .insert(backupRuns)
      .values({
        jobId: job.id,
        trigger: "manual",
        status: "running",
        log: "crashing\n",
        startedAt: new Date(),
      })
      .returning();
    const workDir = join(getBackupsTmpRoot(), `backup-run-${run.id}`);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, "stopped-containers.json"),
      JSON.stringify(["db-1", "cache-1"])
    );
    const started: string[] = [];
    let failCache = true;
    dockerStub.startContainer = async (container) => {
      started.push(container);
      if (container === "cache-1" && failCache) {
        throw new Error("docker daemon unavailable");
      }
    };

    await recoverInterruptedBackupRuns();
    const [updated] = await db
      .select()
      .from(backupRuns)
      .where(eq(backupRuns.id, run.id));
    expect(updated.status).toBe("error");
    expect(updated.error).toContain(
      "failed to restart container(s): cache-1"
    );
    expect(existsSync(workDir)).toBe(true);
    const statePath = join(workDir, "stopped-containers.json");
    expect(readFileSync(statePath, "utf-8")).toBe('["cache-1"]');
    expect(started).toEqual(["db-1", "cache-1"]);

    failCache = false;
    started.length = 0;
    await recoverInterruptedBackupRuns();
    expect(started).toEqual(["cache-1"]);
    expect(existsSync(workDir)).toBe(false);
  });

  it("drops missing containers from recovery state when restart returns 404", async () => {
    const job = await createJob({
      name: "recover-missing-container",
      recipe: "sqlite",
      config: {},
    });
    const [run] = await db
      .insert(backupRuns)
      .values({
        jobId: job.id,
        trigger: "manual",
        status: "running",
        log: "before crash\n",
        startedAt: new Date(),
      })
      .returning();
    const workDir = join(getBackupsTmpRoot(), `backup-run-${run.id}`);
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(workDir, "stopped-containers.json"),
      JSON.stringify(["missing-1", "db-1"])
    );
    const started: string[] = [];
    dockerStub.startContainer = async (container) => {
      started.push(container);
      if (container === "missing-1") {
        throw Object.assign(new Error("No such container"), {
          statusCode: 404,
        });
      }
    };

    await recoverInterruptedBackupRuns();

    const [updated] = await db
      .select()
      .from(backupRuns)
      .where(eq(backupRuns.id, run.id));
    expect(updated.status).toBe("error");
    expect(updated.error).toContain("restarted container(s): db-1");
    expect(updated.error).toContain(
      "failed to restart container(s): missing-1"
    );
    expect(started).toEqual(["missing-1", "db-1"]);
    expect(existsSync(workDir)).toBe(false);
  });

  it("redacts exec-export argv from logs and manifest", async () => {
    dockerStub.execInContainer = async (options) => {
      if (options.argv[0] === "influx") {
        return { exitCode: 0, output: "backup complete\n" };
      }
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "backup/a", content: "a" }])
      );
    };
    const job = await createJob({
      name: "influx-secret",
      recipe: "exec-export",
      config: {
        container: "influxdb-1",
        argv: [
          "influx",
          "backup",
          "/tmp/influx-backup",
          "--token",
          "super-secret-token",
        ],
        outputPaths: ["/tmp/influx-backup"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(finished.log).not.toContain("super-secret-token");
    expect(finished.log).toContain("Running in influxdb-1: influx");
    expect(JSON.stringify(finished.artifacts[0].manifest)).not.toContain(
      "super-secret-token"
    );
    expect(finished.artifacts[0].manifest.config.argv).toEqual([
      "influx",
      "<redacted>",
      "<redacted>",
      "<redacted>",
      "<redacted>",
    ]);
    const rows = await db
      .select()
      .from(backupArtifacts)
      .where(eq(backupArtifacts.runId, finished.id));
    expect(rows[0]?.manifest).not.toContain("super-secret-token");
  });

  it("bounds exec output in the run log with a head-and-tail marker", async () => {
    const head = "HEAD-".repeat(1000);
    const middle = "M".repeat(200_000);
    const tail = "TAIL-".repeat(1000);
    dockerStub.execInContainer = async (options) => {
      if (options.argv[0] === "mkdir" || options.argv[0] === "rm") {
        return { exitCode: 0, output: "" };
      }
      return { exitCode: 0, output: head + middle + tail };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "export/x.txt", content: "x" }])
      );
    };
    const job = await createJob({
      name: "bounded-output-job",
      recipe: "exec-export",
      config: {
        container: "noisy-1",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(finished.log).toContain("bytes omitted");
    expect(finished.log).toContain("HEAD-");
    expect(finished.log).toContain("TAIL-");
    expect(finished.log.length).toBeLessThan(70_000);
  });

  it("rejects a concurrent run of the same job with 409", async () => {
    let releaseExec!: (value: {
      exitCode: number;
      output: string;
    }) => void;
    const execGate = new Promise<{ exitCode: number; output: string }>(
      (resolve) => {
        releaseExec = resolve;
      }
    );
    let calls = 0;
    dockerStub.execInContainer = async (options) => {
      if (options.argv[0] === "mkdir" || options.argv[0] === "rm") {
        return { exitCode: 0, output: "" };
      }
      calls += 1;
      if (calls === 1) return execGate;
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "export/x.txt", content: "x" }])
      );
    };

    const job = await createJob({
      name: "slow-export",
      recipe: "exec-export",
      config: {
        container: "slow-1",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
    });
    const first = await api(`/api/backups/jobs/${job.id}/run`, "POST");
    expect(first.status).toBe(201);
    const second = await api(`/api/backups/jobs/${job.id}/run`, "POST");
    expect(second.status).toBe(409);
    expect(second.json.detail).toContain("already in progress");

    releaseExec({ exitCode: 0, output: "done" });
    const finished = await waitRun(first.json.run.id);
    expect(finished.status).toBe("success");
  });

  it("does not start containers that were already stopped", async () => {
    const events: string[] = [];
    dockerStub.stopContainer = async (container) => {
      events.push(`stop:${container}`);
      return false;
    };
    dockerStub.startContainer = async (container) => {
      events.push(`start:${container}`);
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(destPath, buildTar([{ name: "x.txt", content: "x" }]));
    };

    const job = await createJob({
      name: "already-stopped-job",
      recipe: "container-files",
      config: {
        container: "demo-1",
        paths: ["/data"],
        stop: ["already-stopped-a", "already-stopped-b"],
      },
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    expect(events).toEqual([
      "stop:already-stopped-a",
      "stop:already-stopped-b",
    ]);
  });

  it("downloads artifacts whose job name is non-ASCII", async () => {
    const job = await createJob({
      name: "nightly – db 日次",
      recipe: "sqlite",
      config: {},
    });
    const run = await runJob(job.id);
    const finished = await waitRun(run.id);
    expect(finished.status).toBe("success");
    const download = await downloadArtifact(finished.artifacts[0].id);
    expect(download.status).toBe(200);
    const disposition = download.headers.get("content-disposition");
    expect(disposition).toContain("attachment;");
    expect(disposition).toContain("filename*=UTF-8''");
    expect(disposition).toContain(encodeURIComponent("nightly – db 日次"));
    expect((await download.arrayBuffer()).byteLength).toBe(
      finished.artifacts[0].bytes
    );
  });
});

describe("backup archive writer", () => {
  it("reads PAX size after a non-ASCII path record", async () => {
    const encoder = new TextEncoder();
    const paxRecord = (key: string, value: string) => {
      const body = encoder.encode(`${key}=${value}\n`);
      let total = body.length + 2;
      for (;;) {
        const next = String(total).length + 1 + body.length;
        if (next === total) break;
        total = next;
      }
      const prefix = encoder.encode(`${total} `);
      const record = new Uint8Array(prefix.length + body.length);
      record.set(prefix, 0);
      record.set(body, prefix.length);
      return record;
    };
    const paxData = new Uint8Array([
      ...paxRecord("path", "data/Müller-Übersicht.bin"),
      ...paxRecord("size", "5"),
    ]);
    const header = (name: string, type: string, size: number) => {
      const block = new Uint8Array(512);
      block.set(encoder.encode(name).subarray(0, 100), 0);
      writeTarField(block, 100, 8, 0o644);
      writeTarField(block, 108, 8, 0);
      writeTarField(block, 116, 8, 0);
      writeTarField(block, 124, 12, size);
      writeTarField(block, 136, 12, 1700000000);
      block.fill(32, 148, 156);
      block[156] = type.charCodeAt(0);
      block.set(encoder.encode("ustar"), 257);
      block[262] = 0;
      block[263] = 48;
      block[264] = 48;
      let checksum = 0;
      for (const byte of block) checksum += byte;
      const checksumText = checksum.toString(8).padStart(6, "0");
      for (let i = 0; i < 6; i++) {
        block[148 + i] = checksumText.charCodeAt(i);
      }
      block[154] = 0;
      block[155] = 32;
      return block;
    };
    const blocks: Uint8Array[] = [];
    blocks.push(header("PaxHeaders/x", "x", paxData.length));
    blocks.push(paxData, new Uint8Array(512 - paxData.length));
    // Stale header size: only the PAX size record knows the 5-byte payload.
    blocks.push(header("data/x", "0", 0));
    blocks.push(encoder.encode("hello"), new Uint8Array(507));
    blocks.push(header("after.txt", "0", 2));
    blocks.push(encoder.encode("ok"), new Uint8Array(510));
    blocks.push(new Uint8Array(1024));
    const total = blocks.reduce((sum, block) => sum + block.length, 0);
    const tar = new Uint8Array(total);
    let offset = 0;
    for (const block of blocks) {
      tar.set(block, offset);
      offset += block.length;
    }
    expect(await inspectTarBytes(tar)).toEqual({ entries: 2 });
  });

  it("rewrites PAX-sized entries without losing tar alignment", async () => {
    const encoder = new TextEncoder();
    const paxRecord = (key: string, value: string) => {
      const body = encoder.encode(`${key}=${value}\n`);
      let total = body.length + 2;
      for (;;) {
        const next = String(total).length + 1 + body.length;
        if (next === total) break;
        total = next;
      }
      const prefix = encoder.encode(`${total} `);
      const record = new Uint8Array(prefix.length + body.length);
      record.set(prefix, 0);
      record.set(body, prefix.length);
      return record;
    };
    const paxData = new Uint8Array([
      ...paxRecord("path", "data/Müller-Übersicht.bin"),
      ...paxRecord("size", "5"),
    ]);
    const header = (name: string, type: string, size: number) => {
      const block = new Uint8Array(512);
      block.set(encoder.encode(name).subarray(0, 100), 0);
      writeTarField(block, 100, 8, 0o644);
      writeTarField(block, 108, 8, 0);
      writeTarField(block, 116, 8, 0);
      writeTarField(block, 124, 12, size);
      writeTarField(block, 136, 12, 1700000000);
      block.fill(32, 148, 156);
      block[156] = type.charCodeAt(0);
      block.set(encoder.encode("ustar"), 257);
      block[262] = 0;
      block[263] = 48;
      block[264] = 48;
      let checksum = 0;
      for (const byte of block) checksum += byte;
      const checksumText = checksum.toString(8).padStart(6, "0");
      for (let i = 0; i < 6; i++) {
        block[148 + i] = checksumText.charCodeAt(i);
      }
      block[154] = 0;
      block[155] = 32;
      return block;
    };
    const blocks: Uint8Array[] = [];
    blocks.push(header("PaxHeaders/x", "x", paxData.length));
    blocks.push(paxData, new Uint8Array(512 - paxData.length));
    // Stale header size: only the PAX size record knows the 5-byte payload.
    blocks.push(header("data/x", "0", 0));
    blocks.push(encoder.encode("hello"), new Uint8Array(507));
    blocks.push(header("after.txt", "0", 2));
    blocks.push(encoder.encode("ok"), new Uint8Array(510));
    blocks.push(new Uint8Array(1024));
    const total = blocks.reduce((sum, block) => sum + block.length, 0);
    const tar = new Uint8Array(total);
    let offset = 0;
    for (const block of blocks) {
      tar.set(block, offset);
      offset += block.length;
    }

    const dir = mkdtempSync(join(tmpdir(), "laber-rewrite-tar-"));
    try {
      const sourcePath = join(dir, "source.tar");
      const destPath = join(dir, "dest.tar");
      writeFileSync(sourcePath, tar);
      await rewriteTarRootName({
        sourcePath,
        destPath,
        fromRoot: "data",
        toRoot: "renamed",
      });
      const rewritten = readFileSync(destPath);
      expect(await inspectTarBytes(rewritten)).toEqual({ entries: 2 });
      const archivePath = join(dir, "dest.tar.gz");
      writeFileSync(archivePath, gzipSync(rewritten));
      const extractDir = join(dir, "extract");
      await extractBackupArchive(archivePath, extractDir);
      expect(
        readFileSync(
          join(extractDir, "renamed", "Müller-Übersicht.bin"),
          "utf8"
        )
      ).toBe("hello");
      expect(readFileSync(join(extractDir, "after.txt"), "utf8")).toBe(
        "ok"
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects instead of hanging when the archive sink fails", async () => {
    if (!existsSync("/dev/full")) return;
    const payload = new Uint8Array(1024 * 1024);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31) & 0xff;
    }
    let failure: unknown;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 2000);
    });
    try {
      const outcome = await Promise.race([
        writeGzipArchiveToFile({
          entries: [{ name: "payload.bin", bytes: payload }],
          targetPath: "/dev/full",
        }).then(
          () => "resolved" as const,
          (error) => {
            failure = error;
            return "rejected" as const;
          }
        ),
        timeout,
      ]);
      expect(outcome).toBe("rejected");
      expect(String(failure)).toMatch(/ENOSPC|no space/i);
    } finally {
      clearTimeout(timer!);
    }
  });
});

type FakeCronEntry = {
  expression: string;
  callback: () => void;
  stopped: boolean;
};

function makeFakeScheduler(now: Date = new Date()) {
  const entries: FakeCronEntry[] = [];
  setBackupSchedulerRuntime({
    cron: (expression, callback) => {
      const entry: FakeCronEntry = {
        expression,
        callback,
        stopped: false,
      };
      entries.push(entry);
      return {
        stop: () => {
          entry.stopped = true;
        },
      };
    },
    now: () => now,
  });
  return {
    entries,
    active: () => entries.filter((entry) => !entry.stopped),
  };
}

async function waitForRuns(
  jobId: string,
  predicate: (runs: Array<{ status: string; trigger: string }>) => boolean
): Promise<
  Array<{
    id: string;
    status: string;
    trigger: string;
    log: string;
    error: string | null;
    artifacts: Array<{ id: string; key: string }>;
  }>
> {
  for (let i = 0; i < 300; i++) {
    const res = await api(`/api/backups/runs?jobId=${jobId}`);
    expect(res.status).toBe(200);
    if (predicate(res.json.runs)) return res.json.runs;
    await Bun.sleep(15);
  }
  throw new Error("backup runs did not reach expected state");
}

describe("backup scheduling", () => {
  it("validates cron expressions and syncs only the changed job handle", async () => {
    const fake = makeFakeScheduler();
    const a = await createJob({
      name: "schedule-a",
      recipe: "sqlite",
      config: {},
      schedule: "0 3 * * *",
    });
    const b = await createJob({
      name: "schedule-b",
      recipe: "sqlite",
      config: {},
      schedule: "15 2 * * *",
    });
    expect(
      fake
        .active()
        .map((entry) => entry.expression)
        .sort()
    ).toEqual(["0 3 * * *", "15 2 * * *"]);

    const invalidCreate = await api("/api/backups/jobs", "POST", {
      name: "schedule-invalid",
      recipe: "sqlite",
      config: {},
      schedule: "bad cron",
    });
    expect(invalidCreate.status).toBe(400);
    expect(invalidCreate.json.detail).toContain("bad cron");
    expect(fake.active()).toHaveLength(2);

    const aHandle = fake.entries.find(
      (entry) => entry.expression === "0 3 * * *"
    )!;
    const updated = await api(`/api/backups/jobs/${a.id}`, "PUT", {
      schedule: "*/5 * * * *",
    });
    expect(updated.status).toBe(200);
    expect(aHandle.stopped).toBe(true);
    expect(
      fake
        .active()
        .map((entry) => entry.expression)
        .sort()
    ).toEqual(["*/5 * * * *", "15 2 * * *"]);

    const invalidUpdate = await api(`/api/backups/jobs/${b.id}`, "PUT", {
      schedule: "61 * * * *",
    });
    expect(invalidUpdate.status).toBe(400);
    expect(invalidUpdate.json.detail).toContain("61 * * * *");
    expect(
      fake
        .active()
        .map((entry) => entry.expression)
        .sort()
    ).toEqual(["*/5 * * * *", "15 2 * * *"]);

    const disabled = await api(`/api/backups/jobs/${a.id}`, "PUT", {
      enabled: false,
    });
    expect(disabled.status).toBe(200);
    expect(fake.active().map((entry) => entry.expression)).toEqual([
      "15 2 * * *",
    ]);

    const enabled = await api(`/api/backups/jobs/${a.id}`, "PUT", {
      enabled: true,
    });
    expect(enabled.status).toBe(200);
    expect(fake.active()).toHaveLength(2);

    const cleared = await api(`/api/backups/jobs/${b.id}`, "PUT", {
      schedule: null,
    });
    expect(cleared.status).toBe(200);
    expect(fake.active().map((entry) => entry.expression)).toEqual([
      "*/5 * * * *",
    ]);

    const removed = await api(`/api/backups/jobs/${a.id}`, "DELETE");
    expect(removed.status).toBe(200);
    expect(fake.active()).toEqual([]);
    expect(fake.entries.every((entry) => entry.stopped)).toBe(true);
    expect(getScheduledBackupJobIds()).toEqual([]);
  });

  it("registers only enabled scheduled jobs on boot", async () => {
    const fake = makeFakeScheduler();
    const [enabled] = await db
      .insert(backupJobs)
      .values({
        name: "boot-enabled",
        recipe: "sqlite",
        config: "{}",
        enabled: true,
        schedule: "0 1 * * *",
      })
      .returning();
    await db.insert(backupJobs).values([
      {
        name: "boot-disabled",
        recipe: "sqlite",
        config: "{}",
        enabled: false,
        schedule: "0 2 * * *",
      },
      {
        name: "boot-unscheduled",
        recipe: "sqlite",
        config: "{}",
        enabled: true,
        schedule: null,
      },
    ]);
    await startBackupScheduler();
    expect(fake.active().map((entry) => entry.expression)).toEqual([
      "0 1 * * *",
    ]);
    expect(getScheduledBackupJobIds()).toEqual([enabled!.id]);
    stopAllBackupSchedules();
    expect(fake.active()).toEqual([]);
  });

  it("skips scheduled fires while a run is active and records scheduled triggers", async () => {
    const fake = makeFakeScheduler();
    let releaseExec!: (value: {
      exitCode: number;
      output: string;
    }) => void;
    const gate = new Promise<{ exitCode: number; output: string }>(
      (resolve) => {
        releaseExec = resolve;
      }
    );
    let calls = 0;
    dockerStub.execInContainer = async (options) => {
      if (options.argv[0] === "mkdir" || options.argv[0] === "rm") {
        return { exitCode: 0, output: "" };
      }
      calls += 1;
      if (calls === 1) return gate;
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "export/x.txt", content: "x" }])
      );
    };

    const job = await createJob({
      name: "scheduled-overlap",
      recipe: "exec-export",
      config: {
        container: "slow-1",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
      schedule: "* * * * *",
    });
    const handle = fake.entries.find(
      (entry) => entry.expression === "* * * * *"
    )!;

    const manual = await runJob(job.id);
    handle.callback();
    await Bun.sleep(50);
    let runs = await waitForRuns(job.id, (list) => list.length === 1);
    expect(runs).toHaveLength(1);
    releaseExec({ exitCode: 0, output: "done" });
    const finishedManual = await waitRun(manual.id);
    expect(finishedManual.status).toBe("success");
    await Bun.sleep(50);
    const runCount = await db
      .select()
      .from(backupRuns)
      .where(eq(backupRuns.jobId, job.id));
    expect(runCount).toHaveLength(1);

    handle.callback();
    runs = await waitForRuns(
      job.id,
      (list) =>
        list.length === 2 && list.every((run) => run.status !== "running")
    );
    const scheduled = runs.find((run) => run.id !== manual.id)!;
    expect(scheduled.trigger).toBe("schedule");
    expect(scheduled.status).toBe("success");
  });
});

describe("backup schedule preview", () => {
  it("computes next runs in the server timezone and accepts named fields", async () => {
    const originalTz = process.env.TZ;
    try {
      makeFakeScheduler(new Date("2026-12-24T12:00:00.000Z"));
      process.env.TZ = "UTC";
      const utc = await api(
        `/api/backups/schedule/preview?expression=${encodeURIComponent("0 3 * * *")}`
      );
      expect(utc.status).toBe(200);
      expect(utc.json).toEqual({
        expression: "0 3 * * *",
        valid: true,
        nextRun: "2026-12-25T03:00:00.000Z",
        error: null,
        timezone: "UTC",
      });

      process.env.TZ = "Europe/Vienna";
      const vienna = await api(
        `/api/backups/schedule/preview?expression=${encodeURIComponent("0 3 * * *")}`
      );
      expect(vienna.status).toBe(200);
      expect(vienna.json.timezone).toBe("Europe/Vienna");
      expect(vienna.json.nextRun).toBe("2026-12-25T02:00:00.000Z");

      for (const expression of ["0 3 * * MON-FRI", "0 3 * JAN *"]) {
        const preview = await api(
          `/api/backups/schedule/preview?expression=${encodeURIComponent(expression)}`
        );
        expect(preview.status).toBe(200);
        expect(preview.json.valid).toBe(true);
        expect(preview.json.error).toBeNull();
      }
      const namedJob = await createJob({
        name: "named-cron-weekday",
        recipe: "sqlite",
        config: {},
        schedule: "0 3 * * MON-FRI",
      });
      expect(namedJob.id).toBeTruthy();

      const invalid = await api(
        `/api/backups/schedule/preview?expression=${encodeURIComponent("not a cron")}`
      );
      expect(invalid.status).toBe(200);
      expect(invalid.json.valid).toBe(false);
      expect(invalid.json.error).toContain("Invalid cron");
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe("backup retention", () => {
  it("prunes older archives by count and days and removes rows and files", async () => {
    const job = await createJob({
      name: "retention-count",
      recipe: "sqlite",
      config: {},
      keepCount: 2,
    });
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const started = await runJob(job.id);
      const finished = await waitRun(started.id);
      expect(finished.status).toBe("success");
      runs.push(finished);
    }
    const allRuns = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(allRuns.json.runs).toHaveLength(3);
    const artifacts = await db.select().from(backupArtifacts);
    const jobArtifactKeys = artifacts
      .map((artifact) => artifact.key)
      .filter((key) => key.startsWith("retention-count/"));
    expect(jobArtifactKeys).toHaveLength(2);
    const newestKey = runs[2].artifacts[0].key;
    const middleKey = runs[1].artifacts[0].key;
    const oldestKey = runs[0].artifacts[0].key;
    expect(jobArtifactKeys.sort()).toEqual([newestKey, middleKey].sort());
    expect(existsSync(join(getBackupsRoot(), oldestKey))).toBe(false);
    expect(existsSync(join(getBackupsRoot(), newestKey))).toBe(true);
    expect(runs[2].log).toContain("Retention: pruned 1 archive(s)");
    expect(runs[2].log).toContain(oldestKey);
    const jobDir = join(getBackupsRoot(), "retention-count");
    expect(readdirSync(jobDir).length).toBe(2);

    const daysJob = await createJob({
      name: "retention-days",
      recipe: "sqlite",
      config: {},
      keepDays: 7,
    });
    await api("/api/backups/destinations");
    const oldDate = new Date(Date.now() - 30 * 86400000);
    const [oldRun] = await db
      .insert(backupRuns)
      .values({
        jobId: daysJob.id,
        trigger: "manual",
        status: "success",
        log: "",
        startedAt: oldDate,
        finishedAt: oldDate,
      })
      .returning();
    const oldKey = `retention-days/old-${oldRun.id}/old.tar.gz`;
    const oldPath = join(getBackupsRoot(), oldKey);
    mkdirSync(dirname(oldPath), { recursive: true });
    writeFileSync(oldPath, "old");
    const [destination] = await db
      .select()
      .from(backupDestinations)
      .limit(1);
    await db.insert(backupArtifacts).values({
      runId: oldRun.id,
      destinationId: destination!.id,
      key: oldKey,
      bytes: 3,
      sha256: "a".repeat(64),
      manifest: "{}",
      createdAt: oldDate,
    });
    const fresh = await runJob(daysJob.id);
    const freshFinished = await waitRun(fresh.id);
    expect(freshFinished.status).toBe("success");
    expect(freshFinished.log).toContain("Retention: pruned 1 archive(s)");
    expect(freshFinished.log).toContain(oldKey);
    expect(existsSync(oldPath)).toBe(false);
    expect(
      existsSync(join(getBackupsRoot(), freshFinished.artifacts[0].key))
    ).toBe(true);
    const remainingOld = await db
      .select()
      .from(backupArtifacts)
      .where(eq(backupArtifacts.runId, oldRun.id));
    expect(remainingOld).toEqual([]);
  });

  it("applies keepCount and keepDays together using the stricter limit", async () => {
    await api("/api/backups/destinations");
    const [destination] = await db
      .select()
      .from(backupDestinations)
      .where(eq(backupDestinations.name, "local"));
    expect(destination).toBeTruthy();
    const job = await createJob({
      name: "retention-both",
      recipe: "sqlite",
      config: {},
      keepCount: 2,
      keepDays: 7,
    });
    const seed = async (label: string, ageDays: number) => {
      const startedAt = new Date(Date.now() - ageDays * 86400000);
      const [run] = await db
        .insert(backupRuns)
        .values({
          jobId: job.id,
          trigger: "manual",
          status: "success",
          log: "",
          startedAt,
          finishedAt: startedAt,
        })
        .returning();
      const key = `${job.name}/${label}-${run!.id}/${label}.tar.gz`;
      const path = join(getBackupsRoot(), key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, label);
      await db.insert(backupArtifacts).values({
        runId: run!.id,
        destinationId: destination!.id,
        key,
        bytes: label.length,
        sha256: "a".repeat(64),
        manifest: "{}",
        createdAt: startedAt,
      });
      return { runId: run!.id, key, path };
    };
    const tooOld = await seed("too-old", 10);
    const countOut = await seed("count-out", 2);
    const kept = await seed("kept", 1);

    const fresh = await waitRun((await runJob(job.id)).id);
    expect(fresh.status).toBe("success");
    expect(fresh.log).toContain("Retention: pruned 2 archive(s)");
    expect(fresh.log).toContain(tooOld.key);
    expect(fresh.log).toContain(countOut.key);

    expect(existsSync(tooOld.path)).toBe(false);
    expect(existsSync(countOut.path)).toBe(false);
    expect(existsSync(kept.path)).toBe(true);
    expect(
      existsSync(join(getBackupsRoot(), fresh.artifacts[0].key))
    ).toBe(true);
    const remainingArtifacts = (
      await db.select().from(backupArtifacts)
    ).filter(
      (artifact) =>
        artifact.runId === tooOld.runId ||
        artifact.runId === countOut.runId ||
        artifact.runId === kept.runId ||
        artifact.runId === fresh.id
    );
    expect(
      remainingArtifacts.map((artifact) => artifact.runId).sort()
    ).toEqual([kept.runId, fresh.id].sort());
  });

  it("enforces retention per destination for a job", async () => {
    await api("/api/backups/destinations");
    const destinations = await api("/api/backups/destinations");
    const local = destinations.json.destinations.find(
      (destination: { name: string }) => destination.name === "local"
    );
    const created = await api("/api/backups/destinations", "POST", {
      name: "retention-secondary",
      kind: "local",
      config: {},
    });
    expect(created.status).toBe(201);
    const secondaryId = created.json.destination.id as string;
    const job = await createJob({
      name: "retention-multi-destination",
      recipe: "sqlite",
      config: {},
      keepCount: 1,
    });

    const first = await waitRun((await runJob(job.id)).id);
    await Bun.sleep(2);
    const second = await waitRun((await runJob(job.id)).id);
    expect(second.status).toBe("success");
    expect(
      existsSync(join(getBackupsRoot(), first.artifacts[0].key))
    ).toBe(false);
    expect(
      existsSync(join(getBackupsRoot(), second.artifacts[0].key))
    ).toBe(true);

    const switched = await api(`/api/backups/jobs/${job.id}`, "PUT", {
      destinationIds: [secondaryId],
    });
    expect(switched.status).toBe(200);
    await Bun.sleep(2);
    const third = await waitRun((await runJob(job.id)).id);
    expect(third.status).toBe("success");
    expect(
      existsSync(join(getBackupsRoot(), second.artifacts[0].key))
    ).toBe(true);
    expect(
      existsSync(join(getBackupsRoot(), third.artifacts[0].key))
    ).toBe(true);

    const switchedBack = await api(`/api/backups/jobs/${job.id}`, "PUT", {
      destinationIds: [local.id],
    });
    expect(switchedBack.status).toBe(200);
    await Bun.sleep(2);
    const fourth = await waitRun((await runJob(job.id)).id);
    expect(fourth.status).toBe("success");
    expect(fourth.log).toContain("Retention: pruned 1 archive(s)");
    expect(fourth.log).toContain(second.artifacts[0].key);
    expect(
      existsSync(join(getBackupsRoot(), second.artifacts[0].key))
    ).toBe(false);
    expect(
      existsSync(join(getBackupsRoot(), third.artifacts[0].key))
    ).toBe(true);
    expect(
      existsSync(join(getBackupsRoot(), fourth.artifacts[0].key))
    ).toBe(true);
  });

  it("keeps a successful run and logs when retention pruning fails", async () => {
    await api("/api/backups/destinations");
    const [destination] = await db
      .select()
      .from(backupDestinations)
      .where(eq(backupDestinations.name, "local"));
    const job = await createJob({
      name: "retention-failure",
      recipe: "sqlite",
      config: {},
      keepCount: 1,
    });
    const startedAt = new Date(Date.now() - 86400000);
    const [oldRun] = await db
      .insert(backupRuns)
      .values({
        jobId: job.id,
        trigger: "manual",
        status: "success",
        log: "",
        startedAt,
        finishedAt: startedAt,
      })
      .returning();
    const badKey = `../escape-${oldRun!.id}.tar.gz`;
    await db.insert(backupArtifacts).values({
      runId: oldRun!.id,
      destinationId: destination!.id,
      key: badKey,
      bytes: 3,
      sha256: "a".repeat(64),
      manifest: "{}",
      createdAt: startedAt,
    });

    const finished = await waitRun((await runJob(job.id)).id);
    expect(finished.status).toBe("success");
    expect(finished.error).toBeNull();
    expect(finished.log).toContain("Retention pruning failed:");
    expect(
      existsSync(join(getBackupsRoot(), finished.artifacts[0].key))
    ).toBe(true);
    const oldRows = await db
      .select()
      .from(backupArtifacts)
      .where(eq(backupArtifacts.runId, oldRun!.id));
    expect(oldRows).toHaveLength(1);
  });
});

describe("backup commit safety", () => {
  it("keeps the committed archive when the final log write fails", async () => {
    const job = await createJob({
      name: "late-log-failure",
      recipe: "sqlite",
      config: {},
      keepCount: 1,
    });
    const first = await waitRun((await runJob(job.id)).id);
    expect(first.status).toBe("success");

    const triggerName = "abort_backup_completion_log";
    db.$client.run(`DROP TRIGGER IF EXISTS ${triggerName}`);
    db.$client.run(
      `CREATE TRIGGER ${triggerName} BEFORE UPDATE OF log ON backup_runs WHEN NEW.log LIKE '%Backup completed successfully.%' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;`
    );
    try {
      const second = await waitRun((await runJob(job.id)).id);
      expect(second.status).toBe("success");
      expect(second.error).toBeNull();

      const artifacts = await db
        .select()
        .from(backupArtifacts)
        .where(eq(backupArtifacts.runId, second.id));
      expect(artifacts).toHaveLength(1);
      expect(existsSync(join(getBackupsRoot(), artifacts[0]!.key))).toBe(
        true
      );
      expect(
        existsSync(join(getBackupsRoot(), first.artifacts[0]!.key))
      ).toBe(false);
      const oldArtifacts = await db
        .select()
        .from(backupArtifacts)
        .where(eq(backupArtifacts.runId, first.id));
      expect(oldArtifacts).toEqual([]);
    } finally {
      db.$client.run(`DROP TRIGGER IF EXISTS ${triggerName}`);
    }
  });
});

describe("pre-deploy backups", () => {
  async function createDeployableStack(name: string) {
    const [repo] = await db
      .insert(repositories)
      .values({
        name: `${name}-repo`,
        url: `https://example.com/${name}.git`,
      })
      .returning();
    const [stack] = await db
      .insert(stacks)
      .values({
        repositoryId: repo.id,
        name,
        relativePath: `stacks/${name}`,
      })
      .returning();
    const stackDir = join(getRepoDir(repo.id), "stacks", name);
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "docker-compose.yaml"),
      "services:\n  app:\n    image: example/app:1.0\n"
    );
    return stack!;
  }

  it("runs a pre-deploy backup before compose and keeps the deploy working without jobs", async () => {
    const order: string[] = [];
    dockerStub.runComposeCommand = async (_path, command) => {
      order.push(`compose:${command.join(" ")}`);
      return { output: "deployed\n" };
    };
    const stack = await createDeployableStack("predeploy-ok");
    const job = await createJob({
      name: "predeploy-ok-backup",
      stackId: stack.id,
      recipe: "sqlite",
      config: {},
      backupBeforeDeploy: true,
    });
    const deploy = await api(`/api/stacks/${stack.name}/deploy`, "POST");
    expect(deploy.status).toBe(200);
    expect(order.some((entry) => entry.startsWith("compose:up"))).toBe(
      true
    );
    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs).toHaveLength(1);
    expect(runs.json.runs[0].trigger).toBe("pre-deploy");
    expect(runs.json.runs[0].status).toBe("success");

    order.length = 0;
    const plainStack = await createDeployableStack("predeploy-none");
    const plainDeploy = await api(
      `/api/stacks/${plainStack.name}/deploy`,
      "POST"
    );
    expect(plainDeploy.status).toBe(200);
    expect(order.some((entry) => entry.startsWith("compose:up"))).toBe(
      true
    );
  });

  it("blocks deploy on pre-deploy failure and names the job and run id", async () => {
    const commands: string[] = [];
    dockerStub.runComposeCommand = async (_path, command) => {
      commands.push(command.join(" "));
      return { output: "ok\n" };
    };
    dockerStub.execInContainer = async (options) => {
      if (options.argv[0] === "mkdir" || options.argv[0] === "rm") {
        return { exitCode: 0, output: "" };
      }
      return { exitCode: 1, output: "export broke\n" };
    };
    const stack = await createDeployableStack("predeploy-fail");
    const job = await createJob({
      name: "predeploy-fail-backup",
      stackId: stack.id,
      recipe: "exec-export",
      config: {
        container: "app-1",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
      backupBeforeDeploy: true,
    });
    const deploy = await api(`/api/stacks/${stack.name}/deploy`, "POST");
    expect(deploy.status).toBeGreaterThanOrEqual(400);
    expect(commands).toEqual(["pull --ignore-buildable"]);
    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs).toHaveLength(1);
    const run = runs.json.runs[0];
    expect(run.trigger).toBe("pre-deploy");
    expect(run.status).toBe("error");
    expect(deploy.json.detail).toContain("predeploy-fail-backup");
    expect(deploy.json.detail).toContain(run.id);
    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.status).toBe("error");
    expect(logs[0]!.output).toContain("predeploy-fail-backup");
    expect(logs[0]!.output).toContain(run.id);
  });

  it("continues deploy on failure when backupContinueOnFailure is set", async () => {
    let composeCalled = false;
    dockerStub.runComposeCommand = async (_path, command) => {
      if (command.includes("up")) composeCalled = true;
      return { output: "deployed\n" };
    };
    dockerStub.execInContainer = async (options) => {
      if (options.argv[0] === "mkdir" || options.argv[0] === "rm") {
        return { exitCode: 0, output: "" };
      }
      return { exitCode: 1, output: "export broke\n" };
    };
    const stack = await createDeployableStack("predeploy-continue");
    const job = await createJob({
      name: "predeploy-continue-backup",
      stackId: stack.id,
      recipe: "exec-export",
      config: {
        container: "app-1",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
      backupBeforeDeploy: true,
      backupContinueOnFailure: true,
    });
    const deploy = await api(`/api/stacks/${stack.name}/deploy`, "POST");
    expect(deploy.status).toBe(200);
    expect(composeCalled).toBe(true);
    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs).toHaveLength(1);
    expect(runs.json.runs[0].trigger).toBe("pre-deploy");
    expect(runs.json.runs[0].status).toBe("error");
    const logs = await db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.stackId, stack.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]!.status).toBe("success");
    expect(logs[0]!.output).toContain("predeploy-continue-backup");
    expect(logs[0]!.output).toContain("continuing deploy");
  });

  it("waits for an active run of a pre-deploy job before deploying", async () => {
    let releaseExec!: (value: {
      exitCode: number;
      output: string;
    }) => void;
    const gate = new Promise<{ exitCode: number; output: string }>(
      (resolve) => {
        releaseExec = resolve;
      }
    );
    let calls = 0;
    dockerStub.execInContainer = async (options) => {
      if (options.argv[0] === "mkdir" || options.argv[0] === "rm") {
        return { exitCode: 0, output: "" };
      }
      calls += 1;
      if (calls === 1) return gate;
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "export/x.txt", content: "x" }])
      );
    };
    let composeCalled = false;
    dockerStub.runComposeCommand = async (_path, command) => {
      if (command.includes("up")) composeCalled = true;
      return { output: "deployed\n" };
    };

    const stack = await createDeployableStack("predeploy-wait");
    const job = await createJob({
      name: "predeploy-wait-backup",
      stackId: stack.id,
      recipe: "exec-export",
      config: {
        container: "app-1",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
      },
      backupBeforeDeploy: true,
    });
    const manual = await runJob(job.id);
    let deploySettled = false;
    const deployPromise = api(
      `/api/stacks/${stack.name}/deploy`,
      "POST"
    ).then((result) => {
      deploySettled = true;
      return result;
    });
    await Bun.sleep(50);
    expect(deploySettled).toBe(false);
    expect(composeCalled).toBe(false);
    releaseExec({ exitCode: 0, output: "done" });

    const deploy = await deployPromise;
    expect(deploy.status).toBe(200);
    expect(composeCalled).toBe(true);
    const manualFinished = await waitRun(manual.id);
    expect(manualFinished.status).toBe("success");
    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs).toHaveLength(2);
    const preDeploy = runs.json.runs.find(
      (run: { trigger: string }) => run.trigger === "pre-deploy"
    );
    expect(preDeploy?.status).toBe("success");
  });

  it("does not deadlock when a manual run queues behind the deploy lock", async () => {
    let releasePull!: () => void;
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolve) => {
      pullStarted = resolve;
    });
    const pullGate = new Promise<void>((resolve) => {
      releasePull = resolve;
    });
    dockerStub.runComposeCommand = async (_path, command) => {
      if (command.includes("pull")) {
        pullStarted();
        await pullGate;
      }
      return { output: "deployed\n" };
    };
    const stack = await createDeployableStack("predeploy-lock");
    const job = await createJob({
      name: "predeploy-lock-backup",
      stackId: stack.id,
      recipe: "sqlite",
      config: {},
      backupBeforeDeploy: true,
    });

    const deployPromise = api(`/api/stacks/${stack.name}/deploy`, "POST");
    await pullStartedPromise;
    let started: { id: string };
    try {
      started = await runJob(job.id);
    } finally {
      releasePull();
    }
    const outcome = await Promise.race([
      deployPromise.then((res) => ({ kind: "deploy" as const, res })),
      Bun.sleep(2000).then(() => ({ kind: "timeout" as const })),
    ]);
    expect(outcome.kind).toBe("deploy");
    if (outcome.kind === "deploy") {
      expect(outcome.res.status).toBeGreaterThanOrEqual(400);
      expect(outcome.res.json.detail).toContain("predeploy-lock-backup");
    }
    const finished = await waitRun(started.id);
    expect(finished.status).toBe("success");
    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs).toHaveLength(1);
    expect(runs.json.runs[0].trigger).toBe("manual");
  });
});
