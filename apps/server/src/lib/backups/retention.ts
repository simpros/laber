import { readdirSync, rmdirSync, rmSync } from "fs";
import { dirname, resolve } from "path";
import {
  backupArtifacts,
  backupDestinations,
  backupRuns,
  db,
} from "@laber/db";
import { errorMessage, getLogger } from "@laber/logging";
import { desc, eq, sql } from "drizzle-orm";
import { getBackupsRoot } from "../config";
import { ValidationError } from "../errors";
import { isWithin } from "../path-confinement";
import type { BackupJobRow } from "./types";
import { deleteFromDestination } from "./destinations";

const logger = getLogger("server", "backups", "retention");

type ArtifactRow = typeof backupArtifacts.$inferSelect;
type DestinationRow = typeof backupDestinations.$inferSelect;

export type ArtifactBlobRemover = (
  destination: DestinationRow,
  artifact: ArtifactRow
) => Promise<void> | void;

function removeLocalArtifact(artifact: ArtifactRow): void {
  const root = getBackupsRoot();
  const target = resolve(root, artifact.key);
  if (!isWithin(root, target)) {
    throw new ValidationError(
      `Refusing to delete backup artifact outside ${root}: ${artifact.key}`
    );
  }
  rmSync(target, { force: true });
  let dir = dirname(target);
  while (dir !== root && isWithin(root, dir)) {
    try {
      if (readdirSync(dir).length > 0) break;
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

const blobRemovers: Partial<Record<string, ArtifactBlobRemover>> = {
  local: (_destination, artifact) => removeLocalArtifact(artifact),
  s3: (destination, artifact) =>
    deleteFromDestination(destination, artifact.key),
};

export async function deleteArtifactBlob(
  destination: DestinationRow,
  artifact: ArtifactRow
): Promise<void> {
  const remover = blobRemovers[destination.kind];
  if (!remover) {
    throw new ValidationError(
      `Unsupported backup destination kind: ${destination.kind}`
    );
  }
  await remover(destination, artifact);
}

export type PrunedArtifact = { id: string; key: string };

export async function pruneRetainedArtifacts(options: {
  job: Pick<BackupJobRow, "id" | "keepCount" | "keepDays">;
  activeRunId?: string | null;
  destinationIds?: string[];
  now?: Date;
}): Promise<{ pruned: PrunedArtifact[] }> {
  const { job } = options;
  if (job.keepCount === null && job.keepDays === null) {
    return { pruned: [] };
  }
  const now = options.now ?? new Date();
  const cutoff =
    job.keepDays !== null
      ? now.getTime() - job.keepDays * 24 * 60 * 60 * 1000
      : null;
  const rows = await db
    .select({
      artifact: backupArtifacts,
      destination: backupDestinations,
      runId: backupRuns.id,
      runStartedAt: backupRuns.startedAt,
      runStatus: backupRuns.status,
    })
    .from(backupArtifacts)
    .innerJoin(backupRuns, eq(backupArtifacts.runId, backupRuns.id))
    .innerJoin(
      backupDestinations,
      eq(backupArtifacts.destinationId, backupDestinations.id)
    )
    .where(eq(backupRuns.jobId, job.id))
    .orderBy(
      desc(backupRuns.startedAt),
      desc(backupArtifacts.createdAt),
      sql`backup_artifacts.rowid desc`
    );

  type Entry = {
    artifact: ArtifactRow;
    destination: DestinationRow;
    runId: string;
    runStatus: string;
  };
  const byDestination = new Map<string, Entry[]>();
  for (const row of rows) {
    const list = byDestination.get(row.destination.id) ?? [];
    list.push({
      artifact: row.artifact,
      destination: row.destination,
      runId: row.runId,
      runStatus: row.runStatus,
    });
    byDestination.set(row.destination.id, list);
  }

  const protectedRuns = new Set<string>();
  if (options.activeRunId) protectedRuns.add(options.activeRunId);
  const allowedDestinations =
    options.destinationIds !== undefined
      ? new Set(options.destinationIds)
      : null;

  const pruned: PrunedArtifact[] = [];
  const failures: unknown[] = [];
  for (const [destinationId, entries] of byDestination) {
    if (allowedDestinations && !allowedDestinations.has(destinationId)) {
      continue;
    }
    const runOrder: string[] = [];
    const artifactsByRun = new Map<string, Entry[]>();
    for (const entry of entries) {
      if (entry.runStatus === "running") protectedRuns.add(entry.runId);
      let list = artifactsByRun.get(entry.runId);
      if (!list) {
        list = [];
        artifactsByRun.set(entry.runId, list);
        runOrder.push(entry.runId);
      }
      list.push(entry);
    }
    for (let index = 0; index < runOrder.length; index++) {
      const runId = runOrder[index]!;
      if (protectedRuns.has(runId)) continue;
      const overCount = job.keepCount !== null && index >= job.keepCount;
      for (const entry of artifactsByRun.get(runId) ?? []) {
        const tooOld =
          cutoff !== null && entry.artifact.createdAt.getTime() < cutoff;
        if (!overCount && !tooOld) continue;
        try {
          await deleteArtifactBlob(entry.destination, entry.artifact);
          await db
            .delete(backupArtifacts)
            .where(eq(backupArtifacts.id, entry.artifact.id));
          pruned.push({ id: entry.artifact.id, key: entry.artifact.key });
        } catch (error) {
          failures.push(error);
          logger.warn(
            "Failed to prune backup artifact {key} from destination {destination}: {error}",
            {
              key: entry.artifact.key,
              destination: entry.destination.name,
              error: errorMessage(error),
            }
          );
        }
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new Error(
      failures.map((error) => errorMessage(error)).join("; ")
    );
  }
  return { pruned };
}
