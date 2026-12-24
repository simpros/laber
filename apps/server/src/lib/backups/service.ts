import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { basename, join, resolve } from "path";
import {
  db,
  backupJobs,
  backupDestinations,
  backupJobDestinations,
  backupRuns,
  backupArtifacts,
  backupRestores,
  stacks,
  type BackupRunTrigger,
} from "@laber/db";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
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
import { getStackAndRepo } from "../stack-context";
import { loadCompose } from "../compose-parse";
import {
  assertSafeRelativePath,
  extractBackupArchive,
  fingerprintBackupFile,
  sha256File,
  writeGzipArchiveToFile,
  type ArchiveEntryInput,
  type BackupFile,
} from "./archive";
import {
  captureVolumeArchive,
  execInContainer,
  putContainerArchive,
  restoreVolumeArchive,
  volumeExists,
} from "./docker-cli";
import { getRecipe, validateRecipeConfig } from "./recipes";
import { pruneRetainedArtifacts } from "./retention";
import {
  getBackupSchedulerNow,
  syncJobSchedule,
  validateCronSchedule,
} from "./scheduler";
import type {
  BackupJobRow,
  BackupManifest,
  BackupRestoreContext,
} from "./types";
import {
  artifactKeyForDestination,
  deleteFromDestination,
  downloadFromDestination,
  parseDestinationConfig,
  testDestination,
  uploadToDestination,
} from "./destinations";
import {
  toWireBackupDestination,
  toWireBackupJob,
  toWireBackupRestore,
  toWireBackupRun,
  type BackupDestinationWire,
  type BackupJobDestinationWire,
  type BackupJobWire,
  type BackupRestoreWire,
  type BackupRunWire,
} from "../wire";

const logger = getLogger("server", "backups");

type DestinationRow = typeof backupDestinations.$inferSelect;
type RunRow = typeof backupRuns.$inferSelect;
type ArtifactRow = typeof backupArtifacts.$inferSelect;

const activeRuns = new Map<string, Promise<void>>();
const activeRunStackIds = new Map<string, string | null>();
type ActiveRestore = {
  jobId: string | null;
  stackId: string | null;
  artifactId: string;
};
const activeRestores = new Map<string, ActiveRestore>();

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function isDockerNotModified(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    (error as { statusCode?: unknown }).statusCode === 304
  );
}

function isDockerNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    (error as { statusCode?: unknown }).statusCode === 404
  );
}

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

type DestinationKind = DestinationRow["kind"];

function assertDestinationKind(kind: string): DestinationKind {
  if (kind === "local" || kind === "s3") return kind;
  throw new ValidationError(
    `Unsupported backup destination kind: ${kind}`
  );
}

function validateDestinationConfig(
  kind: DestinationKind,
  input: unknown
): Record<string, unknown> {
  const config =
    input === undefined ? {} : asConfigObject(input, "Destination config");
  return parseDestinationConfig(kind, config);
}

