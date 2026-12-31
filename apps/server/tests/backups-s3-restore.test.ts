import "./setup";
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import {
  db,
  backupArtifacts,
  backupDestinations,
  backupRestores,
  repositories,
  stacks,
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
import {
  buildDockerPutArchiveArgv,
  buildVolumeRestoreArgv,
} from "../src/routes/backups/docker-argv";
import type { ContainerInfo } from "../src/libs/types";
import { recoverInterruptedBackupRuns } from "../src/routes/backups/service";
import { acquireRepoLock } from "../src/libs/repo-lock";

let cookie = "";
let baseUrl = "";

const objects = new Map<string, Uint8Array>();
let failPuts = false;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  ({ cookie } = await ownerSession());
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname.slice(1));
      const slash = path.indexOf("/");
      const bucket = slash === -1 ? path : path.slice(0, slash);
      const key = slash === -1 ? "" : path.slice(slash + 1);
      if (request.method === "PUT") {
        if (failPuts) return new Response("denied", { status: 403 });
        objects.set(
          `${bucket}/${key}`,
          new Uint8Array(await request.arrayBuffer())
        );
        return new Response(null, {
          status: 200,
          headers: { etag: '"a"' },
        });
      }
      if (
        request.method === "GET" &&
        key !== "" &&
        !url.searchParams.has("list-type")
      ) {
        const body = objects.get(`${bucket}/${key}`);
        if (!body) return new Response("missing", { status: 404 });
        return new Response(body, {
          status: 200,
          headers: {
            "content-length": String(body.length),
            "content-type": "application/octet-stream",
            etag: '"a"',
          },
        });
      }
      if (request.method === "HEAD" && key !== "") {
        const body = objects.get(`${bucket}/${key}`);
        if (!body) return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(body.length),
            "content-type": "application/octet-stream",
            etag: '"a"',
            "last-modified": new Date().toUTCString(),
          },
        });
      }
      if (request.method === "DELETE") {
        objects.delete(`${bucket}/${key}`);
        return new Response(null, { status: 204 });
      }
      if (request.method === "GET") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const contents = [...objects.entries()]
          .filter(([k]) => k.startsWith(`${bucket}/${prefix}`))
          .map(
            ([k, v]) =>
              `<Contents><Key>${k.slice(bucket.length + 1)}</Key><Size>${v.length}</Size><LastModified>${new Date().toISOString()}</LastModified><ETag>"a"</ETag></Contents>`
          )
          .join("");
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${prefix}</Prefix><KeyCount>${contents.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
          { status: 200, headers: { "content-type": "application/xml" } }
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

afterEach(() => {
  resetDockerStub();
  failPuts = false;
});

async function api(path: string, method = "GET", body?: unknown) {
  const res = await app.handle(
    method === "GET"
      ? req(path, { headers: { cookie } })
      : jsonReq(path, method, body, cookie)
  );
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

function s3Config(extra: Record<string, unknown> = {}) {
  return {
    endpoint: baseUrl,
    bucket: "test-bucket",
    region: "us-east-1",
    accessKeyId: "AKIA",
    secretAccessKey: "super-secret-key",
    sessionToken: "session-token-xyz",
    ...extra,
  };
}

async function createStack(name: string) {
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
      repositoryId: repo!.id,
      name,
      relativePath: `stacks/${name}`,
    })
    .returning();
  const dir = join(getRepoDir(repo!.id), "stacks", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "docker-compose.yaml"),
    "services:\n  app:\n    image: example/app:1.0\n"
  );
  return stack!;
}

function writeTarField(
  header: Uint8Array,
  offset: number,
  length: number,
  value: number
) {
  const text = value.toString(8).padStart(length - 1, "0");
  for (let i = 0; i < length - 1; i++)
    header[offset + i] = text.charCodeAt(i);
  header[offset + length - 1] = 0;
}

