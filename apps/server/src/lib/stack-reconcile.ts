import { nanoid } from "nanoid";
import { ActionFailedError, ConflictError } from "./errors";
import {
  stacks,
  stackEnvVars,
  stackSecrets,
  stackConfigArchive,
} from "@laber/db";
import { errorDetails, getLogger } from "@laber/logging";
import type { StackTx } from "./db-tx";
import type { DiscoveredStack } from "./git";
import type { RemovableClearance } from "./stack-presence";
import { and, eq, inArray, lt } from "drizzle-orm";

const logger = getLogger("server", "reconcile");

export const ARCHIVE_RETENTION_DAYS = 30;
// Archived plaintext secrets expire so unrestored removals do not accumulate forever.
const ARCHIVE_RETENTION_MS = ARCHIVE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export type ReconcileCounts = {
  added: number;
  updated: number;
  removed: string[];
  removedStackIds: string[];
  preservedEnvVars: number;
  preservedSecrets: number;
  restoredEnvVars: number;
  restoredSecrets: number;
};

type ArchivedEnvVar = {
  key: string;
  value: string;
  isSecret: boolean;
};

type ArchivedSecret = {
  name: string;
  value: string;
};

function parseArchiveRows<T>(
  raw: string,
  field: string,
  archiveId: string
): T[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      logger.warn(
        "Corrupt stack config archive row {id} ({field} is not an array); keeping row",
        { id: archiveId, field }
      );
      return null;
    }
    return parsed as T[];
  } catch (e) {
    logger.warn(
      "Corrupt stack config archive row {id} ({field}): {error}; keeping row",
      { id: archiveId, field, error: errorDetails(e) }
    );
    return null;
  }
}

function isUniqueViolation(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return (
    /UNIQUE constraint failed/i.test(message) ||
    /SQLITE_CONSTRAINT_UNIQUE/i.test(message)
  );
}

function alreadyRegisteredConflict(
  tx: StackTx,
  repoId: string,
  addedNames: string[]
): ConflictError {
  const rows = tx
    .select({ name: stacks.name, repositoryId: stacks.repositoryId })
    .from(stacks)
    .where(inArray(stacks.name, addedNames))
    .all();
  const colliders = [
    ...new Set(
      rows.filter((r) => r.repositoryId !== repoId).map((r) => r.name)
    ),
  ];
  return colliders.length > 0
    ? new ConflictError(
        `Stack name(s) already registered: ${colliders.join(", ")}`
      )
    : new ConflictError(
        "Stack name(s) already registered by another repository"
      );
}

function archiveRemovedConfigTx(
  tx: StackTx,
  repoId: string,
  removed: (typeof stacks.$inferSelect)[]
): { preservedEnvVars: number; preservedSecrets: number } {
  let preservedEnvVars = 0;
  let preservedSecrets = 0;
  if (removed.length === 0) return { preservedEnvVars, preservedSecrets };
  const removedIds = removed.map((stack) => stack.id);
  const envRows = tx
    .select({
      stackId: stackEnvVars.stackId,
      key: stackEnvVars.key,
      value: stackEnvVars.value,
      isSecret: stackEnvVars.isSecret,
    })
    .from(stackEnvVars)
    .where(inArray(stackEnvVars.stackId, removedIds))
    .all();
  const secretRows = tx
    .select({
      stackId: stackSecrets.stackId,
      name: stackSecrets.name,
      value: stackSecrets.value,
    })
    .from(stackSecrets)
    .where(inArray(stackSecrets.stackId, removedIds))
    .all();
  const envByStack = new Map<string, ArchivedEnvVar[]>();
  for (const { stackId, ...entry } of envRows) {
    const rows = envByStack.get(stackId) ?? [];
    rows.push(entry);
    envByStack.set(stackId, rows);
  }
  const secretsByStack = new Map<string, ArchivedSecret[]>();
  for (const { stackId, ...entry } of secretRows) {
    const rows = secretsByStack.get(stackId) ?? [];
    rows.push(entry);
    secretsByStack.set(stackId, rows);
  }
  for (const stack of removed) {
    const envVars = envByStack.get(stack.id) ?? [];
    const secrets = secretsByStack.get(stack.id) ?? [];
    if (envVars.length === 0 && secrets.length === 0) continue;

    const envJson = JSON.stringify(envVars satisfies ArchivedEnvVar[]);
    const secretsJson = JSON.stringify(secrets satisfies ArchivedSecret[]);
    const now = new Date();
    tx.insert(stackConfigArchive)
      .values({
        repositoryId: repoId,
        relativePath: stack.relativePath,
        name: stack.name,
        envVars: envJson,
        secrets: secretsJson,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          stackConfigArchive.repositoryId,
          stackConfigArchive.relativePath,
        ],
        set: {
          name: stack.name,
          envVars: envJson,
          secrets: secretsJson,
          updatedAt: now,
        },
      })
      .run();
    preservedEnvVars += envVars.length;
    preservedSecrets += secrets.length;
  }
  return { preservedEnvVars, preservedSecrets };
}

