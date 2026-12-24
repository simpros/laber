import "./setup";
import { describe, it, expect, beforeAll, afterEach } from "bun:test";
import { readdirSync, existsSync } from "fs";
import { join } from "path";
import {
  db,
  backupJobs,
  backupDestinations,
  backupArtifacts,
  repositories,
  stacks,
  coreConfig,
} from "@laber/db";
import { eq } from "drizzle-orm";
import { app } from "../src/app";
import { ownerSession, req, jsonReq } from "./helpers";
import { dockerStub, resetDockerStub } from "./docker-stub";
import { TEST_DATA_DIR } from "./setup";
import { buildGzipArchive } from "../src/lib/backups/archive";
import {
  buildDockerExecArgv,
  buildVolumeArchiveArgv,
} from "../src/lib/backups/docker-argv";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
  await db.delete(backupJobs);
  await db.delete(backupDestinations);
  await db.delete(coreConfig);
});

afterEach(() => {
  resetDockerStub();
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
    expect(unknown.json.error).toContain("Unknown backup recipe");

    const badPath = await api("/api/backups/jobs", "POST", {
      name: "bad-path",
      recipe: "container-files",
      config: { container: "grafana-1", paths: ["/etc/../secret"] },
    });
    expect(badPath.status).toBe(400);
    expect(badPath.json.error).toContain("Invalid config");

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
    expect(invalidUpdate.json.error).toContain("Invalid config");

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

    const manifest = artifact.manifest;
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.job.name).toBe("sqlite-nightly");
    expect(manifest.stack.name).toBe("backup-stack");
    expect(manifest.recipe).toBe("sqlite");
    expect(manifest.config).toEqual({});
    expect(typeof manifest.createdAt).toBe("string");
    expect(Array.isArray(manifest.imageRefs)).toBe(true);
    expect(typeof manifest.laberVersion).toBe("string");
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

    const runs = await api(`/api/backups/runs?jobId=${job.id}`);
    expect(runs.json.runs).toHaveLength(1);
    expect(runs.json.runs[0].artifacts).toHaveLength(1);

    const jobs = await api("/api/backups/jobs");
    const listed = jobs.json.jobs.find(
      (j: { id: string }) => j.id === job.id
    );
    expect(listed.stackName).toBe("backup-stack");
    expect(listed.lastRun.status).toBe("success");

    const tmpDir = join(TEST_DATA_DIR, "tmp");
    if (existsSync(tmpDir)) {
      expect(readdirSync(tmpDir)).toEqual([]);
    }
  });

  it("captures exec-export output with stubbed Docker and cleans up", async () => {
    const execCalls: Array<{ argv: string[]; user?: string }> = [];
    dockerStub.execInContainer = async (options) => {
      execCalls.push({ argv: options.argv, user: options.user });
      if (options.argv[0] === "document_exporter") {
        return { exitCode: 0, output: "exported 2 documents\n" };
      }
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async ({ path }) => {
      if (path === "/tmp/export/manifest.json") {
        return buildGzipArchive({ "manifest.json": "{}" });
      }
      if (path === "/tmp/export") {
        return buildGzipArchive({
          "export/manifest.json": "{}",
          "export/doc-1.txt": "hello world",
        });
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
        argv: ["document_exporter", "/tmp/export"],
        user: "paperless",
      },
      {
        argv: ["rm", "-rf", "--", "/tmp/export"],
        user: undefined,
      },
    ]);

    const download = await downloadArtifact(finished.artifacts[0].id);
    const files = await new Bun.Archive(
      new Uint8Array(await download.arrayBuffer())
    ).files();
    expect(await files.get("files/tmp/export/manifest.json")?.text()).toBe(
      "{}"
    );
    expect(await files.get("files/tmp/export/doc-1.txt")?.text()).toBe(
      "hello world"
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
    dockerStub.getContainerArchive = async ({ path }) => {
      events.push(`archive:${path}`);
      if (path === "/etc/grafana") {
        return buildGzipArchive({
          "grafana/grafana.ini": "a=1",
          "grafana/provisioning/dashboards.yaml": "apiVersion: 1",
        });
      }
      if (path === "/var/lib/grafana/dashboards") {
        return buildGzipArchive({ "dashboards/d.json": "{}" });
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
    expect(await files.get("files/etc/grafana/grafana.ini")?.text()).toBe(
      "a=1"
    );
    expect(
      await files
        .get("files/etc/grafana/provisioning/dashboards.yaml")
        ?.text()
    ).toBe("apiVersion: 1");
    expect(
      await files.get("files/var/lib/grafana/dashboards/d.json")?.text()
    ).toBe("{}");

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
    dockerStub.stopContainer = async (container) => {
      events.push(`stop:${container}`);
    };
    dockerStub.startContainer = async (container) => {
      events.push(`start:${container}`);
    };
    dockerStub.captureVolumeArchive = async (options) => {
      capturedArg.value = options;
      events.push("volume");
      return buildGzipArchive({
        "file.txt": "volume-data",
        "nested/x.txt": "nested-data",
      });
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
      await files.get("volumes/paperless_media/file.txt")?.text()
    ).toBe("volume-data");
    expect(
      await files.get("volumes/paperless_media/nested/x.txt")?.text()
    ).toBe("nested-data");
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
    dockerStub.execInContainer = async () => {
      calls += 1;
      if (calls === 1) return execGate;
      return { exitCode: 0, output: "" };
    };
    dockerStub.getContainerArchive = async () =>
      buildGzipArchive({ "export/x.txt": "x" });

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
    expect(second.json.error).toContain("already in progress");

    releaseExec({ exitCode: 0, output: "done" });
    const finished = await waitRun(first.json.run.id);
    expect(finished.status).toBe("success");
  });
});
