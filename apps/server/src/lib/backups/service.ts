import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { basename, dirname, join, resolve } from "path";
import {
  db,
  backupJobs,
  backupDestinations,
  backupRuns,
  backupArtifacts,
  stacks,
} from "@laber/db";
import { and, desc, eq, ne } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import { getBackupsRoot, getBackupsTmpRoot } from "../config";
import {
  getContainerArchive,
  listContainersSoft,
  startContainer,
  stopContainer,
} from "../docker-engine";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { isWithin } from "../path-confinement";
import { appendOutput, createActivity, finishActivity } from "../activity";
import {
  buildGzipArchive,
  assertSafeRelativePath,
  sha256Hex,
  type BackupFile,
} from "./archive";
import { captureVolumeArchive, execInContainer } from "./docker-cli";
import { getRecipe, validateRecipeConfig } from "./recipes";
import type { BackupJobRow } from "./types";
import {
  toWireBackupDestination,
  toWireBackupJob,
  toWireBackupRun,
  type BackupDestinationWire,
  type BackupJobWire,
  type BackupRunWire,
} from "../wire";

const logger = getLogger("server", "backups");

type DestinationRow = typeof backupDestinations.$inferSelect;
type RunRow = typeof backupRuns.$inferSelect;
type ArtifactRow = typeof backupArtifacts.$inferSelect;