function restoreArchivedConfigTx(
  tx: StackTx,
  stackId: string,
  archived: typeof stackConfigArchive.$inferSelect | undefined
): { restoredEnvVars: number; restoredSecrets: number } {
  if (!archived) return { restoredEnvVars: 0, restoredSecrets: 0 };

  const envVars = parseArchiveRows<ArchivedEnvVar>(
    archived.envVars,
    "env_vars",
    archived.id
  );
  const secrets = parseArchiveRows<ArchivedSecret>(
    archived.secrets,
    "secrets",
    archived.id
  );
  if (envVars === null || secrets === null) {
    return { restoredEnvVars: 0, restoredSecrets: 0 };
  }
  if (envVars.length > 0) {
    tx.insert(stackEnvVars)
      .values(
        envVars.map((row) => ({
          stackId,
          key: row.key,
          value: row.value,
          isSecret: row.isSecret,
        }))
      )
      .run();
  }
  if (secrets.length > 0) {
    tx.insert(stackSecrets)
      .values(
        secrets.map((row) => ({
          stackId,
          name: row.name,
          value: row.value,
        }))
      )
      .run();
  }
  tx.delete(stackConfigArchive)
    .where(eq(stackConfigArchive.id, archived.id))
    .run();
  return {
    restoredEnvVars: envVars.length,
    restoredSecrets: secrets.length,
  };
}

export function reconcileStacksTx(
  tx: StackTx,
  repoId: string,
  discovered: DiscoveredStack[],
  clearance?: RemovableClearance
): ReconcileCounts {
  const cutoff = new Date(Date.now() - ARCHIVE_RETENTION_MS);
  tx.delete(stackConfigArchive)
    .where(
      and(
        eq(stackConfigArchive.repositoryId, repoId),
        lt(stackConfigArchive.updatedAt, cutoff)
      )
    )
    .run();
  const existing = tx
    .select()
    .from(stacks)
    .where(eq(stacks.repositoryId, repoId))
    .all();
  const existingByPath = new Map(existing.map((s) => [s.relativePath, s]));
  const discoveredByPath = new Map(
    discovered.map((s) => [s.relativePath, s])
  );

  const added = discovered.filter(
    (s) => !existingByPath.has(s.relativePath)
  );
  const changed = discovered.filter((s) => {
    const prev = existingByPath.get(s.relativePath);
    return (
      prev && (prev.composeFile !== s.composeFile || prev.name !== s.name)
    );
  });
  const removed = existing.filter(
    (s) => !discoveredByPath.has(s.relativePath)
  );
  const removedNames = removed.map((s) => s.name);
  const removedStackIds = removed.map((s) => s.id);

  if (removedNames.length > 0) {
    if (!clearance || clearance.repoId !== repoId) {
      throw new ActionFailedError(
        "Cannot sync: stale removable clearance for another repository; refusing to remove stacks"
      );
    }
    const cleared = new Set(clearance.names);
    const uncleared = removedNames.filter((n) => !cleared.has(n));
    if (uncleared.length > 0) {
      throw new ActionFailedError(
        `Cannot sync: stacks were never cleared for removal: ${uncleared.join(", ")}`
      );
    }
  }

  const { preservedEnvVars, preservedSecrets } = archiveRemovedConfigTx(
    tx,
    repoId,
    removed
  );

  if (removedStackIds.length > 0) {
    tx.delete(stacks)
      .where(
        and(
          eq(stacks.repositoryId, repoId),
          inArray(stacks.id, removedStackIds)
        )
      )
      .run();
  }

  let restoredEnvVars = 0;
  let restoredSecrets = 0;
  if (added.length > 0) {
    const addedNames = added.map((s) => s.name);
    const dupInBatch = addedNames.filter(
      (n, i) => addedNames.indexOf(n) !== i
    );
    if (dupInBatch.length > 0) {
      throw new ConflictError(
        `Stack name(s) already registered: ${[...new Set(dupInBatch)].join(", ")}`
      );
    }
    const addedPaths = added.map((stack) => stack.relativePath);
    const archivedByPath = new Map<
      string,
      typeof stackConfigArchive.$inferSelect
    >();
    const archivedRows = tx
      .select()
      .from(stackConfigArchive)
      .where(
        and(
          eq(stackConfigArchive.repositoryId, repoId),
          inArray(stackConfigArchive.relativePath, addedPaths)
        )
      )
      .all();
    for (const row of archivedRows) {
      archivedByPath.set(row.relativePath, row);
    }
    for (const stack of added) {
      const stackId = nanoid();
      try {
        tx.insert(stacks)
          .values({
            id: stackId,
            repositoryId: repoId,
            name: stack.name,
            relativePath: stack.relativePath,
            composeFile: stack.composeFile,
          })
          .run();
      } catch (e) {
        if (isUniqueViolation(e)) {
          throw alreadyRegisteredConflict(tx, repoId, addedNames);
        }
        throw e;
      }
      const restored = restoreArchivedConfigTx(
        tx,
        stackId,
        archivedByPath.get(stack.relativePath)
      );
      restoredEnvVars += restored.restoredEnvVars;
      restoredSecrets += restored.restoredSecrets;
    }
  }
  for (const stack of changed) {
    const prev = existingByPath.get(stack.relativePath)!;
    tx.update(stacks)
      .set({
        name: stack.name,
        composeFile: stack.composeFile,
        updatedAt: new Date(),
      })
      .where(eq(stacks.id, prev.id))
      .run();
  }

  return {
    added: added.length,
    updated: changed.length,
    removed: removedNames,
    removedStackIds,
    preservedEnvVars,
    preservedSecrets,
    restoredEnvVars,
    restoredSecrets,
  };
}
