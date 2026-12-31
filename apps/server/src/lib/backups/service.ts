import { existsSync, readdirSync, readFileSync, rmSync } from "fs";
import { basename, join } from "path";
import { nanoid } from "nanoid";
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
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import { getBackupsRoot, getBackupsTmpRoot } from "../config";
import {
  listContainers,
  listContainersSoft,
  startContainer,
} from "../docker-engine";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { isRecord } from "../is-record";
import { appendOutput, createActivity, finishActivity } from "../activity";
import { getStackAndRepo } from "../stack-context";
import { acquireRepoLock, withRepoLock } from "../repo-lock";
import { getLaberVersion } from "../version";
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
import { createDockerHelpers, isDockerNotFound } from "./docker-helpers";
import { ensurePrivateDir, writeFileAtomic } from "./fs";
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
  getDestinationDriver,
  mergeDestinationConfig,
  openFromDestination,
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

type DbWriter = Pick<typeof db, "update">;

function finishRun(
  executor: DbWriter,
  runId: string,
  fields: {
    status: "success" | "error";
    error: string | null;
    log: string;
  }
): void {
  executor
    .update(backupRuns)
    .set({ ...fields, finishedAt: new Date() })
    .where(eq(backupRuns.id, runId))
    .run();
}

function finishRestore(
  executor: DbWriter,
  restoreId: string,
  fields: {
    status: "success" | "error";
    error: string | null;
    log: string;
  }
): void {
  executor
    .update(backupRestores)
    .set({ ...fields, finishedAt: new Date() })
    .where(eq(backupRestores.id, restoreId))
    .run();
}

function asConfigObject(
  value: unknown,
  label: string
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ValidationError(`${label} must be a JSON object`);
  }
  return value;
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
  getDestinationDriver(kind);
  return kind as DestinationKind;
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
  const nextConfig = mergeDestinationConfig(
    nextKind,
    existing.kind,
    existingConfig,
    input.config
  );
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
  if (input.destinationIds === undefined) return undefined;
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