function buildTar(
  entries: Array<{ name: string; content?: string }>
): Uint8Array {
  const encoder = new TextEncoder();
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const header = new Uint8Array(512);
    header.set(encoder.encode(entry.name).subarray(0, 100), 0);
    writeTarField(header, 100, 8, 0o644);
    writeTarField(header, 108, 8, 0);
    writeTarField(header, 116, 8, 0);
    const content = encoder.encode(entry.content ?? "");
    writeTarField(header, 124, 12, content.length);
    writeTarField(header, 136, 12, 1700000000);
    header.fill(32, 148, 156);
    header[156] = "0".charCodeAt(0);
    header.set(encoder.encode("ustar"), 257);
    header[262] = 0;
    header[263] = 48;
    header[264] = 48;
    let checksum = 0;
    for (const byte of header) checksum += byte;
    const checksumText = checksum.toString(8).padStart(6, "0");
    for (let i = 0; i < 6; i++)
      header[148 + i] = checksumText.charCodeAt(i);
    header[154] = 0;
    header[155] = 32;
    blocks.push(header, content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad > 0) blocks.push(new Uint8Array(pad));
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

function container(
  name: string,
  image = "example/app:1.0"
): ContainerInfo {
  return {
    id: name,
    name,
    image,
    state: "running",
    status: "Up",
    ports: [],
    labels: {},
    networks: [],
    createdAt: new Date().toISOString(),
  };
}

async function createJob(body: Record<string, unknown>) {
  const res = await api("/api/backups/jobs", "POST", {
    config: {},
    ...body,
  });
  expect(res.status).toBe(201);
  return res.json.job as { id: string; name: string };
}

// The run row turns terminal before retention and the final log write, so
// wait for the closing log line too.
const SETTLED_LOG =
  /^Backup (completed successfully\.|finished with \d+ failed destination\(s\)\.|failed: )/m;

async function waitRun(runId: string) {
  for (let i = 0; i < 400; i++) {
    const res = await api(`/api/backups/runs/${runId}`);
    const run = res.json.run;
    if (run.status !== "running" && SETTLED_LOG.test(run.log)) return run;
    await Bun.sleep(15);
  }
  throw new Error("run timeout");
}

async function runJob(jobId: string) {
  const started = await api(`/api/backups/jobs/${jobId}/run`, "POST");
  expect(started.status).toBe(201);
  return waitRun(started.json.run.id);
}

async function waitRestore(restoreId: string) {
  for (let i = 0; i < 400; i++) {
    const res = await api(`/api/backups/restores/${restoreId}`);
    if (res.json.restore.status !== "running") return res.json.restore;
    await Bun.sleep(15);
  }
  throw new Error("restore timeout");
}

describe("destination config and S3", () => {
  it("validates s3 config, masks secrets, preserves on update and tests round trip", async () => {
    const created = await api("/api/backups/destinations", "POST", {
      name: "s3-mask-test",
      kind: "s3",
      config: s3Config({ prefix: "/team//backups/" }),
    });
    expect(created.status).toBe(201);
    const destination = created.json.destination;
    expect(destination.hasSecret).toBe(true);
    expect(destination.hasSessionToken).toBe(true);
    expect(destination.config.secretAccessKey).toBeUndefined();
    expect(destination.config.sessionToken).toBeUndefined();
    expect(destination.config.prefix).toBe("team/backups");
    expect(JSON.stringify(destination)).not.toContain("super-secret-key");
    expect(JSON.stringify(destination)).not.toContain("session-token-xyz");
    expect(destination.config.pathStyle).toBe(true);

    const row = (
      await db
        .select()
        .from(backupDestinations)
        .where(eq(backupDestinations.id, destination.id))
    )[0]!;
    const stored = JSON.parse(row.config);
    expect(stored.secretAccessKey).toBe("super-secret-key");

    const updated = await api(
      `/api/backups/destinations/${destination.id}`,
      "PUT",
      {
        name: "s3-mask-test",
        config: s3Config({ prefix: "team/backups" }),
      }
    );
    expect(updated.status).toBe(200);
    expect(updated.json.destination.hasSecret).toBe(true);
    const rowAfter = (
      await db
        .select()
        .from(backupDestinations)
        .where(eq(backupDestinations.id, destination.id))
    )[0]!;
    expect(JSON.parse(rowAfter.config).secretAccessKey).toBe(
      "super-secret-key"
    );

    const tested = await api(
      `/api/backups/destinations/${destination.id}/test`,
      "POST"
    );
    expect(tested.status).toBe(200);
    expect(tested.json.ok).toBe(true);
    expect(tested.json.message).toContain("test-bucket");

    const bad = await api("/api/backups/destinations", "POST", {
      name: "s3-bad-endpoint",
      kind: "s3",
      config: s3Config({ endpoint: "http://127.0.0.1:9" }),
    });
    expect(bad.status).toBe(201);
    const badTest = await api(
      `/api/backups/destinations/${bad.json.destination.id}/test`,
      "POST"
    );
    expect(badTest.status).toBe(200);
    expect(badTest.json.ok).toBe(false);
    expect(typeof badTest.json.message).toBe("string");
    expect(badTest.json.message.length).toBeGreaterThan(0);
  });

  it("accepts and normalizes trimmed or uppercase S3 endpoint schemes", async () => {
    const cases: Array<[string, string]> = [
      ["HTTP://example.com/", "HTTP://example.com"],
      [" https://example.com/ ", "https://example.com"],
    ];
    for (const [endpoint, expected] of cases) {
      const res = await api("/api/backups/destinations", "POST", {
        name: `s3-endpoint-${Math.random().toString(36).slice(2)}`,
        kind: "s3",
        config: s3Config({ endpoint }),
      });
      expect(res.status).toBe(201);
      expect(res.json.destination.config.endpoint).toBe(expected);
    }
  });

  it("rejects missing or invalid S3 config with 400", async () => {
    for (const config of [
      {},
      {
        endpoint: "not a url",
        bucket: "b",
        accessKeyId: "a",
        secretAccessKey: "s",
      },
      {
        endpoint: "https://?x",
        bucket: "b",
        accessKeyId: "a",
        secretAccessKey: "s",
      },
      {
        endpoint: "https://#x",
        bucket: "b",
        accessKeyId: "a",
        secretAccessKey: "s",
      },
      {
        endpoint: "https://:80",
        bucket: "b",
        accessKeyId: "a",
        secretAccessKey: "s",
      },
      s3Config({ prefix: "../escape" }),
      { ...s3Config(), secretAccessKey: "" },
    ]) {
      const res = await api("/api/backups/destinations", "POST", {
        name: `s3-invalid-${Math.random().toString(36).slice(2)}`,
        kind: "s3",
        config,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("multi-destination runs and retention", () => {
  it("fans out to local and S3, records matching checksums, and resolves destination names", async () => {
    const s3 = await api("/api/backups/destinations", "POST", {
      name: "s3-fanout",
      kind: "s3",
      config: s3Config({ prefix: "fanout" }),
    });
    expect(s3.status).toBe(201);
    const destinations = await api("/api/backups/destinations");
    const local = destinations.json.destinations.find(
      (d: { name: string }) => d.name === "local"
    );
    const job = await createJob({
      name: "fanout-job",
      recipe: "sqlite",
      config: {},
      destinationIds: [local.id, s3.json.destination.id],
    });
    const jobDetail = await api(`/api/backups/jobs/${job.id}`);
    expect(jobDetail.json.job.destinationIds).toEqual([
      local.id,
      s3.json.destination.id,
    ]);
    expect(jobDetail.json.job.destinationNames).toEqual([
      "local",
      "s3-fanout",
    ]);
    expect(
      jobDetail.json.job.destinations.map((d: { name: string }) => d.name)
    ).toEqual(["local", "s3-fanout"]);

    const finished = await runJob(job.id);
    expect(finished.status).toBe("success");
    expect(finished.artifacts).toHaveLength(2);
    expect(finished.artifacts[0].sha256).toBe(
      finished.artifacts[1].sha256
    );
    expect(
      finished.artifacts
        .map((a: { destinationName: string }) => a.destinationName)
        .sort()
    ).toEqual(["local", "s3-fanout"]);
    const keys = [...objects.keys()].filter((k) =>
      k.startsWith("test-bucket/fanout/fanout-job/")
    );
    expect(keys).toHaveLength(1);
    const s3Key = keys[0]!;
    expect(s3Key).toContain("/fanout-job-");
    const localKey = finished.artifacts.find(
      (a: { destinationKind: string }) => a.destinationKind === "local"
    )!.key;
    expect(existsSync(join(getBackupsRoot(), localKey))).toBe(true);

    const s3Artifact = finished.artifacts.find(
      (a: { destinationKind: string }) => a.destinationKind === "s3"
    )!;
    const s3Download = await app.handle(
      req(`/api/backups/artifacts/${s3Artifact.id}/download`, {
        headers: { cookie },
      })
    );
    expect(s3Download.status).toBe(200);
    expect(s3Download.headers.get("content-length")).toBe(
      String(s3Artifact.bytes)
    );
    const s3Bytes = new Uint8Array(await s3Download.arrayBuffer());
    expect(
      new Bun.CryptoHasher("sha256").update(s3Bytes).digest("hex")
    ).toBe(s3Artifact.sha256);
  });

  it("marks a partially failed run error, keeps successful artifact and logs destination", async () => {
    const bad = await api("/api/backups/destinations", "POST", {
      name: "s3-fail",
      kind: "s3",
      config: s3Config({ endpoint: "http://127.0.0.1:9" }),
    });
    expect(bad.status).toBe(201);
    const destinations = await api("/api/backups/destinations");
    const local = destinations.json.destinations.find(
      (d: { name: string }) => d.name === "local"
    );
    const job = await createJob({
      name: "partial-failure",
      recipe: "sqlite",
      config: {},
      destinationIds: [local.id, bad.json.destination.id],
    });
    const finished = await runJob(job.id);
    expect(finished.status).toBe("error");
    expect(finished.error).toContain("s3-fail");
    expect(finished.log).toContain("s3-fail");
    expect(finished.artifacts).toHaveLength(1);
    expect(finished.artifacts[0].destinationName).toBe("local");
    expect(
      existsSync(join(getBackupsRoot(), finished.artifacts[0].key))
    ).toBe(true);
  });

  it("prunes per destination by count including S3 objects", async () => {
    const s3 = await api("/api/backups/destinations", "POST", {
      name: "s3-retention",
      kind: "s3",
      config: s3Config({ prefix: "ret" }),
    });
    expect(s3.status).toBe(201);
    const destinations = await api("/api/backups/destinations");
    const local = destinations.json.destinations.find(
      (d: { name: string }) => d.name === "local"
    );
    const job = await createJob({
      name: "retention-s3",
      recipe: "sqlite",
      config: {},
      destinationIds: [local.id, s3.json.destination.id],
      keepCount: 1,
    });
    const first = await runJob(job.id);
    expect(first.status).toBe("success");
    await Bun.sleep(2);
    const second = await runJob(job.id);
    expect(second.status).toBe("success");
    expect(second.log).toContain("Retention: pruned");
    const firstLocal = first.artifacts.find(
      (a: { destinationKind: string }) => a.destinationKind === "local"
    )!;
    const secondLocal = second.artifacts.find(
      (a: { destinationKind: string }) => a.destinationKind === "local"
    )!;
    expect(existsSync(join(getBackupsRoot(), firstLocal.key))).toBe(false);
    expect(existsSync(join(getBackupsRoot(), secondLocal.key))).toBe(true);
    const s3Keys = [...objects.keys()].filter((k) =>
      k.startsWith("test-bucket/ret/retention-s3/")
    );
    expect(s3Keys).toHaveLength(1);
    const s3Second = second.artifacts.find(
      (a: { destinationKind: string }) => a.destinationKind === "s3"
    )!;
    expect(s3Keys[0]).toBe(`test-bucket/${s3Second.key}`);
    const rows = await db
      .select()
      .from(backupArtifacts)
      .where(eq(backupArtifacts.runId, first.id));
    expect(rows).toHaveLength(0);
  });

  it("does not prune a destination whose upload failed", async () => {
    const s3 = await api("/api/backups/destinations", "POST", {
      name: "s3-retention-fail",
      kind: "s3",
      config: s3Config({ prefix: "retfail" }),
    });
    expect(s3.status).toBe(201);
    const destinations = await api("/api/backups/destinations");
    const local = destinations.json.destinations.find(
      (d: { name: string }) => d.name === "local"
    );
    const job = await createJob({
      name: "retention-s3-failure",
      recipe: "sqlite",
      config: {},
      destinationIds: [local.id, s3.json.destination.id],
      keepDays: 7,
    });
    const first = await runJob(job.id);
    expect(first.status).toBe("success");
    const oldLocal = first.artifacts.find(
      (a: { destinationKind: string }) => a.destinationKind === "local"
    )!;
    const oldS3 = first.artifacts.find(
      (a: { destinationKind: string }) => a.destinationKind === "s3"
    )!;
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    for (const artifact of [oldLocal, oldS3]) {
      await db
        .update(backupArtifacts)
        .set({ createdAt: oldDate })
        .where(eq(backupArtifacts.id, artifact.id));
    }
    failPuts = true;
    const second = await runJob(job.id);
    expect(second.status).toBe("error");
    expect(second.artifacts).toHaveLength(1);
    expect(existsSync(join(getBackupsRoot(), oldLocal.key))).toBe(false);
    expect(objects.has(`test-bucket/${oldS3.key}`)).toBe(true);
    const oldS3Rows = await db
      .select()
      .from(backupArtifacts)
      .where(eq(backupArtifacts.id, oldS3.id));
    expect(oldS3Rows).toHaveLength(1);
  });
});

describe("restore flows", () => {
  it("restores container-files with stop, put and start", async () => {
    const stack = await createStack("restore-files");
    const calls: string[] = [];
    dockerStub.listContainers = async () => [container("files-1")];
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "data/value.txt", content: "backup-data" }])
      );
    };
    dockerStub.stopContainer = async (name) => {
      calls.push(`stop:${name}`);
      return true;
    };
    dockerStub.startContainer = async (name) => {
      calls.push(`start:${name}`);
    };
    dockerStub.putContainerArchive = async (options) => {
      calls.push(`put:${options.container}:${options.containerPath}`);
      expect(existsSync(options.tarPath)).toBe(true);
    };
    const job = await createJob({
      name: "restore-files-job",
      stackId: stack.id,
      recipe: "container-files",
      config: {
        container: "files-1",
        paths: ["/data"],
        stop: ["files-1"],
      },
    });
    const run = await runJob(job.id);
    expect(run.status).toBe("success");
    calls.length = 0;

    const started = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(started.status).toBe(201);
    const finished = await waitRestore(started.json.restore.id);
    expect(finished.status).toBe("success");
    expect(calls).toEqual([
      "stop:files-1",
      "put:files-1:/data",
      "start:files-1",
    ]);
    expect(finished.log).toContain("Restoring /data");
  });

  it("restores volume-archive with stop, volume stream and start", async () => {
    const stack = await createStack("restore-volume");
    const calls: string[] = [];
    dockerStub.listContainers = async () => [container("vol-1")];
    dockerStub.captureVolumeArchive = async (options) => {
      if (!options.destPath) throw new Error("missing destPath");
      writeFileSync(
        options.destPath,
        buildTar([{ name: "value.txt", content: "volume-data" }])
      );
    };
    dockerStub.volumeExists = async () => true;
    dockerStub.stopContainer = async (name) => {
      calls.push(`stop:${name}`);
      return true;
    };
    dockerStub.startContainer = async (name) => {
      calls.push(`start:${name}`);
    };
    dockerStub.restoreVolumeArchive = async (options) => {
      calls.push(`restore:${options.volume}:${options.helperImage}`);
      expect(existsSync(options.tarPath)).toBe(true);
    };
    const job = await createJob({
      name: "restore-volume-job",
      stackId: stack.id,
      recipe: "volume-archive",
      config: {
        volume: "demo_media",
        helperImage: "alpine:3",
        stop: ["vol-1"],
      },
    });
    const run = await runJob(job.id);
    expect(run.status).toBe("success");
    calls.length = 0;
    const started = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(started.status).toBe(201);
    const finished = await waitRestore(started.json.restore.id);
    expect(finished.status).toBe("success");
    expect(calls).toEqual([
      "stop:vol-1",
      "restore:demo_media:alpine:3",
      "start:vol-1",
    ]);
  });

  it("restores exec-export by placing files at restore.paths and running argv", async () => {
    const stack = await createStack("restore-exec");
    const calls: string[] = [];
    dockerStub.listContainers = async () => [container("exec-1")];
    dockerStub.execInContainer = async (options) => {
      calls.push(`exec:${options.user ?? ""}:${options.argv.join(" ")}`);
      if (options.argv[0] === "mkdir" || options.argv[0] === "rm") {
        return { exitCode: 0, output: "" };
      }
      return { exitCode: 0, output: "exported\n" };
    };
    dockerStub.getContainerArchive = async ({ path, destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      if (path === "/tmp/export/manifest.json") {
        writeFileSync(
          destPath,
          buildTar([{ name: "manifest.json", content: "{}" }])
        );
        return;
      }
      if (path === "/tmp/export") {
        writeFileSync(
          destPath,
          buildTar([{ name: "export/doc.txt", content: "doc" }])
        );
        return;
      }
      throw new Error(`unexpected path ${path}`);
    };
    const job = await createJob({
      name: "restore-exec-job",
      stackId: stack.id,
      recipe: "exec-export",
      config: {
        container: "exec-1",
        user: "exporter",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
        requirePaths: ["/tmp/export/manifest.json"],
      },
    });
    const run = await runJob(job.id);
    expect(run.status).toBe("success");

    const refused = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(refused.status).toBe(400);
    expect(refused.json.detail).toContain("restore");

    const updated = await api(`/api/backups/jobs/${job.id}`, "PUT", {
      config: {
        container: "exec-1",
        user: "exporter",
        argv: ["exporter", "/tmp/export"],
        outputPaths: ["/tmp/export"],
        requirePaths: ["/tmp/export/manifest.json"],
        restore: {
          argv: ["importer", "/tmp/import"],
          paths: ["/tmp/import"],
          user: "importer",
        },
      },
    });
    expect(updated.status).toBe(200);
    calls.length = 0;
    const restarted = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(restarted.status).toBe(201);
    const finished = await waitRestore(restarted.json.restore.id);
    expect(finished.status).toBe("success");
    expect(calls.some((call) => call.includes("importer"))).toBe(true);
    const restores = await api(`/api/backups/restores?jobId=${job.id}`);
    expect(restores.json.restores).toHaveLength(1);
    expect(restores.json.restores[0].status).toBe("success");
  });

  it("refuses sqlite restore with a clear message", async () => {
    const job = await createJob({
      name: "restore-sqlite-job",
      recipe: "sqlite",
      config: {},
    });
    const run = await runJob(job.id);
    const refused = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(refused.status).toBe(400);
    expect(refused.json.detail).toContain("sqlite");
    expect(refused.json.detail.toLowerCase()).toContain("manual");
  });

  it("rejects checksum mismatch, manifest mismatch and missing stack containers", async () => {
    const stack = await createStack("restore-guards");
    const otherStack = await createStack("restore-guards-other");
    dockerStub.listContainers = async () => [container("guard-1")];
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "data/x", content: "x" }])
      );
    };
    const job = await createJob({
      name: "restore-guards-job",
      stackId: stack.id,
      recipe: "container-files",
      config: {
        container: "guard-1",
        paths: ["/data"],
        stop: ["guard-1"],
      },
    });
    const run = await runJob(job.id);
    const artifact = run.artifacts[0];

    const archivePath = join(getBackupsRoot(), artifact.key);
    const original = readFileSync(archivePath);
    writeFileSync(
      archivePath,
      Buffer.concat([Buffer.from(original), Buffer.from("x")])
    );
    const tampered = await api(
      `/api/backups/artifacts/${artifact.id}/restore`,
      "POST"
    );
    expect(tampered.status).toBe(400);
    expect(tampered.json.detail.toLowerCase()).toContain("checksum");
    writeFileSync(archivePath, original);

    await api(`/api/backups/jobs/${job.id}`, "PUT", {
      stackId: otherStack.id,
    });
    const mismatch = await api(
      `/api/backups/artifacts/${artifact.id}/restore`,
      "POST"
    );
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.detail).toContain("stack");
    await api(`/api/backups/jobs/${job.id}`, "PUT", { stackId: stack.id });

    dockerStub.listContainers = async () => [];
    const missing = await api(
      `/api/backups/artifacts/${artifact.id}/restore`,
      "POST"
    );
    expect(missing.status).toBe(400);
    expect(missing.json.detail).toContain("has no containers");
  });

  it("rejects concurrent restore and backup on the same stack", async () => {
    const stack = await createStack("restore-concurrency");
    dockerStub.listContainers = async () => [container("conc-1")];
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "data/x", content: "x" }])
      );
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let startedRestore = false;
    dockerStub.stopContainer = async () => true;
    dockerStub.startContainer = async () => {};
    dockerStub.putContainerArchive = async () => {
      startedRestore = true;
      await gate;
    };
    const job = await createJob({
      name: "restore-concurrency-job",
      stackId: stack.id,
      recipe: "container-files",
      config: { container: "conc-1", paths: ["/data"], stop: ["conc-1"] },
    });
    const run = await runJob(job.id);
    const first = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(first.status).toBe(201);
    for (let i = 0; i < 100 && !startedRestore; i++) await Bun.sleep(10);
    expect(startedRestore).toBe(true);

    const second = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(second.status).toBe(409);
    const backup = await api(`/api/backups/jobs/${job.id}/run`, "POST");
    expect(backup.status).toBe(409);
    release();
    const finished = await waitRestore(first.json.restore.id);
    expect(finished.status).toBe("success");
    const restores = await db
      .select()
      .from(backupRestores)
      .where(eq(backupRestores.jobId, job.id));
    expect(restores).toHaveLength(1);
  });

  it("recovers an interrupted restore by restarting containers and closing the row", async () => {
    const job = await createJob({
      name: "interrupted-restore-job",
      recipe: "sqlite",
      config: {},
    });
    const run = await runJob(job.id);
    const [restore] = await db
      .insert(backupRestores)
      .values({
        artifactId: run.artifacts[0].id,
        jobId: job.id,
        status: "running",
        log: "before crash\n",
        startedAt: new Date(),
      })
      .returning();
    const workDir = join(getBackupsTmpRoot(), `restore-${restore!.id}`);
    mkdirSync(join(workDir, "contents"), { recursive: true });
    writeFileSync(join(workDir, "contents", "manifest.json"), "{}");
    writeFileSync(
      join(workDir, "stopped-containers.json"),
      JSON.stringify(["app-1"])
    );
    const started: string[] = [];
    dockerStub.startContainer = async (container) => {
      started.push(container);
    };

    await recoverInterruptedBackupRuns();

    const [updated] = await db
      .select()
      .from(backupRestores)
      .where(eq(backupRestores.id, restore!.id));
    expect(updated.status).toBe("error");
    expect(updated.error).toContain("Interrupted by restart");
    expect(updated.error).toContain("restarted container(s): app-1");
    expect(updated.finishedAt).not.toBeNull();
    expect(started).toEqual(["app-1"]);
    expect(existsSync(workDir)).toBe(false);
  });

  it("surfaces Docker failures in the restore gate", async () => {
    const stack = await createStack("restore-docker-outage");
    dockerStub.listContainers = async () => [container("outage-1")];
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "data/x", content: "x" }])
      );
    };
    const job = await createJob({
      name: "restore-outage-job",
      stackId: stack.id,
      recipe: "container-files",
      config: { container: "outage-1", paths: ["/data"] },
    });
    const run = await runJob(job.id);
    dockerStub.listContainers = async () => {
      throw new Error("docker daemon unavailable");
    };
    const failed = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(failed.json)).not.toContain("has no containers");
    const rows = await db
      .select()
      .from(backupRestores)
      .where(eq(backupRestores.jobId, job.id));
    expect(rows).toEqual([]);
  });

  it("returns 404 only when a local artifact file is missing", async () => {
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "data/x", content: "x" }])
      );
    };
    const job = await createJob({
      name: "restore-missing-file-job",
      recipe: "container-files",
      config: { container: "missing-1", paths: ["/data"] },
    });
    const run = await runJob(job.id);
    const artifact = run.artifacts[0];
    rmSync(join(getBackupsRoot(), artifact.key), { force: true });
    const missing = await api(
      `/api/backups/artifacts/${artifact.id}/restore`,
      "POST"
    );
    expect(missing.status).toBe(404);
    expect(missing.json.detail).toContain("not found");
    const download = await api(
      `/api/backups/artifacts/${artifact.id}/download`
    );
    expect(download.status).toBe(404);
  });

  it("marks a failed restore row error and releases its lock", async () => {
    const stack = await createStack("restore-row-error");
    dockerStub.listContainers = async () => [container("err-1")];
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "data/x", content: "x" }])
      );
    };
    dockerStub.putContainerArchive = async () => {
      throw new Error("docker cp exploded");
    };
    const job = await createJob({
      name: "restore-row-error-job",
      stackId: stack.id,
      recipe: "container-files",
      config: { container: "err-1", paths: ["/data"] },
    });
    const run = await runJob(job.id);
    const started = await api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    );
    expect(started.status).toBe(201);
    const finished = await waitRestore(started.json.restore.id);
    expect(finished.status).toBe("error");
    expect(finished.error).toContain("docker cp exploded");
    const rows = await db
      .select()
      .from(backupRestores)
      .where(eq(backupRestores.id, started.json.restore.id));
    expect(rows[0]?.status).toBe("error");
  });

  it("takes the repo lock for manual backups", async () => {
    const stack = await createStack("backup-repo-lock");
    const job = await createJob({
      name: "backup-repo-lock-job",
      stackId: stack.id,
      recipe: "sqlite",
      config: {},
    });
    const release = await acquireRepoLock(stack.repositoryId);
    let started: { status: number; json: { run: { id: string } } };
    try {
      started = await api(`/api/backups/jobs/${job.id}/run`, "POST");
      expect(started.status).toBe(201);
      await Bun.sleep(80);
      const during = await api(`/api/backups/runs/${started.json.run.id}`);
      expect(during.json.run.status).toBe("running");
      expect(during.json.run.log).not.toContain("Recipe:");
    } finally {
      release();
    }
    const finished = await waitRun(started!.json.run.id);
    expect(finished.status).toBe("success");
  });

  it("takes the repo lock for restores", async () => {
    const stack = await createStack("restore-repo-lock");
    dockerStub.listContainers = async () => [container("lock-1")];
    dockerStub.getContainerArchive = async ({ destPath }) => {
      if (!destPath) throw new Error("missing destPath");
      writeFileSync(
        destPath,
        buildTar([{ name: "data/x", content: "x" }])
      );
    };
    dockerStub.putContainerArchive = async () => {};
    const job = await createJob({
      name: "restore-repo-lock-job",
      stackId: stack.id,
      recipe: "container-files",
      config: { container: "lock-1", paths: ["/data"] },
    });
    const run = await runJob(job.id);
    const release = await acquireRepoLock(stack.repositoryId);
    let settled = false;
    const pending = api(
      `/api/backups/artifacts/${run.artifacts[0].id}/restore`,
      "POST"
    ).then((result) => {
      settled = true;
      return result;
    });
    try {
      await Bun.sleep(80);
      expect(settled).toBe(false);
    } finally {
      release();
    }
    const started = await pending;
    expect(started.status).toBe(201);
    const finished = await waitRestore(started.json.restore.id);
    expect(finished.status).toBe("success");
  });
});

describe("docker restore argv", () => {
  it("builds argv-only put and volume restore commands", () => {
    expect(
      buildDockerPutArchiveArgv({
        container: "c1",
        destinationPath: "/data",
      })
    ).toEqual(["cp", "-", "c1:/data"]);
    expect(
      buildVolumeRestoreArgv({ volume: "my_vol", helperImage: "alpine:3" })
    ).toEqual([
      "run",
      "--rm",
      "-i",
      "-v",
      "my_vol:/target",
      "alpine:3",
      "tar",
      "-C",
      "/target",
      "-xf",
      "-",
    ]);
  });
});