export async function createBackupDestination(
  input: DestinationInput
): Promise<{ destination: BackupDestinationWire }> {
  const name = input.name.trim();
  if (name === "")
    throw new ValidationError("Destination name must not be empty");
  const kind = assertDestinationKind(input.kind ?? "local");
  const config = validateDestinationConfig(kind, input.config);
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
    .values({ kind, name, config: JSON.stringify(config) })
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
  const nextKind = assertDestinationKind(input.kind ?? existing.kind);
  if (existing.name === "local" && nextKind !== "local") {
    throw new ConflictError(
      "The built-in local destination kind cannot be changed"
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
  const existingConfig = asConfigObject(
    parseJson(existing.config),
    "Destination config"
  );
  let nextConfig: Record<string, unknown>;
  if (input.config !== undefined) {
    const incoming = asConfigObject(input.config, "Destination config");
    if (nextKind === "s3") {
      const merged: Record<string, unknown> = { ...incoming };
      if (existing.kind === "s3") {
        if (
          (merged.secretAccessKey === undefined ||
            merged.secretAccessKey === null ||
            merged.secretAccessKey === "") &&
          typeof existingConfig.secretAccessKey === "string"
        ) {
          merged.secretAccessKey = existingConfig.secretAccessKey;
        }
        if (
          (merged.sessionToken === undefined ||
            merged.sessionToken === null ||
            merged.sessionToken === "") &&
          typeof existingConfig.sessionToken === "string"
        ) {
          merged.sessionToken = existingConfig.sessionToken;
        }
      }
      nextConfig = validateDestinationConfig(nextKind, merged);
    } else {
      nextConfig = validateDestinationConfig(nextKind, input.config);
    }
  } else {
    if (nextKind === "s3" && existing.kind !== "s3") {
      throw new ValidationError(
        "S3 destination config is required when changing destination kind"
      );
    }
    nextConfig = validateDestinationConfig(nextKind, existingConfig);
  }
  const [updated] = await db
    .update(backupDestinations)
    .set({
      name: nextName,
      kind: nextKind,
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
  const [jobLink] = await db
    .select({ jobId: backupJobDestinations.jobId })
    .from(backupJobDestinations)
    .where(eq(backupJobDestinations.destinationId, id))
    .limit(1);
  if (jobLink) {
    throw new ConflictError("Destination is in use by a backup job");
  }
  try {
    await db
      .delete(backupDestinations)
      .where(eq(backupDestinations.id, id));
  } catch (error) {
    throw new ConflictError(
      `Cannot delete destination: ${errorMessage(error)}`
    );
  }
  return { deleted: true };
}

export async function testBackupDestination(id: string): Promise<{
  ok: boolean;
  message: string;
}> {
  const [destination] = await db
    .select()
    .from(backupDestinations)
    .where(eq(backupDestinations.id, id))
    .limit(1);
  if (!destination)
    throw new NotFoundError("Backup destination not found");
  return testDestination(destination);
}

export type BackupJobInput = {
  name?: string;
  stackId?: string | null;
  destinationIds?: string[];
  destinationId?: string | null;
  enabled?: boolean;
  schedule?: string | null;
  recipe?: string;
  config?: unknown;
  keepCount?: number | null;
  keepDays?: number | null;
  backupBeforeDeploy?: boolean;
  backupContinueOnFailure?: boolean;
};

async function assertStackBackupable(stackId: string | null | undefined) {
  if (!stackId) return;
  const [stack] = await db
    .select({ name: stacks.name, hostId: stacks.hostId })
    .from(stacks)
    .where(eq(stacks.id, stackId))
    .limit(1);
  if (!stack) throw new ValidationError("Stack not found");
  if (stack.hostId !== null) {
    throw new ValidationError(
      `Cannot back up stack ${stack.name}: it runs on an external host, and backups only support stacks on the local host`
    );
  }
}

function destinationIdsFromInput(
  input: BackupJobInput
): string[] | undefined {
  if (input.destinationIds !== undefined) {
    if (!Array.isArray(input.destinationIds)) {
      throw new ValidationError("destinationIds must be an array");
    }
    const ids: string[] = [];
    for (const raw of input.destinationIds) {
      if (typeof raw !== "string" || raw.trim() === "") {
        throw new ValidationError(
          "destinationIds must contain non-empty destination ids"
        );
      }
      const id = raw.trim();
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  }
  if (input.destinationId !== undefined) {
    if (input.destinationId === null || input.destinationId === "")
      return [];
    return [input.destinationId];
  }
  return undefined;
}

async function validateDestinationIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const found = await db
    .select({ id: backupDestinations.id })
    .from(backupDestinations)
    .where(inArray(backupDestinations.id, ids));
  const foundIds = new Set(found.map((row) => row.id));
  const missing = ids.filter((id) => !foundIds.has(id));
  if (missing.length > 0) {
    throw new ValidationError(
      `Backup destination not found: ${missing.join(", ")}`
    );
  }
  return ids;
}

function destinationWire(
  destination: DestinationRow
): BackupJobDestinationWire {
  return {
    id: destination.id,
    name: destination.name,
    kind: destination.kind,
  };
}

async function loadJobDestinations(
  jobIds?: string[]
): Promise<Map<string, DestinationRow[]>> {
  if (jobIds && jobIds.length === 0) return new Map();
  const rows = await db
    .select({
      jobId: backupJobDestinations.jobId,
      destination: backupDestinations,
    })
    .from(backupJobDestinations)
    .innerJoin(
      backupDestinations,
      eq(backupJobDestinations.destinationId, backupDestinations.id)
    )
    .where(
      jobIds ? inArray(backupJobDestinations.jobId, jobIds) : undefined
    )
    .orderBy(backupDestinations.createdAt, backupDestinations.name);
  const byJob = new Map<string, DestinationRow[]>();
  for (const row of rows) {
    const list = byJob.get(row.jobId) ?? [];
    list.push(row.destination);
    byJob.set(row.jobId, list);
  }
  return byJob;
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
  const destinationsByJob = await loadJobDestinations(
    rows.map((row) => row.job.id)
  );
  return {
    jobs: rows.map(({ job, stackName }) =>
      toWireBackupJob(job, {
        stackName: stackName ?? null,
        lastRun: lastRunByJob.get(job.id) ?? null,
        destinations: (destinationsByJob.get(job.id) ?? []).map(
          destinationWire
        ),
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
  const destinationsByJob = await loadJobDestinations([id]);
  return toWireBackupJob(row.job, {
    stackName: row.stackName ?? null,
    lastRun: lastRun ?? null,
    destinations: (destinationsByJob.get(id) ?? []).map(destinationWire),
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
  const schedule =
    input.schedule === undefined || input.schedule === null
      ? null
      : validateCronSchedule(input.schedule);
  await assertStackBackupable(input.stackId);
  const destinationIds = await validateDestinationIds(
    destinationIdsFromInput(input) ?? []
  );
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
      enabled: input.enabled ?? true,
      schedule,
      recipe,
      config: JSON.stringify(config),
      keepCount: input.keepCount ?? null,
      keepDays: input.keepDays ?? null,
      backupBeforeDeploy: input.backupBeforeDeploy ?? false,
      backupContinueOnFailure: input.backupContinueOnFailure ?? false,
    })
    .returning();
  if (destinationIds.length > 0) {
    await db.insert(backupJobDestinations).values(
      destinationIds.map((destinationId) => ({
        jobId: created.id,
        destinationId,
      }))
    );
  }
  await syncJobSchedule(created.id);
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
  const nextSchedule =
    input.schedule === undefined
      ? existing.schedule
      : input.schedule === null
        ? null
        : validateCronSchedule(input.schedule);
  await assertStackBackupable(
    input.stackId !== undefined ? input.stackId : existing.stackId
  );
  const nextDestinationIdsRaw = destinationIdsFromInput(input);
  const nextDestinationIds =
    nextDestinationIdsRaw !== undefined
      ? await validateDestinationIds(nextDestinationIdsRaw)
      : undefined;
  const [updated] = await db
    .update(backupJobs)
    .set({
      name: nextName,
      stackId:
        input.stackId !== undefined ? input.stackId : existing.stackId,
      enabled:
        input.enabled !== undefined ? input.enabled : existing.enabled,
      schedule: nextSchedule,
      recipe: nextRecipe,
      config: JSON.stringify(nextConfig),
      keepCount:
        input.keepCount !== undefined
          ? input.keepCount
          : existing.keepCount,
      keepDays:
        input.keepDays !== undefined ? input.keepDays : existing.keepDays,
      backupBeforeDeploy:
        input.backupBeforeDeploy !== undefined
          ? input.backupBeforeDeploy
          : existing.backupBeforeDeploy,
      backupContinueOnFailure:
        input.backupContinueOnFailure !== undefined
          ? input.backupContinueOnFailure
          : existing.backupContinueOnFailure,
      updatedAt: new Date(),
    })
    .where(eq(backupJobs.id, id))
    .returning();
  void updated;
  if (nextDestinationIds !== undefined) {
    db.transaction((tx) => {
      tx.delete(backupJobDestinations)
        .where(eq(backupJobDestinations.jobId, id))
        .run();
      if (nextDestinationIds.length > 0) {
        tx.insert(backupJobDestinations)
          .values(
            nextDestinationIds.map((destinationId) => ({
              jobId: id,
              destinationId,
            }))
          )
          .run();
      }
    });
  }
  await syncJobSchedule(id);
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
  await syncJobSchedule(id);
  return { deleted: true };
}

async function loadDestinationMap(): Promise<
  Map<string, Pick<DestinationRow, "name" | "kind">>
> {
  const rows = await db.select().from(backupDestinations);
  return new Map(
    rows.map((row) => [row.id, { name: row.name, kind: row.kind }])
  );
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
  const destinations = await loadDestinationMap();
  return {
    runs: runs.map((run) =>
      toWireBackupRun(run, byRun.get(run.id) ?? [], destinations)
    ),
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
  const destinations = await loadDestinationMap();
  return toWireBackupRun(run, artifacts, destinations);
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
    if (file.bytes === undefined && file.path === undefined) {
      throw new ValidationError(`Recipe produced no content for ${safe}`);
    }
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
): Promise<{ status: "success" | "error"; error: string | null }> {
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
  const linkedDestinations = await db
    .select({ destination: backupDestinations })
    .from(backupJobDestinations)
    .innerJoin(
      backupDestinations,
      eq(backupJobDestinations.destinationId, backupDestinations.id)
    )
    .where(eq(backupJobDestinations.jobId, job.id))
    .orderBy(backupDestinations.createdAt, backupDestinations.name);
  const destinations: DestinationRow[] =
    linkedDestinations.length > 0
      ? linkedDestinations.map((row) => row.destination)
      : [await ensureLocalDestination()];

  const tmpRoot = getBackupsTmpRoot();
  ensurePrivateDir(tmpRoot);
  const workDir = join(tmpRoot, `backup-run-${run.id}`);
  ensurePrivateDir(workDir);
  const stoppedStatePath = join(workDir, "stopped-containers.json");
  let stoppedContainers: string[] = [];
  const persistStopped = () => {
    if (stoppedContainers.length === 0) {
      rmSync(stoppedStatePath, { force: true });
      return;
    }
    writeFileSync(stoppedStatePath, JSON.stringify(stoppedContainers));
  };
  const removeStopped = (container: string) => {
    stoppedContainers = stoppedContainers.filter(
      (candidate) => candidate !== container
    );
    persistStopped();
  };
  const abort = new AbortController();
  const uploaded: Array<{
    destination: DestinationRow;
    key: string;
  }> = [];
  let committed = false;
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
        getArchive: (container, containerPath, destPath) =>
          getContainerArchive({
            container,
            path: containerPath,
            destPath,
          }),
        exec: (container, argv, user) =>
          execInContainer({ container, argv, user }, abort.signal),
        volumeExists: (volume) => volumeExists(volume, abort.signal),
        captureVolume: (volume, helperImage, destPath) =>
          captureVolumeArchive(
            { volume, helperImage, destPath },
            abort.signal
          ),
        putArchive: (container, containerPath, tarPath) =>
          putContainerArchive(
            { container, containerPath, tarPath },
            abort.signal
          ),
        restoreVolume: (volume, helperImage, tarPath) =>
          restoreVolumeArchive(
            { volume, helperImage, tarPath },
            abort.signal
          ),
        stop: async (container) => {
          if (!stoppedContainers.includes(container)) {
            // Persist the intent before stopping so a crash during the stop
            // grace period still leaves a record to restart this container.
            stoppedContainers.push(container);
            persistStopped();
          }
          let stopped: boolean;
          try {
            stopped = (await stopContainer(container)) !== false;
          } catch (error) {
            if (!isDockerNotModified(error)) {
              if (isDockerNotFound(error)) removeStopped(container);
              throw error;
            }
            stopped = false;
          }
          if (!stopped) {
            removeStopped(container);
            return false;
          }
          return true;
        },
        start: async (container) => {
          if (!stoppedContainers.includes(container)) return;
          try {
            await startContainer(container);
          } catch (error) {
            if (!isDockerNotModified(error)) {
              if (isDockerNotFound(error)) removeStopped(container);
              throw error;
            }
          }
          removeStopped(container);
        },
      },
    });

    const files = validateRecipeFiles([...output.files]);
    const fileList = [];
    for (const file of files) {
      const fingerprint = await fingerprintBackupFile(file);
      fileList.push({
        path: file.name,
        bytes: fingerprint.bytes,
        sha256: fingerprint.sha256,
      });
    }
    const manifestConfig = recipe.redactConfig
      ? recipe.redactConfig(config)
      : config;
    let composeContent: string | null = null;
    let composeFile: string | null = null;
    if (stack) {
      try {
        const resolved = await getStackAndRepo(stack.name);
        const loaded = loadCompose(resolved.composePath, {
          missing: "empty",
          rootDir: resolved.repoDir,
        });
        if (loaded.doc !== null) {
          composeContent = loaded.raw;
          composeFile = resolved.stack.composeFile;
        }
      } catch (error) {
        append(
          `Warning: could not capture compose content for stack ${stack.name}: ${errorMessage(error)}\n`
        );
      }
    }
    const manifest = {
      schemaVersion: 1,
      job: { id: job.id, name: job.name },
      stack: stack
        ? {
            id: stack.id,
            name: stack.name,
            relativePath: stack.relativePath,
            composeFile,
          }
        : null,
      recipe: recipe.kind,
      config: manifestConfig,
      createdAt: run.startedAt.toISOString(),
      imageRefs: Array.from(
        new Set([
          ...(output.imageRefs ?? []),
          ...containers.map((c) => c.image),
        ])
      ),
      compose: composeContent,
      files: fileList,
      laberVersion: getLaberVersion(),
      ...(output.manifest ? { details: output.manifest } : {}),
    };

    append(`Packaging ${files.length + 1} file(s) into tar.gz...\n`);
    const entries: ArchiveEntryInput[] = [
      {
        name: "manifest.json",
        bytes: new TextEncoder().encode(
          `${JSON.stringify(manifest, null, 2)}\n`
        ),
      },
      ...files.map((file) =>
        file.bytes !== undefined
          ? { name: file.name, bytes: file.bytes }
          : { name: file.name, path: file.path }
      ),
    ];

    const stagingPath = join(workDir, "archive-staging.tar.gz");
    const archive = await writeGzipArchiveToFile({
      entries,
      targetPath: stagingPath,
      signal: abort.signal,
    });
    const timestamp = formatTimestamp(run.startedAt);
    const relativeKey = `${job.name}/${timestamp}-${run.id}/${job.name}-${timestamp}.tar.gz`;
    const failures: Array<{
      destination: DestinationRow;
      message: string;
    }> = [];
    for (const destination of destinations) {
      let key: string;
      try {
        key = artifactKeyForDestination(destination, relativeKey);
      } catch (error) {
        const message = errorMessage(error);
        failures.push({ destination, message });
        append(
          `Destination ${destination.name} (${destination.kind}) failed: ${message}\n`
        );
        continue;
      }
      try {
        await uploadToDestination(destination, {
          sourcePath: stagingPath,
          key,
          bytes: archive.bytes,
          sha256: archive.sha256,
        });
        uploaded.push({ destination, key });
        append(
          `Stored ${key} (${archive.bytes} bytes, sha256 ${archive.sha256}) in destination ${destination.name}\n`
        );
      } catch (error) {
        const message = errorMessage(error);
        failures.push({ destination, message });
        append(
          `Destination ${destination.name} (${destination.kind}) failed: ${message}\n`
        );
      }
    }

    const errorSummary =
      failures.length > 0
        ? `Backup failed for destination(s): ${failures
            .map((item) => `${item.destination.name}: ${item.message}`)
            .join("; ")}`
        : null;
    const status: "success" | "error" =
      failures.length > 0 ? "error" : "success";
    db.transaction((tx) => {
      for (const item of uploaded) {
        tx.insert(backupArtifacts)
          .values({
            runId: run.id,
            destinationId: item.destination.id,
            key: item.key,
            bytes: archive.bytes,
            sha256: archive.sha256,
            manifest: JSON.stringify(manifest),
            createdAt: new Date(),
          })
          .run();
      }
      tx.update(backupRuns)
        .set({
          status,
          error: errorSummary,
          log: getLog(),
          finishedAt: new Date(),
        })
        .where(eq(backupRuns.id, run.id))
        .run();
    });
    committed = true;
    if (
      (job.keepCount !== null || job.keepDays !== null) &&
      uploaded.length > 0
    ) {
      try {
        const { pruned } = await pruneRetainedArtifacts({
          job,
          activeRunId: run.id,
          destinationIds: uploaded.map((item) => item.destination.id),
          now: getBackupSchedulerNow(),
        });
        append(
          pruned.length > 0
            ? `Retention: pruned ${pruned.length} archive(s): ${pruned.map((item) => item.key).join(", ")}\n`
            : "Retention: pruned 0 archive(s)\n"
        );
      } catch (error) {
        append(`Retention pruning failed: ${errorMessage(error)}\n`);
      }
    }
    append(
      status === "success"
        ? "Backup completed successfully.\n"
        : `Backup finished with ${failures.length} failed destination(s).\n`
    );
    try {
      db.update(backupRuns)
        .set({ log: getLog() })
        .where(eq(backupRuns.id, run.id))
        .run();
    } catch (error) {
      logger.error(
        "Failed to persist final backup run log for run {runId}: {error}",
        { runId: run.id, error: errorMessage(error) }
      );
    }
    return { status, error: errorSummary };
  } catch (error) {
    if (!committed && uploaded.length > 0) {
      for (const item of uploaded) {
        try {
          await deleteFromDestination(item.destination, item.key);
        } catch (cleanupError) {
          logger.warn(
            "Failed to clean up uploaded backup artifact after error: {error}",
            { error: errorMessage(cleanupError) }
          );
        }
      }
    }
    throw error;
  } finally {
    cleanupWorkDir(workDir, stoppedContainers.length > 0);
  }
}

function cleanupWorkDir(workDir: string, keepStoppedState: boolean): void {
  if (!keepStoppedState) {
    rmSync(workDir, { recursive: true, force: true });
    return;
  }
  if (!existsSync(workDir)) return;
  for (const entry of readdirSync(workDir)) {
    if (entry === "stopped-containers.json") continue;
    rmSync(join(workDir, entry), { recursive: true, force: true });
  }
}

async function beginBackupRun(
  jobId: string,
  trigger: BackupRunTrigger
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
    if (isRestoreActiveForJob(job.id, job.stackId)) {
      throw new ConflictError(
        "A restore is in progress for this backup job or stack"
      );
    }
    activeRunStackIds.set(jobId, job.stackId);
    // Validate before inserting a run so an invalid recipe/config fails fast.
    const recipe = getRecipe(job.recipe);
    recipe.parseConfig(parseJson(job.config));

    const [run] = await db
      .insert(backupRuns)
      .values({
        jobId: job.id,
        trigger,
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
        const result = await executeBackupRun(job, run, append, getLog);
        status = result.status;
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
        activeRunStackIds.delete(jobId);
        resolveDone();
      });
    return { run: toWireBackupRun(run, []) };
  } catch (error) {
    activeRuns.delete(jobId);
    activeRunStackIds.delete(jobId);
    resolveDone();
    throw error;
  }
}

export function startBackupRun(
  jobId: string
): Promise<{ run: BackupRunWire }> {
  return beginBackupRun(jobId, "manual");
}

export async function startScheduledBackupRun(
  jobId: string
): Promise<{ run: BackupRunWire } | null> {
  if (activeRuns.has(jobId)) {
    logger.info(
      "Skipping scheduled backup job {jobId}: a run is already in progress",
      { jobId }
    );
    return null;
  }
  return beginBackupRun(jobId, "schedule");
}

export async function runBackupJobToCompletion(
  jobId: string,
  trigger: BackupRunTrigger = "manual"
): Promise<BackupRunWire> {
  let started: { run: BackupRunWire };
  for (;;) {
    if (activeRuns.has(jobId)) {
      await waitForActiveBackupRun(jobId);
      continue;
    }
    try {
      started = await beginBackupRun(jobId, trigger);
      break;
    } catch (error) {
      if (error instanceof ConflictError && activeRuns.has(jobId)) {
        await waitForActiveBackupRun(jobId);
        continue;
      }
      throw error;
    }
  }
  await waitForActiveBackupRun(jobId);
  return getBackupRun(started.run.id);
}

function isRestoreActiveForJob(
  jobId: string | null,
  stackId: string | null
): boolean {
  for (const restore of activeRestores.values()) {
    if (jobId && restore.jobId === jobId) return true;
    if (stackId && restore.stackId === stackId) return true;
  }
  return false;
}

function isRestoreActiveFor(
  jobId: string | null,
  stackId: string | null,
  artifactId: string
): boolean {
  for (const restore of activeRestores.values()) {
    if (restore.artifactId === artifactId) return true;
    if (jobId && restore.jobId === jobId) return true;
    if (stackId && restore.stackId === stackId) return true;
  }
  return false;
}

function isBackupActiveFor(
  jobId: string,
  stackId: string | null
): boolean {
  if (activeRuns.has(jobId)) return true;
  if (!stackId) return false;
  for (const [activeJobId, activeStackId] of activeRunStackIds) {
    if (activeRuns.has(activeJobId) && activeStackId === stackId) {
      return true;
    }
  }
  return false;
}

function parseRestoreManifest(input: unknown): BackupManifest {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    throw new ValidationError("Backup archive manifest.json is invalid");
  }
  const record = input as Record<string, unknown>;
  const job = record.job;
  if (
    typeof job !== "object" ||
    job === null ||
    typeof (job as Record<string, unknown>).id !== "string" ||
    typeof (job as Record<string, unknown>).name !== "string"
  ) {
    throw new ValidationError(
      "Backup archive manifest.json is missing job metadata"
    );
  }
  if (typeof record.recipe !== "string") {
    throw new ValidationError(
      "Backup archive manifest.json is missing recipe metadata"
    );
  }
  const stack = record.stack;
  if (stack !== null && stack !== undefined) {
    if (
      typeof stack !== "object" ||
      typeof (stack as Record<string, unknown>).name !== "string"
    ) {
      throw new ValidationError(
        "Backup archive manifest.json has invalid stack metadata"
      );
    }
  }
  const files = record.files;
  if (
    !Array.isArray(files) ||
    files.some(
      (file) =>
        typeof file !== "object" ||
        file === null ||
        typeof (file as Record<string, unknown>).path !== "string"
    )
  ) {
    throw new ValidationError(
      "Backup archive manifest.json has invalid file metadata"
    );
  }
  for (const file of files) {
    assertSafeRelativePath(
      (file as { path: string }).path,
      "Manifest file path"
    );
  }
  return {
    ...(record as unknown as BackupManifest),
    stack:
      stack === null || stack === undefined
        ? null
        : {
            ...(stack as BackupManifest["stack"] & object),
            id:
              typeof (stack as Record<string, unknown>).id === "string"
                ? ((stack as Record<string, unknown>).id as string)
                : "",
            relativePath:
              typeof (stack as Record<string, unknown>).relativePath ===
              "string"
                ? ((stack as Record<string, unknown>)
                    .relativePath as string)
                : "",
          },
  };
}

function recipeTargetContainer(
  kind: string,
  config: unknown
): string | null {
  if (kind !== "container-files" && kind !== "exec-export") return null;
  if (
    typeof config === "object" &&
    config !== null &&
    typeof (config as Record<string, unknown>).container === "string"
  ) {
    return (config as Record<string, unknown>).container as string;
  }
  return null;
}

export async function startBackupRestore(
  artifactId: string,
  options: { force?: boolean } = {}
): Promise<{ restore: BackupRestoreWire }> {
  const [artifact] = await db
    .select()
    .from(backupArtifacts)
    .where(eq(backupArtifacts.id, artifactId))
    .limit(1);
  if (!artifact) throw new NotFoundError("Backup artifact not found");
  const [run] = await db
    .select()
    .from(backupRuns)
    .where(eq(backupRuns.id, artifact.runId))
    .limit(1);
  if (!run) throw new NotFoundError("Backup run not found");
  const [job] = await db
    .select()
    .from(backupJobs)
    .where(eq(backupJobs.id, run.jobId))
    .limit(1);
  if (!job) throw new NotFoundError("Backup job not found");
  const [destination] = await db
    .select()
    .from(backupDestinations)
    .where(eq(backupDestinations.id, artifact.destinationId))
    .limit(1);
  if (!destination)
    throw new NotFoundError("Backup destination not found");

  if (isRestoreActiveFor(job.id, job.stackId, artifact.id)) {
    throw new ConflictError(
      "A restore is already in progress for this backup or stack"
    );
  }
  if (isBackupActiveFor(job.id, job.stackId)) {
    throw new ConflictError(
      "A backup run is in progress for this job or stack"
    );
  }

  const recipe = getRecipe(job.recipe);
  const config = recipe.parseConfig(parseJson(job.config));
  if (!recipe.restore) {
    throw new ValidationError(
      `Recipe "${recipe.kind}" does not support restore`
    );
  }
  recipe.validateRestore?.(config);

  const lockKey = crypto.randomUUID();
  activeRestores.set(lockKey, {
    jobId: job.id,
    stackId: job.stackId,
    artifactId: artifact.id,
  });
  const tmpRoot = getBackupsTmpRoot();
  ensurePrivateDir(tmpRoot);
  let workRoot = join(tmpRoot, `restore-${crypto.randomUUID()}`);
  ensurePrivateDir(workRoot);
  const archivePath = join(workRoot, "archive.tar.gz");
  let contentsDir = join(workRoot, "contents");
  let workRootCreated = true;
  try {
    try {
      await downloadFromDestination(
        destination,
        artifact.key,
        archivePath
      );
    } catch (error) {
      if (destination.kind === "local") {
        throw new NotFoundError(
          `Backup artifact file not found: ${artifact.key}`
        );
      }
      throw error;
    }
    const fingerprint = await sha256File(archivePath);
    if (
      fingerprint.sha256 !== artifact.sha256 ||
      fingerprint.bytes !== artifact.bytes
    ) {
      throw new ValidationError(
        `Backup artifact checksum mismatch for ${artifact.key}: expected sha256 ${artifact.sha256} (${artifact.bytes} bytes), got ${fingerprint.sha256} (${fingerprint.bytes} bytes)`
      );
    }
    try {
      await extractBackupArchive(archivePath, contentsDir);
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw new ValidationError(
        `Could not extract backup archive: ${errorMessage(error)}`
      );
    }
    const manifestPath = join(contentsDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new ValidationError("Backup archive is missing manifest.json");
    }
    let manifest: BackupManifest;
    try {
      manifest = parseRestoreManifest(
        JSON.parse(readFileSync(manifestPath, "utf-8"))
      );
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw new ValidationError(
        "Backup archive manifest.json is not valid JSON"
      );
    }

    let currentStack: {
      id: string;
      name: string;
      relativePath: string;
    } | null = null;
    if (job.stackId) {
      const [stackRow] = await db
        .select({
          id: stacks.id,
          name: stacks.name,
          relativePath: stacks.relativePath,
        })
        .from(stacks)
        .where(eq(stacks.id, job.stackId))
        .limit(1);
      if (!stackRow) {
        throw new ValidationError("Backup job stack no longer exists");
      }
      currentStack = stackRow;
    }
    const mismatches: string[] = [];
    if (manifest.job.id !== job.id) {
      mismatches.push(
        `job id ${manifest.job.id} does not match current job ${job.id}`
      );
    }
    if (manifest.job.name !== job.name) {
      mismatches.push(
        `job name "${manifest.job.name}" does not match current job "${job.name}"`
      );
    }
    if (manifest.recipe !== job.recipe) {
      mismatches.push(
        `recipe "${manifest.recipe}" does not match current recipe "${job.recipe}"`
      );
    }
    if (manifest.stack === null) {
      if (currentStack) {
        mismatches.push(
          `artifact was created without a stack but the job now targets "${currentStack.name}"`
        );
      }
    } else if (!currentStack) {
      mismatches.push(
        `artifact was created for stack "${manifest.stack.name}" but the job is no longer linked to a stack`
      );
    } else if (manifest.stack.name !== currentStack.name) {
      mismatches.push(
        `stack "${manifest.stack.name}" does not match current stack "${currentStack.name}"`
      );
    }
    if (mismatches.length > 0 && !options.force) {
      throw new ValidationError(
        `Backup artifact does not match the current job: ${mismatches.join("; ")}`
      );
    }

    let liveContainers: Awaited<ReturnType<typeof listContainersSoft>> =
      [];
    if (currentStack) {
      liveContainers = await listContainersSoft(currentStack.name);
      if (liveContainers.length === 0) {
        throw new ValidationError(
          `Target stack "${currentStack.name}" has no containers; refusing to restore`
        );
      }
      const targetContainer = recipeTargetContainer(job.recipe, config);
      if (
        targetContainer &&
        !liveContainers.some(
          (container) => container.name === targetContainer
        )
      ) {
        throw new ValidationError(
          `Target container "${targetContainer}" for stack "${currentStack.name}" is missing; refusing to restore`
        );
      }
    }

    const [restore] = await db
      .insert(backupRestores)
      .values({
        artifactId: artifact.id,
        jobId: job.id,
        status: "running",
        log: "",
        startedAt: new Date(),
      })
      .returning();
    const restoreWorkRoot = join(tmpRoot, `restore-${restore.id}`);
    if (restoreWorkRoot !== workRoot) {
      renameSync(workRoot, restoreWorkRoot);
      workRoot = restoreWorkRoot;
      contentsDir = join(workRoot, "contents");
    }
    const stoppedStatePath = join(workRoot, "stopped-containers.json");
    let stoppedContainers: string[] = [];
    const persistStopped = () => {
      if (stoppedContainers.length === 0) {
        rmSync(stoppedStatePath, { force: true });
        return;
      }
      writeFileSync(stoppedStatePath, JSON.stringify(stoppedContainers));
    };
    const removeStopped = (container: string) => {
      stoppedContainers = stoppedContainers.filter(
        (candidate) => candidate !== container
      );
      persistStopped();
    };
    const activity = createActivity(`Restore ${job.name}`);
    const state = { chunks: [] as string[] };
    const append = (chunk: string) => {
      state.chunks.push(chunk);
      appendOutput(activity.id, chunk);
    };
    const getLog = () => state.chunks.join("");
    append(
      `Starting restore of ${artifact.key} for job ${job.name} (${recipe.kind})\n`
    );
    if (mismatches.length > 0) {
      append(
        `Force restore requested despite drift: ${mismatches.join("; ")}\n`
      );
    }
    const abort = new AbortController();
    const execution = (async () => {
      let status: "success" | "error" = "error";
      try {
        const restoreArtifact = {
          id: artifact.id,
          runId: artifact.runId,
          destinationId: artifact.destinationId,
          key: artifact.key,
          bytes: artifact.bytes,
          sha256: artifact.sha256,
          manifest,
        };
        const ctx: BackupRestoreContext = {
          job,
          stack: currentStack,
          containers: liveContainers,
          config,
          log: append,
          signal: abort.signal,
          workDir: contentsDir,
          manifest,
          artifact: restoreArtifact,
          archiveDir: contentsDir,
          restore: { id: restore.id, force: options.force ?? false },
          docker: {
            getArchive: (container, containerPath, destPath) =>
              getContainerArchive({
                container,
                path: containerPath,
                destPath,
              }),
            exec: (container, argv, user) =>
              execInContainer({ container, argv, user }, abort.signal),
            volumeExists: (volume) => volumeExists(volume, abort.signal),
            captureVolume: (volume, helperImage, destPath) =>
              captureVolumeArchive(
                { volume, helperImage, destPath },
                abort.signal
              ),
            putArchive: (container, containerPath, tarPath) =>
              putContainerArchive(
                { container, containerPath, tarPath },
                abort.signal
              ),
            restoreVolume: (volume, helperImage, tarPath) =>
              restoreVolumeArchive(
                { volume, helperImage, tarPath },
                abort.signal
              ),
            stop: async (container) => {
              if (!stoppedContainers.includes(container)) {
                // Persist the intent before stopping so a crash during the
                // stop grace period still leaves a record to restart this
                // container.
                stoppedContainers.push(container);
                persistStopped();
              }
              let stopped: boolean;
              try {
                stopped = (await stopContainer(container)) !== false;
              } catch (error) {
                if (!isDockerNotModified(error)) {
                  if (isDockerNotFound(error)) removeStopped(container);
                  throw error;
                }
                stopped = false;
              }
              if (!stopped) {
                removeStopped(container);
                return false;
              }
              return true;
            },
            start: async (container) => {
              if (!stoppedContainers.includes(container)) return;
              try {
                await startContainer(container);
              } catch (error) {
                if (!isDockerNotModified(error)) {
                  if (isDockerNotFound(error)) removeStopped(container);
                  throw error;
                }
              }
              removeStopped(container);
            },
          },
        };
        await recipe.restore!(ctx);
        append("Restore completed successfully.\n");
        status = "success";
        await db
          .update(backupRestores)
          .set({
            status: "success",
            error: null,
            log: getLog(),
            finishedAt: new Date(),
          })
          .where(eq(backupRestores.id, restore.id));
      } catch (error) {
        const message = errorMessage(error);
        append(`Restore failed: ${message}\n`);
        try {
          await db
            .update(backupRestores)
            .set({
              status: "error",
              error: message,
              log: state.chunks.join(""),
              finishedAt: new Date(),
            })
            .where(eq(backupRestores.id, restore.id));
        } catch (persistError) {
          logger.error(
            "Failed to persist backup restore failure: {error}",
            {
              error: errorMessage(persistError),
            }
          );
        }
      } finally {
        finishActivity(activity.id, status);
      }
    })();
    void execution
      .catch((error) => {
        logger.error("Backup restore crashed: {error}", {
          error: errorMessage(error),
        });
      })
      .finally(() => {
        activeRestores.delete(lockKey);
        cleanupWorkDir(workRoot, stoppedContainers.length > 0);
        workRootCreated = false;
      });
    return { restore: toWireBackupRestore(restore) };
  } catch (error) {
    if (workRootCreated) {
      rmSync(workRoot, { recursive: true, force: true });
    }
    activeRestores.delete(lockKey);
    throw error;
  }
}

export async function listBackupRestores(
  jobId?: string
): Promise<{ restores: BackupRestoreWire[] }> {
  if (jobId !== undefined) {
    const [job] = await db
      .select({ id: backupJobs.id })
      .from(backupJobs)
      .where(eq(backupJobs.id, jobId))
      .limit(1);
    if (!job) throw new NotFoundError("Backup job not found");
  }
  const rows = await db
    .select()
    .from(backupRestores)
    .where(jobId ? eq(backupRestores.jobId, jobId) : undefined)
    .orderBy(desc(backupRestores.startedAt));
  return { restores: rows.map(toWireBackupRestore) };
}

export async function getBackupRestore(
  id: string
): Promise<BackupRestoreWire> {
  const [row] = await db
    .select()
    .from(backupRestores)
    .where(eq(backupRestores.id, id))
    .limit(1);
  if (!row) throw new NotFoundError("Backup restore not found");
  return toWireBackupRestore(row);
}

export async function readBackupArtifact(id: string): Promise<{
  file: Blob;
  filename: string;
  size: number;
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
  if (destination.kind === "local") {
    const root = getBackupsRoot();
    const target = resolve(root, artifact.key);
    if (!isWithin(root, target)) {
      throw new ValidationError(
        "Artifact path escapes the destination root"
      );
    }
    let size: number;
    try {
      size = statSync(target).size;
    } catch {
      throw new NotFoundError("Backup artifact file not found");
    }
    return {
      file: Bun.file(target),
      filename: basename(artifact.key),
      size,
      row: artifact,
    };
  }
  const tmpRoot = getBackupsTmpRoot();
  ensurePrivateDir(tmpRoot);
  const tempPath = join(
    tmpRoot,
    `artifact-download-${artifact.id}-${crypto.randomUUID()}.tar.gz`
  );
  try {
    await downloadFromDestination(destination, artifact.key, tempPath);
    const bytes = await Bun.file(tempPath).arrayBuffer();
    return {
      file: new Blob([bytes], { type: "application/gzip" }),
      filename: basename(artifact.key),
      size: bytes.byteLength,
      row: artifact,
    };
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function readStoppedContainers(path: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is string => typeof value === "string"
    );
  } catch {
    return [];
  }
}

function removePartialArchives(directory: string): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      removePartialArchives(fullPath);
    } else if (entry.isFile() && entry.name.includes(".partial-")) {
      rmSync(fullPath, { force: true });
    }
  }
}