async function loadLastRuns(
  jobIds: string[]
): Promise<Map<string, RunRow>> {
  if (jobIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: backupRuns.id,
      jobId: backupRuns.jobId,
      trigger: backupRuns.trigger,
      status: backupRuns.status,
      error: backupRuns.error,
      startedAt: backupRuns.startedAt,
      finishedAt: backupRuns.finishedAt,
    })
    .from(backupRuns)
    .where(
      and(
        inArray(backupRuns.jobId, jobIds),
        sql`${backupRuns.id} = (
          SELECT latest_runs.id FROM backup_runs AS latest_runs
          WHERE latest_runs.job_id = ${backupRuns.jobId}
          ORDER BY latest_runs.started_at DESC
          LIMIT 1
        )`
      )
    );
  // The job list only renders run status and timestamps, never the log.
  return new Map(rows.map((run) => [run.jobId, { ...run, log: "" }]));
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
  const lastRunByJob = await loadLastRuns(rows.map((row) => row.job.id));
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
  const lastRun = (await loadLastRuns([id])).get(id) ?? null;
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
  await db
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
    .where(eq(backupJobs.id, id));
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
  const artifacts =
    runs.length > 0
      ? await db
          .select()
          .from(backupArtifacts)
          .where(
            inArray(
              backupArtifacts.runId,
              runs.map((run) => run.id)
            )
          )
          .orderBy(backupArtifacts.createdAt)
      : [];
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
  const destinationsByJob = await loadJobDestinations([job.id]);
  const linkedDestinations = destinationsByJob.get(job.id) ?? [];
  const destinations: DestinationRow[] =
    linkedDestinations.length > 0
      ? linkedDestinations
      : [await ensureLocalDestination()];

  const tmpRoot = getBackupsTmpRoot();
  ensurePrivateDir(tmpRoot);
  const workDir = join(tmpRoot, `backup-run-${run.id}`);
  ensurePrivateDir(workDir);
  const abort = new AbortController();
  const { docker, hasStoppedContainers } = createDockerHelpers({
    workDir,
    signal: abort.signal,
  });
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
      docker,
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
    const outcomes = await Promise.all(
      destinations.map(async (destination) => {
        let key: string;
        try {
          key = artifactKeyForDestination(destination, relativeKey);
        } catch (error) {
          return {
            destination,
            ok: false as const,
            message: errorMessage(error),
          };
        }
        try {
          await uploadToDestination(destination, {
            sourcePath: stagingPath,
            key,
            bytes: archive.bytes,
            sha256: archive.sha256,
          });
          return { destination, ok: true as const, key };
        } catch (error) {
          return {
            destination,
            ok: false as const,
            message: errorMessage(error),
          };
        }
      })
    );
    for (const outcome of outcomes) {
      if (outcome.ok) {
        uploaded.push({
          destination: outcome.destination,
          key: outcome.key,
        });
        append(
          `Stored ${outcome.key} (${archive.bytes} bytes, sha256 ${archive.sha256}) in destination ${outcome.destination.name}\n`
        );
      } else {
        failures.push({
          destination: outcome.destination,
          message: outcome.message,
        });
        append(
          `Destination ${outcome.destination.name} (${outcome.destination.kind}) failed: ${outcome.message}\n`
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
      finishRun(tx, run.id, {
        status,
        error: errorSummary,
        log: getLog(),
      });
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
    cleanupWorkDir(workDir, hasStoppedContainers());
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

    // Pre-deploy runs execute inside the deploy action's repo lock.
    let stackRepositoryId: string | null = null;
    if (job.stackId && trigger !== "pre-deploy") {
      const [stack] = await db
        .select({ repositoryId: stacks.repositoryId })
        .from(stacks)
        .where(eq(stacks.id, job.stackId))
        .limit(1);
      stackRepositoryId = stack?.repositoryId ?? null;
    }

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
        const execute = () => executeBackupRun(job, run, append, getLog);
        const result = stackRepositoryId
          ? await withRepoLock(stackRepositoryId, execute)
          : await execute();
        status = result.status;
      } catch (error) {
        const message = errorMessage(error);
        append(`Backup failed: ${message}\n`);
        try {
          finishRun(db, run.id, {
            status: "error",
            error: message,
            log: state.chunks.join(""),
          });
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
      if (trigger === "pre-deploy") {
        // The deploy holds the repo lock, so an in-flight manual/scheduled
        // run of this job cannot finish until the deploy returns.
        throw new ConflictError(
          "A backup run is already in progress for this job"
        );
      }
      await waitForActiveBackupRun(jobId);
      continue;
    }
    try {
      started = await beginBackupRun(jobId, trigger);
      break;
    } catch (error) {
      if (error instanceof ConflictError && activeRuns.has(jobId)) {
        if (trigger === "pre-deploy") throw error;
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
  if (!isRecord(input)) {
    throw new ValidationError("Backup archive manifest.json is invalid");
  }
  const record = input;
  const job = record.job;
  if (
    !isRecord(job) ||
    typeof job.id !== "string" ||
    typeof job.name !== "string"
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
    if (!isRecord(stack) || typeof stack.name !== "string") {
      throw new ValidationError(
        "Backup archive manifest.json has invalid stack metadata"
      );
    }
  }
  const files = record.files;
  if (
    !Array.isArray(files) ||
    files.some((file) => !isRecord(file) || typeof file.path !== "string")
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

  const restoreId = nanoid();
  const lockKey = restoreId;
  const tmpRoot = getBackupsTmpRoot();
  const workRoot = join(tmpRoot, `restore-${restoreId}`);
  const archivePath = join(workRoot, "archive.tar.gz");
  const contentsDir = join(workRoot, "contents");
  let workRootCreated = false;
  let insertedRestoreId: string | null = null;
  let releaseRepoLock: (() => void) | null = null;
  let lockTransferred = false;
  try {
    activeRestores.set(lockKey, {
      jobId: job.id,
      stackId: job.stackId,
      artifactId: artifact.id,
    });
    ensurePrivateDir(tmpRoot);
    ensurePrivateDir(workRoot);
    workRootCreated = true;
    await downloadFromDestination(destination, artifact.key, archivePath);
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
      repositoryId: string;
    } | null = null;
    if (job.stackId) {
      const [stackRow] = await db
        .select({
          id: stacks.id,
          name: stacks.name,
          relativePath: stacks.relativePath,
          repositoryId: stacks.repositoryId,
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

    if (currentStack) {
      releaseRepoLock = await acquireRepoLock(currentStack.repositoryId);
    }
    let liveContainers: Awaited<ReturnType<typeof listContainers>> = [];
    if (currentStack) {
      liveContainers = await listContainers(currentStack.name);
      if (liveContainers.length === 0) {
        throw new ValidationError(
          `Target stack "${currentStack.name}" has no containers; refusing to restore`
        );
      }
      const targetContainer = recipe.targetContainer?.(config) ?? null;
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
        id: restoreId,
        artifactId: artifact.id,
        jobId: job.id,
        status: "running",
        log: "",
        startedAt: new Date(),
      })
      .returning();
    insertedRestoreId = restore.id;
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
    const { docker, hasStoppedContainers } = createDockerHelpers({
      workDir: workRoot,
      signal: abort.signal,
    });
    const execution = (async () => {
      let status: "success" | "error" = "error";
      try {
        const ctx: BackupRestoreContext = {
          job,
          stack: currentStack,
          containers: liveContainers,
          config,
          log: append,
          signal: abort.signal,
          workDir: contentsDir,
          manifest,
          docker,
        };
        await recipe.restore!(ctx);
        append("Restore completed successfully.\n");
        status = "success";
        finishRestore(db, restore.id, {
          status: "success",
          error: null,
          log: getLog(),
        });
      } catch (error) {
        const message = errorMessage(error);
        append(`Restore failed: ${message}\n`);
        try {
          finishRestore(db, restore.id, {
            status: "error",
            error: message,
            log: state.chunks.join(""),
          });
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
        try {
          cleanupWorkDir(workRoot, hasStoppedContainers());
          workRootCreated = false;
        } finally {
          if (releaseRepoLock) {
            releaseRepoLock();
            releaseRepoLock = null;
          }
        }
      });
    lockTransferred = true;
    return { restore: toWireBackupRestore(restore) };
  } catch (error) {
    if (insertedRestoreId) {
      try {
        finishRestore(db, insertedRestoreId, {
          status: "error",
          error: errorMessage(error),
          log: "",
        });
      } catch (persistError) {
        logger.error("Failed to persist backup restore failure: {error}", {
          error: errorMessage(persistError),
        });
      }
    }
    if (workRootCreated) {
      rmSync(workRoot, { recursive: true, force: true });
    }
    activeRestores.delete(lockKey);
    if (!lockTransferred && releaseRepoLock) {
      releaseRepoLock();
      releaseRepoLock = null;
    }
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
  stream: ReadableStream<Uint8Array>;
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
  const opened = await openFromDestination(destination, artifact.key);
  return {
    stream: opened.stream,
    filename: basename(artifact.key),
    size: opened.size ?? artifact.bytes,
    row: artifact,
  };
}

function readStoppedContainers(path: string): string[] | null {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    logger.warn(
      "Could not read stopped-container state at {path}: {error}",
      {
        path,
        error: errorMessage(error),
      }
    );
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      !Array.isArray(parsed) ||
      parsed.some((value) => typeof value !== "string")
    ) {
      logger.warn(
        "Ignoring corrupt stopped-container state at {path}: expected a JSON string array",
        { path }
      );
      return null;
    }
    return parsed;
  } catch (error) {
    logger.warn(
      "Ignoring corrupt stopped-container state at {path}: {error}",
      {
        path,
        error: errorMessage(error),
      }
    );
    return null;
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

function interruptedMessage(
  restarted: string[],
  failed: string[]
): string {
  const messageParts = ["Interrupted by restart"];
  if (restarted.length > 0) {
    messageParts.push(`restarted container(s): ${restarted.join(", ")}`);
  }
  if (failed.length > 0) {
    messageParts.push(
      `failed to restart container(s): ${failed.join(", ")}`
    );
  }
  return messageParts.join("; ");
}

function finalizeWorkDirs(
  workDirs: Map<string, string>,
  restartFailed: Map<string, string[]>,
  unreadable: Set<string>
): void {
  for (const [id, workDir] of workDirs) {
    if (unreadable.has(id)) {
      logger.warn(
        "Keeping temp state at {workDir}: stopped-container state is unreadable",
        { workDir }
      );
      continue;
    }
    const remaining = restartFailed.get(id);
    if (remaining && remaining.length > 0) {
      writeFileAtomic(
        join(workDir, "stopped-containers.json"),
        JSON.stringify(remaining)
      );
      cleanupWorkDir(workDir, true);
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

function collectWorkDirs(
  tmpRoot: string,
  prefix: string
): Map<string, string> {
  const workDirs = new Map<string, string>();
  if (!existsSync(tmpRoot)) return workDirs;
  for (const entry of readdirSync(tmpRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    workDirs.set(
      entry.name.slice(prefix.length),
      join(tmpRoot, entry.name)
    );
  }
  return workDirs;
}

function stoppedByWorkDir(workDirs: Map<string, string>): {
  stoppedById: Map<string, string[]>;
  unreadable: Set<string>;
} {
  const stoppedById = new Map<string, string[]>();
  const unreadable = new Set<string>();
  for (const [id, workDir] of workDirs) {
    const stopped = readStoppedContainers(
      join(workDir, "stopped-containers.json")
    );
    if (stopped === null) {
      unreadable.add(id);
      continue;
    }
    if (stopped.length > 0) stoppedById.set(id, stopped);
  }
  return { stoppedById, unreadable };
}

async function recoverInterruptedRows(options: {
  noun: "Backup" | "Restore";
  kind: "backup" | "restore";
  idField: "runId" | "restoreId";
  entity: "run" | "restore";
  workDirs: Map<string, string>;
  stoppedById: Map<string, string[]>;
  unreadable: Set<string>;
  runningRows: Array<{ id: string; log: string | null }>;
  finish: (id: string, error: string, log: string) => void;
}): Promise<void> {
  const runningIds = new Set(options.runningRows.map((row) => row.id));
  const restartFailed = new Map<string, string[]>();
  for (const row of options.runningRows) {
    const stopped = options.stoppedById.get(row.id) ?? [];
    const { restarted, failed, remaining } =
      await restartRecordedContainers(stopped);
    if (remaining.length > 0) restartFailed.set(row.id, remaining);
    const message = interruptedMessage(restarted, failed);
    const note = `${options.noun} interrupted by restart.\n${message}\n`;
    const log = `${row.log ?? ""}${row.log ? "\n" : ""}${note}`;
    options.finish(row.id, message, log);
  }

  for (const [id, stopped] of options.stoppedById) {
    if (runningIds.has(id)) continue;
    const { restarted, failed, remaining } =
      await restartRecordedContainers(stopped);
    if (remaining.length > 0) restartFailed.set(id, remaining);
    if (restarted.length > 0 || failed.length > 0) {
      logger.warn(
        `Recovered leftover ${options.kind} temp state for ${options.entity} {${options.idField}}: restarted={restarted} failed={failed}`,
        {
          [options.idField]: id,
          restarted: restarted.join(","),
          failed: failed.join(","),
        }
      );
    }
  }

  finalizeWorkDirs(options.workDirs, restartFailed, options.unreadable);
}

export async function recoverInterruptedBackupRuns(): Promise<void> {
  const tmpRoot = getBackupsTmpRoot();
  const runWorkDirs = collectWorkDirs(tmpRoot, "backup-run-");
  const restoreWorkDirs = collectWorkDirs(tmpRoot, "restore-");
  const { stoppedById: stoppedByRun, unreadable: unreadableRuns } =
    stoppedByWorkDir(runWorkDirs);
  const { stoppedById: stoppedByRestore, unreadable: unreadableRestores } =
    stoppedByWorkDir(restoreWorkDirs);

  const runningRuns = await db
    .select()
    .from(backupRuns)
    .where(eq(backupRuns.status, "running"));
  await recoverInterruptedRows({
    noun: "Backup",
    kind: "backup",
    idField: "runId",
    entity: "run",
    workDirs: runWorkDirs,
    stoppedById: stoppedByRun,
    unreadable: unreadableRuns,
    runningRows: runningRuns,
    finish: (id, error, log) =>
      finishRun(db, id, { status: "error", error, log }),
  });

  const runningRestores = await db
    .select()
    .from(backupRestores)
    .where(eq(backupRestores.status, "running"));
  await recoverInterruptedRows({
    noun: "Restore",
    kind: "restore",
    idField: "restoreId",
    entity: "restore",
    workDirs: restoreWorkDirs,
    stoppedById: stoppedByRestore,
    unreadable: unreadableRestores,
    runningRows: runningRestores,
    finish: (id, error, log) =>
      finishRestore(db, id, { status: "error", error, log }),
  });

  removePartialArchives(getBackupsRoot());
  removePartialArchives(tmpRoot);
}
