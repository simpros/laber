import { nanoid } from "nanoid";
import { ActionFailedError, ConflictError } from "./errors";
import {
  stacks,
  stackEnvVars,
  stackSecrets,
  stackConfigArchive,
} from "@laber/db";
import type { StackTx } from "./db-tx";
import type { DiscoveredStack } from "./git";
import type { RemovableClearance } from "./stack-presence";
import { and, desc, eq, inArray } from "drizzle-orm";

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

function parseArchiveRows<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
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
  for (const stack of removed) {
    const envVars = tx
      .select({
        key: stackEnvVars.key,
        value: stackEnvVars.value,
        isSecret: stackEnvVars.isSecret,
      })
      .from(stackEnvVars)
      .where(eq(stackEnvVars.stackId, stack.id))
      .all();
    const secrets = tx
      .select({
        name: stackSecrets.name,
        value: stackSecrets.value,
      })
      .from(stackSecrets)
      .where(eq(stackSecrets.stackId, stack.id))
      .all();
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
          stackConfigArchive.name,
        ],
        set: {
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
  repoId: string,
  stackId: string,
  relativePath: string
): { restoredEnvVars: number; restoredSecrets: number } {
  const archived = tx
    .select()
    .from(stackConfigArchive)
    .where(
      and(
        eq(stackConfigArchive.repositoryId, repoId),
        eq(stackConfigArchive.relativePath, relativePath)
      )
    )
    .orderBy(desc(stackConfigArchive.updatedAt))
    .limit(1)
    .all()[0];
  if (!archived) return { restoredEnvVars: 0, restoredSecrets: 0 };

  const envVars = parseArchiveRows<ArchivedEnvVar>(archived.envVars);
  const secrets = parseArchiveRows<ArchivedSecret>(archived.secrets);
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

  const { preservedEnvVars, preservedSecrets } =
    removed.length > 0
      ? archiveRemovedConfigTx(tx, repoId, removed)
      : { preservedEnvVars: 0, preservedSecrets: 0 };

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
        repoId,
        stackId,
        stack.relativePath
      );
      restoredEnvVars += restored.restoredEnvVars;
      restoredSecrets += restored.restoredSecrets;
    }
  }
  for (const stack of changed) {
    const prev = existingByPath.get(stack.relativePath)!;
    tx.update(stacks)
      .set({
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