async function restartRecordedContainers(containers: string[]): Promise<{
  restarted: string[];
  failed: string[];
  remaining: string[];
}> {
  const restarted: string[] = [];
  const failed: string[] = [];
  const remaining: string[] = [];
  for (const container of containers) {
    try {
      await startContainer(container);
      restarted.push(container);
    } catch (error) {
      if (isDockerNotModified(error)) {
        restarted.push(container);
        continue;
      }
      if (isDockerNotFound(error)) {
        failed.push(`${container} (${errorMessage(error)})`);
        logger.warn(
          "Container {container} no longer exists; dropping restart state",
          { container }
        );
        continue;
      }
      failed.push(`${container} (${errorMessage(error)})`);
      remaining.push(container);
      logger.error(
        "Failed to restart container {container} after interrupted backup: {error}",
        { container, error: errorMessage(error) }
      );
    }
  }
  return { restarted, failed, remaining };
}

export async function recoverInterruptedBackupRuns(): Promise<void> {
  const tmpRoot = getBackupsTmpRoot();
  const workDirs = new Map<string, string>();
  const restoreWorkDirs = new Map<string, string>();
  if (existsSync(tmpRoot)) {
    for (const entry of readdirSync(tmpRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith("backup-run-")) {
        const runId = entry.name.slice("backup-run-".length);
        workDirs.set(runId, join(tmpRoot, entry.name));
      } else if (entry.name.startsWith("restore-")) {
        const restoreId = entry.name.slice("restore-".length);
        restoreWorkDirs.set(restoreId, join(tmpRoot, entry.name));
      }
    }
  }
  const stoppedByRun = new Map<string, string[]>();
  for (const [runId, workDir] of workDirs) {
    const stopped = readStoppedContainers(
      join(workDir, "stopped-containers.json")
    );
    if (stopped.length > 0) stoppedByRun.set(runId, stopped);
  }
  const stoppedByRestore = new Map<string, string[]>();
  for (const [restoreId, workDir] of restoreWorkDirs) {
    const stopped = readStoppedContainers(
      join(workDir, "stopped-containers.json")
    );
    if (stopped.length > 0) stoppedByRestore.set(restoreId, stopped);
  }

  const runningRuns = await db
    .select()
    .from(backupRuns)
    .where(eq(backupRuns.status, "running"));
  const runningIds = new Set(runningRuns.map((run) => run.id));
  const restartFailedByRun = new Map<string, string[]>();
  for (const run of runningRuns) {
    const stopped = stoppedByRun.get(run.id) ?? [];
    const { restarted, failed, remaining } =
      await restartRecordedContainers(stopped);
    if (remaining.length > 0) restartFailedByRun.set(run.id, remaining);
    const messageParts = ["Interrupted by restart"];
    if (restarted.length > 0) {
      messageParts.push(`restarted container(s): ${restarted.join(", ")}`);
    }
    if (failed.length > 0) {
      messageParts.push(
        `failed to restart container(s): ${failed.join(", ")}`
      );
    }
    const message = messageParts.join("; ");
    const note = `Backup interrupted by restart.\n${message}\n`;
    const log = `${run.log ?? ""}${run.log ? "\n" : ""}${note}`;
    await db
      .update(backupRuns)
      .set({
        status: "error",
        error: message,
        log,
        finishedAt: new Date(),
      })
      .where(eq(backupRuns.id, run.id));
  }

  for (const [runId, stopped] of stoppedByRun) {
    if (runningIds.has(runId)) continue;
    const { restarted, failed, remaining } =
      await restartRecordedContainers(stopped);
    if (remaining.length > 0) restartFailedByRun.set(runId, remaining);
    if (restarted.length > 0 || failed.length > 0) {
      logger.warn(
        "Recovered leftover backup temp state for run {runId}: restarted={restarted} failed={failed}",
        {
          runId,
          restarted: restarted.join(","),
          failed: failed.join(","),
        }
      );
    }
  }

  for (const [runId, workDir] of workDirs) {
    const remaining = restartFailedByRun.get(runId);
    if (remaining && remaining.length > 0) {
      writeFileSync(
        join(workDir, "stopped-containers.json"),
        JSON.stringify(remaining)
      );
      cleanupWorkDir(workDir, true);
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  const runningRestores = await db
    .select()
    .from(backupRestores)
    .where(eq(backupRestores.status, "running"));
  const runningRestoreIds = new Set(
    runningRestores.map((restore) => restore.id)
  );
  const restartFailedByRestore = new Map<string, string[]>();
  const assignedRestoreDirs = new Set<string>();
  for (const restore of runningRestores) {
    let stopped = stoppedByRestore.get(restore.id);
    if (!stopped && runningRestores.length === 1) {
      const candidate = [...stoppedByRestore.entries()].find(
        ([id]) =>
          !runningRestoreIds.has(id) && !assignedRestoreDirs.has(id)
      );
      if (candidate) {
        stopped = candidate[1];
        assignedRestoreDirs.add(candidate[0]);
      }
    }
    const { restarted, failed, remaining } =
      await restartRecordedContainers(stopped ?? []);
    if (remaining.length > 0) {
      restartFailedByRestore.set(restore.id, remaining);
      for (const directoryId of assignedRestoreDirs) {
        const dirStopped = stoppedByRestore.get(directoryId);
        if (dirStopped === stopped) {
          restartFailedByRestore.set(directoryId, remaining);
        }
      }
    }
    const messageParts = ["Interrupted by restart"];
    if (restarted.length > 0) {
      messageParts.push(`restarted container(s): ${restarted.join(", ")}`);
    }
    if (failed.length > 0) {
      messageParts.push(
        `failed to restart container(s): ${failed.join(", ")}`
      );
    }
    const message = messageParts.join("; ");
    const note = `Restore interrupted by restart.\n${message}\n`;
    const log = `${restore.log ?? ""}${restore.log ? "\n" : ""}${note}`;
    await db
      .update(backupRestores)
      .set({
        status: "error",
        error: message,
        log,
        finishedAt: new Date(),
      })
      .where(eq(backupRestores.id, restore.id));
  }

  for (const [restoreId, stopped] of stoppedByRestore) {
    if (runningRestoreIds.has(restoreId)) continue;
    if (assignedRestoreDirs.has(restoreId)) continue;
    const { restarted, failed, remaining } =
      await restartRecordedContainers(stopped);
    if (remaining.length > 0) {
      restartFailedByRestore.set(restoreId, remaining);
    }
    if (restarted.length > 0 || failed.length > 0) {
      logger.warn(
        "Recovered leftover restore temp state for restore {restoreId}: restarted={restarted} failed={failed}",
        {
          restoreId,
          restarted: restarted.join(","),
          failed: failed.join(","),
        }
      );
    }
  }

  for (const [restoreId, workDir] of restoreWorkDirs) {
    const remaining = restartFailedByRestore.get(restoreId);
    if (remaining && remaining.length > 0) {
      writeFileSync(
        join(workDir, "stopped-containers.json"),
        JSON.stringify(remaining)
      );
      cleanupWorkDir(workDir, true);
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  removePartialArchives(getBackupsRoot());
  removePartialArchives(tmpRoot);
}