const activeRuns = new Map<string, Promise<void>>();

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function asConfigObject(
  value: unknown,
  label: string
): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw new ValidationError(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

export function validateJobName(raw: string): string {
  const name = raw.trim();
  if (name === "")
    throw new ValidationError("Backup job name must not be empty");
  if (name.length > 80) {
    throw new ValidationError(
      "Backup job name must be at most 80 characters"
    );
  }
  if (
    name.startsWith(".") ||
    name.includes("/") ||
    name.includes("\\") ||
    Array.from(name).some((char) => char.charCodeAt(0) < 32)
  ) {
    throw new ValidationError(
      "Backup job name must be a single path segment (no slashes, control characters, or leading dot)"
    );
  }
  return name;
}

let cachedVersion: string | null = null;

export function getLaberVersion(): string {
  if (process.env.LABER_VERSION) return process.env.LABER_VERSION;
  if (cachedVersion) return cachedVersion;
  try {
    const raw = readFileSync(
      new URL("../../../package.json", import.meta.url),
      "utf-8"
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    cachedVersion =
      typeof parsed.version === "string" && parsed.version !== ""
        ? parsed.version
        : "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}

function formatTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/[-:]/g, "");
}

// Lazily seeded instead of in the migration so existing databases get the
// built-in destination without an id hardcoded in SQL.
async function ensureLocalDestination(): Promise<DestinationRow> {
  const [existing] = await db
    .select()
    .from(backupDestinations)
    .where(eq(backupDestinations.name, "local"))
    .limit(1);
  if (existing) return existing;
  try {
    const [created] = await db
      .insert(backupDestinations)
      .values({ kind: "local", name: "local", config: "{}" })
      .returning();
    return created;
  } catch {
    const [raced] = await db
      .select()
      .from(backupDestinations)
      .where(eq(backupDestinations.name, "local"))
      .limit(1);
    if (raced) return raced;
    throw new ConflictError(
      "Could not create the local backup destination"
    );
  }
}

export async function listBackupDestinations(): Promise<{
  destinations: BackupDestinationWire[];
}> {
  await ensureLocalDestination();
  const rows = await db
    .select()
    .from(backupDestinations)
    .orderBy(backupDestinations.createdAt);
  return { destinations: rows.map(toWireBackupDestination) };
}

export type DestinationInput = {
  kind?: string;
  name: string;
  config?: unknown;
};

function validateDestinationConfig(
  input: unknown
): Record<string, unknown> {
  const config =
    input === undefined ? {} : asConfigObject(input, "Destination config");
  return config;
}

export async function createBackupDestination(
  input: DestinationInput
): Promise<{ destination: BackupDestinationWire }> {
  const name = input.name.trim();
  if (name === "")
    throw new ValidationError("Destination name must not be empty");
  const kind = input.kind ?? "local";
  if (kind !== "local") {
    throw new ValidationError(
      `Unsupported backup destination kind: ${kind}`
    );
  }
  const config = validateDestinationConfig(input.config);
  const [existing] = await db
    .select()
    .from(backupDestinations)
    .where(eq(backupDestinations.name, name))
    .limit(1);
  if (existing) {
    throw new ConflictError(
      "A backup destination with that name already exists"
    );
  }
  const [created] = await db
    .insert(backupDestinations)
    .values({ kind: "local", name, config: JSON.stringify(config) })
    .returning();
  return { destination: toWireBackupDestination(created) };
}

export async function updateBackupDestination(
  id: string,
  input: Partial<DestinationInput>
): Promise<{ destination: BackupDestinationWire }> {
  const [existing] = await db
    .select()
    .from(backupDestinations)
    .where(eq(backupDestinations.id, id))
    .limit(1);
  if (!existing) throw new NotFoundError("Backup destination not found");
  const nextName =
    input.name !== undefined ? input.name.trim() : existing.name;
  if (nextName === "") {
    throw new ValidationError("Destination name must not be empty");
  }
  if (existing.name === "local" && nextName !== "local") {
    throw new ConflictError(
      "The built-in local destination cannot be renamed"
    );
  }
  const nextKind = input.kind ?? existing.kind;
  if (nextKind !== "local") {
    throw new ValidationError(
      `Unsupported backup destination kind: ${nextKind}`
    );
  }
  if (nextName !== existing.name) {
    const [duplicate] = await db
      .select()
      .from(backupDestinations)
      .where(
        and(
          eq(backupDestinations.name, nextName),
          ne(backupDestinations.id, id)
        )
      )
      .limit(1);
    if (duplicate) {
      throw new ConflictError(
        "A backup destination with that name already exists"
      );
    }
  }
  const nextConfig =
    input.config !== undefined
      ? validateDestinationConfig(input.config)
      : parseJson(existing.config);
  const [updated] = await db
    .update(backupDestinations)
    .set({
      name: nextName,
      kind: "local",
      config: JSON.stringify(nextConfig),
      updatedAt: new Date(),
    })
    .where(eq(backupDestinations.id, id))
    .returning();
  return { destination: toWireBackupDestination(updated) };
}

export async function deleteBackupDestination(
  id: string
): Promise<{ deleted: true }> {
  const [existing] = await db
    .select()
    .from(backupDestinations)
    .where(eq(backupDestinations.id, id))
    .limit(1);
  if (!existing) throw new NotFoundError("Backup destination not found");
  if (existing.name === "local") {
    throw new ConflictError(
      "The built-in local destination cannot be deleted"
    );
  }
  const [inUse] = await db
    .select({ id: backupArtifacts.id })
    .from(backupArtifacts)
    .where(eq(backupArtifacts.destinationId, id))
    .limit(1);
  if (inUse) {
    throw new ConflictError(
      "Destination is in use by stored backup artifacts"
    );
  }
  try {
    db.transaction((tx) => {
      tx.update(backupJobs)
        .set({ destinationId: null })
        .where(eq(backupJobs.destinationId, id))
        .run();
      tx.delete(backupDestinations)
        .where(eq(backupDestinations.id, id))
        .run();
    });
  } catch (error) {
    throw new ConflictError(
      `Cannot delete destination: ${errorMessage(error)}`
    );
  }
  return { deleted: true };
}

export type BackupJobInput = {
  name?: string;
  stackId?: string | null;
  destinationId?: string | null;
  enabled?: boolean;
  schedule?: string | null;
  recipe?: string;
  config?: unknown;
  keepCount?: number | null;
  keepDays?: number | null;
};

async function assertStackExists(stackId: string | null | undefined) {
  if (!stackId) return;
  const [stack] = await db
    .select({ id: stacks.id })
    .from(stacks)
    .where(eq(stacks.id, stackId))
    .limit(1);
  if (!stack) throw new ValidationError("Stack not found");
}

async function assertDestinationExists(
  destinationId: string | null | undefined
) {
  if (!destinationId) return;
  const [destination] = await db
    .select({ id: backupDestinations.id })
    .from(backupDestinations)
    .where(eq(backupDestinations.id, destinationId))
    .limit(1);
  if (!destination)
    throw new ValidationError("Backup destination not found");
}

export async function listBackupJobs(): Promise<{
  jobs: BackupJobWire[];
}> {
  await ensureLocalDestination();
  const rows = await db
    .select({
      job: backupJobs,
      stackName: stacks.name,
    })
    .from(backupJobs)
    .leftJoin(stacks, eq(backupJobs.stackId, stacks.id))
    .orderBy(backupJobs.createdAt);
  const runs = await db
    .select()
    .from(backupRuns)
    .orderBy(desc(backupRuns.startedAt));
  const lastRunByJob = new Map<string, RunRow>();
  for (const run of runs) {
    if (!lastRunByJob.has(run.jobId)) lastRunByJob.set(run.jobId, run);
  }
  return {
    jobs: rows.map(({ job, stackName }) =>
      toWireBackupJob(job, {
        stackName: stackName ?? null,
        lastRun: lastRunByJob.get(job.id) ?? null,
      })
    ),
  };
}

export async function getBackupJob(id: string): Promise<BackupJobWire> {
  const [row] = await db
    .select({ job: backupJobs, stackName: stacks.name })
    .from(backupJobs)
    .leftJoin(stacks, eq(backupJobs.stackId, stacks.id))
    .where(eq(backupJobs.id, id))
    .limit(1);
  if (!row) throw new NotFoundError("Backup job not found");
  const [lastRun] = await db
    .select()
    .from(backupRuns)
    .where(eq(backupRuns.jobId, id))
    .orderBy(desc(backupRuns.startedAt))
    .limit(1);
  return toWireBackupJob(row.job, {
    stackName: row.stackName ?? null,
    lastRun: lastRun ?? null,
  });
}

export async function createBackupJob(
  input: BackupJobInput
): Promise<{ job: BackupJobWire }> {
  if (input.name === undefined) {
    throw new ValidationError("Backup job name is required");
  }
  if (input.recipe === undefined || input.recipe === "") {
    throw new ValidationError("Backup recipe is required");
  }
  const name = validateJobName(input.name);
  const recipe = input.recipe;
  const config = validateRecipeConfig(recipe, input.config ?? {});
  await assertStackExists(input.stackId);
  await assertDestinationExists(input.destinationId);
  const [duplicate] = await db
    .select()
    .from(backupJobs)
    .where(eq(backupJobs.name, name))
    .limit(1);
  if (duplicate) {
    throw new ConflictError("A backup job with that name already exists");
  }
  const [created] = await db
    .insert(backupJobs)
    .values({
      name,
      stackId: input.stackId ?? null,
      destinationId: input.destinationId ?? null,
      enabled: input.enabled ?? true,
      schedule: input.schedule ?? null,
      recipe,
      config: JSON.stringify(config),
      keepCount: input.keepCount ?? null,
      keepDays: input.keepDays ?? null,
    })
    .returning();
  const job = await getBackupJob(created.id);
  return { job };
}

export async function updateBackupJob(
  id: string,
  input: BackupJobInput
): Promise<{ job: BackupJobWire }> {
  const [existing] = await db
    .select()
    .from(backupJobs)
    .where(eq(backupJobs.id, id))
    .limit(1);
  if (!existing) throw new NotFoundError("Backup job not found");

  const nextName =
    input.name !== undefined ? validateJobName(input.name) : existing.name;
  if (nextName !== existing.name) {
    const [duplicate] = await db
      .select()
      .from(backupJobs)
      .where(and(eq(backupJobs.name, nextName), ne(backupJobs.id, id)))
      .limit(1);
    if (duplicate) {
      throw new ConflictError(
        "A backup job with that name already exists"
      );
    }
  }
  const nextRecipe = input.recipe ?? existing.recipe;
  if (nextRecipe === "") {
    throw new ValidationError("Backup recipe is required");
  }
  const nextConfigInput =
    input.config !== undefined ? input.config : parseJson(existing.config);
  const nextConfig = validateRecipeConfig(nextRecipe, nextConfigInput);
  if (input.stackId !== undefined) await assertStackExists(input.stackId);
  if (input.destinationId !== undefined) {
    await assertDestinationExists(input.destinationId);
  }
  const [updated] = await db
    .update(backupJobs)
    .set({
      name: nextName,
      stackId:
        input.stackId !== undefined ? input.stackId : existing.stackId,
      destinationId:
        input.destinationId !== undefined
          ? input.destinationId
          : existing.destinationId,
      enabled:
        input.enabled !== undefined ? input.enabled : existing.enabled,
      schedule:
        input.schedule !== undefined ? input.schedule : existing.schedule,
      recipe: nextRecipe,
      config: JSON.stringify(nextConfig),
      keepCount:
        input.keepCount !== undefined
          ? input.keepCount
          : existing.keepCount,
      keepDays:
        input.keepDays !== undefined ? input.keepDays : existing.keepDays,
      updatedAt: new Date(),
    })
    .where(eq(backupJobs.id, id))
    .returning();
  void updated;
  const job = await getBackupJob(id);
  return { job };
}

export async function deleteBackupJob(
  id: string
): Promise<{ deleted: true }> {
  const [existing] = await db
    .select()
    .from(backupJobs)
    .where(eq(backupJobs.id, id))
    .limit(1);
  if (!existing) throw new NotFoundError("Backup job not found");
  if (activeRuns.has(id)) {
    throw new ConflictError(
      "Cannot delete a backup job while a run is in progress"
    );
  }
  await db.delete(backupJobs).where(eq(backupJobs.id, id));
  return { deleted: true };
}

export async function listBackupRuns(
  jobId?: string
): Promise<{ runs: BackupRunWire[] }> {
  if (jobId !== undefined) {
    const [job] = await db
      .select({ id: backupJobs.id })
      .from(backupJobs)
      .where(eq(backupJobs.id, jobId))
      .limit(1);
    if (!job) throw new NotFoundError("Backup job not found");
  }
  const runs = await db
    .select()
    .from(backupRuns)
    .where(jobId ? eq(backupRuns.jobId, jobId) : undefined)
    .orderBy(desc(backupRuns.startedAt));
  const artifacts = await db
    .select()
    .from(backupArtifacts)
    .orderBy(backupArtifacts.createdAt);
  const byRun = new Map<string, ArtifactRow[]>();
  for (const artifact of artifacts) {
    const list = byRun.get(artifact.runId) ?? [];
    list.push(artifact);
    byRun.set(artifact.runId, list);
  }
  return {
    runs: runs.map((run) => toWireBackupRun(run, byRun.get(run.id) ?? [])),
  };
}

export async function getBackupRun(id: string): Promise<BackupRunWire> {
  const [run] = await db
    .select()
    .from(backupRuns)
    .where(eq(backupRuns.id, id))
    .limit(1);
  if (!run) throw new NotFoundError("Backup run not found");
  const artifacts = await db
    .select()
    .from(backupArtifacts)
    .where(eq(backupArtifacts.runId, id));
  return toWireBackupRun(run, artifacts);
}

export async function waitForActiveBackupRun(
  jobId: string
): Promise<void> {
  await activeRuns.get(jobId);
}

function validateRecipeFiles(files: BackupFile[]): BackupFile[] {
  const seen = new Set<string>();
  for (const file of files) {
    const safe = assertSafeRelativePath(file.name, "Artifact file");
    file.name = safe;
    if (safe === "manifest.json") {
      throw new ValidationError("Recipe may not produce manifest.json");
    }
    if (seen.has(safe)) {
      throw new ValidationError(
        `Recipe produced duplicate file path: ${safe}`
      );
    }
    seen.add(safe);
  }
  return files;
}

async function executeBackupRun(
  job: BackupJobRow,
  run: RunRow,
  append: (chunk: string) => void,
  getLog: () => string
): Promise<void> {
  const recipe = getRecipe(job.recipe);
  const config = recipe.parseConfig(parseJson(job.config));
  append(`Recipe: ${recipe.kind}\n`);

  let stack: { id: string; name: string; relativePath: string } | null =
    null;
  if (job.stackId) {
    const [row] = await db
      .select({
        id: stacks.id,
        name: stacks.name,
        relativePath: stacks.relativePath,
      })
      .from(stacks)
      .where(eq(stacks.id, job.stackId))
      .limit(1);
    if (!row) throw new Error("Backup job stack no longer exists");
    stack = row;
  }

  const containers = stack ? await listContainersSoft(stack.name) : [];
  const destination = job.destinationId
    ? await (async () => {
        const [row] = await db
          .select()
          .from(backupDestinations)
          .where(eq(backupDestinations.id, job.destinationId!))
          .limit(1);
        if (!row) throw new Error("Backup destination no longer exists");
        return row;
      })()
    : await ensureLocalDestination();
  if (destination.kind !== "local") {
    throw new Error(`Unsupported destination kind: ${destination.kind}`);
  }

  const workDir = join(getBackupsTmpRoot(), `backup-run-${run.id}`);
  mkdirSync(workDir, { recursive: true });
  const abort = new AbortController();
  let scratchPath: string | null = null;
  let finalPath: string | null = null;
  try {
    const output = await recipe.backup({
      job,
      stack,
      containers,
      config,
      log: append,
      signal: abort.signal,
      workDir,
      docker: {
        getArchive: (container, containerPath) =>
          getContainerArchive({ container, path: containerPath }),
        exec: (container, argv, user) =>
          execInContainer({ container, argv, user }, abort.signal),
        captureVolume: (volume, helperImage) =>
          captureVolumeArchive({ volume, helperImage }, abort.signal),
        stop: (container) => stopContainer(container),
        start: (container) => startContainer(container),
      },
    });

    const files = validateRecipeFiles([...output.files]);
    const fileList = [];
    for (const file of files) {
      fileList.push({
        path: file.name,
        bytes: file.bytes.length,
        sha256: await sha256Hex(file.bytes),
      });
    }
    const manifest = {
      schemaVersion: 1,
      job: { id: job.id, name: job.name },
      stack: stack ? { id: stack.id, name: stack.name } : null,
      recipe: recipe.kind,
      config,
      createdAt: run.startedAt.toISOString(),
      imageRefs: Array.from(
        new Set([
          ...(output.imageRefs ?? []),
          ...containers.map((c) => c.image),
        ])
      ),
      files: fileList,
      laberVersion: getLaberVersion(),
      ...(output.manifest ? { details: output.manifest } : {}),
    };

    append(`Packaging ${files.length + 1} file(s) into tar.gz...\n`);
    const entries: Record<string, string | Uint8Array> = {
      "manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
    };
    for (const file of files) entries[file.name] = file.bytes;
    const archiveBytes = await buildGzipArchive(entries);
    const sha256 = await sha256Hex(archiveBytes);

    const timestamp = formatTimestamp(run.startedAt);
    const destinationRoot = getBackupsRoot();
    const key = `${job.name}/${timestamp}-${run.id}/${job.name}-${timestamp}.tar.gz`;
    const targetPath = resolve(destinationRoot, key);
    if (!isWithin(destinationRoot, targetPath)) {
      throw new Error("Archive path escapes the local backup destination");
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    scratchPath = `${targetPath}.partial-${run.id}`;
    writeFileSync(scratchPath, archiveBytes);
    renameSync(scratchPath, targetPath);
    scratchPath = null;
    finalPath = targetPath;

    append(
      `Stored ${key} (${archiveBytes.length} bytes, sha256 ${sha256})\n`
    );
    append("Backup completed successfully.\n");
    db.transaction((tx) => {
      tx.insert(backupArtifacts)
        .values({
          runId: run.id,
          destinationId: destination.id,
          key,
          bytes: archiveBytes.length,
          sha256,
          manifest: JSON.stringify(manifest),
          createdAt: new Date(),
        })
        .run();
      tx.update(backupRuns)
        .set({
          status: "success",
          error: null,
          log: getLog(),
          finishedAt: new Date(),
        })
        .where(eq(backupRuns.id, run.id))
        .run();
    });
  } catch (error) {
    if (scratchPath) rmSync(scratchPath, { force: true });
    if (finalPath) rmSync(finalPath, { force: true });
    throw error;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function startBackupRun(
  jobId: string
): Promise<{ run: BackupRunWire }> {
  if (activeRuns.has(jobId)) {
    throw new ConflictError(
      "A backup run is already in progress for this job"
    );
  }
  let resolveDone!: () => void;
  const done = new Promise<void>((resolveDoneFn) => {
    resolveDone = resolveDoneFn;
  });
  activeRuns.set(jobId, done);
  try {
    const [job] = await db
      .select()
      .from(backupJobs)
      .where(eq(backupJobs.id, jobId))
      .limit(1);
    if (!job) throw new NotFoundError("Backup job not found");
    if (!job.enabled) {
      throw new ConflictError("Backup job is disabled");
    }
    // Validate before inserting a run so an invalid recipe/config fails fast.
    const recipe = getRecipe(job.recipe);
    recipe.parseConfig(parseJson(job.config));

    const [run] = await db
      .insert(backupRuns)
      .values({
        jobId: job.id,
        trigger: "manual",
        status: "running",
        log: "",
        startedAt: new Date(),
      })
      .returning();

    const activity = createActivity(`Backup ${job.name}`);
    const state = { chunks: [] as string[] };
    const append = (chunk: string) => {
      state.chunks.push(chunk);
      appendOutput(activity.id, chunk);
    };
    const getLog = () => state.chunks.join("");
    append(`Starting backup job ${job.name} (${recipe.kind})\n`);

    const execution = (async () => {
      let status: "success" | "error" = "error";
      try {
        await executeBackupRun(job, run, append, getLog);
        status = "success";
      } catch (error) {
        const message = errorMessage(error);
        append(`Backup failed: ${message}\n`);
        try {
          await db
            .update(backupRuns)
            .set({
              status: "error",
              error: message,
              log: state.chunks.join(""),
              finishedAt: new Date(),
            })
            .where(eq(backupRuns.id, run.id));
        } catch (persistError) {
          logger.error("Failed to persist backup run failure: {error}", {
            error: errorMessage(persistError),
          });
        }
      } finally {
        finishActivity(activity.id, status);
      }
    })();
    void execution
      .catch((error) => {
        logger.error("Backup run crashed: {error}", {
          error: errorMessage(error),
        });
      })
      .finally(() => {
        activeRuns.delete(jobId);
        resolveDone();
      });
    return { run: toWireBackupRun(run, []) };
  } catch (error) {
    activeRuns.delete(jobId);
    resolveDone();
    throw error;
  }
}

export async function readBackupArtifact(id: string): Promise<{
  bytes: Uint8Array;
  filename: string;
  row: ArtifactRow;
}> {
  const [artifact] = await db
    .select()
    .from(backupArtifacts)
    .where(eq(backupArtifacts.id, id))
    .limit(1);
  if (!artifact) throw new NotFoundError("Backup artifact not found");
  const [destination] = await db
    .select()
    .from(backupDestinations)
    .where(eq(backupDestinations.id, artifact.destinationId))
    .limit(1);
  if (!destination)
    throw new NotFoundError("Backup destination not found");
  if (destination.kind !== "local") {
    throw new ValidationError("Unsupported backup destination kind");
  }
  const root = getBackupsRoot();
  const target = resolve(root, artifact.key);
  if (!isWithin(root, target)) {
    throw new ValidationError(
      "Artifact path escapes the destination root"
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(target));
  } catch {
    throw new NotFoundError("Backup artifact file not found");
  }
  return { bytes, filename: basename(artifact.key), row: artifact };
}
