import { nanoid } from "nanoid";
import { existsSync, rmSync } from "fs";
import { db, repositories, stacks } from "@laber/db";
import { eq } from "drizzle-orm";
import {
  cloneRepo,
  pullRepo,
  discoverStacks,
  type DiscoveredStack,
} from "./git";
import {
  reconcileStacksTx,
  type ReconcileCounts,
} from "./stack-reconcile";
import type { StackTx } from "./db-tx";
import { getRepoDir, getComposePath } from "./config";
import { downProject } from "./compose-cli";
import { RemovableClearance } from "./stack-presence";
import { withRepoLock } from "./repo-lock";
import { toWireRepository, toWireStack } from "./wire";
import { runActivity } from "./logged-action";
import { NotFoundError, ActionFailedError } from "./errors";
import {
  pruneOrphanStackSecretDirs,
  removeStackSecretsDir,
} from "./stack-secret-files";
import { migrateStackSecretsForRepo } from "./stack-secret-migration";

export type AddRepositoryInput = {
  name: string;
  url: string;
  branch: string;
  stacksPath: string;
  sshPrivateKey: string | null;
};

type RemoteTree = Pick<
  typeof repositories.$inferSelect,
  "url" | "branch" | "sshPrivateKey"
>;

// runTranscript appends the thrown error message once; emit it there.
function gitFailure(
  e: unknown,
  verb: "Clone failed" | "Sync failed"
): never {
  const message = e instanceof Error ? e.message : "Unknown error";
  throw new ActionFailedError(`${verb}: ${message}`);
}

async function cloneRemoteTree(
  repoDir: string,
  remote: RemoteTree
): Promise<void> {
  try {
    await cloneRepo(
      remote.url,
      repoDir,
      remote.branch,
      remote.sshPrivateKey ?? undefined
    );
  } catch (e) {
    gitFailure(e, "Clone failed");
  }
}

async function pullOrCloneRemoteTree(
  repoDir: string,
  remote: RemoteTree
): Promise<void> {
  if (!existsSync(repoDir)) {
    await cloneRemoteTree(repoDir, remote);
    return;
  }
  try {
    await pullRepo(repoDir, remote.sshPrivateKey ?? undefined);
  } catch (e) {
    gitFailure(e, "Sync failed");
  }
}

// Re-check under lock: a concurrent delete may have committed between lookup and lock.
async function requireLiveRepo(id: string) {
  const [live] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id))
    .limit(1);
  if (!live) throw new NotFoundError("Repository not found");
  return live;
}

function reconcileAndSummarizeTx(
  tx: StackTx,
  repoId: string,
  discovered: DiscoveredStack[],
  clearance: RemovableClearance | undefined,
  onOutput: (chunk: string) => void
) {
  const reconciled = reconcileStacksTx(tx, repoId, discovered, clearance);
  const summary =
    `Discovered ${discovered.length} stack(s)` +
    ` (${reconciled.added} new, ${reconciled.updated} updated` +
    `, ${reconciled.removed.length} removed,` +
    ` preserved ${reconciled.preservedEnvVars} env var(s) / ${reconciled.preservedSecrets} secret(s)` +
    (reconciled.removed.length > 0
      ? `: ${reconciled.removed.join(", ")}`
      : "") +
    ")\n";
  onOutput(summary);
  return { reconciled, summary };
}

async function applyDiscoveredRepo(opts: {
  repoId: string;
  repoDir: string;
  stacksPath: string;
  onOutput: (chunk: string) => void;
  expectRepo: boolean;
  clearanceFor?: (
    disappearing: (typeof stacks.$inferSelect)[]
  ) => Promise<RemovableClearance | undefined>;
  commitRepoRow: (tx: StackTx) => void;
}): Promise<{
  summary: string;
  reconciled: ReconcileCounts;
  total: number;
}> {
  return withRepoLock(opts.repoId, async () => {
    if (opts.expectRepo) await requireLiveRepo(opts.repoId);
    const discovered = await discoverStacks(opts.repoDir, opts.stacksPath);
    const paths = new Set(discovered.map((s) => s.relativePath));
    const existing = await db
      .select()
      .from(stacks)
      .where(eq(stacks.repositoryId, opts.repoId));
    const clearance = await opts.clearanceFor?.(
      existing.filter((stack) => !paths.has(stack.relativePath))
    );
    const applied = db.transaction((tx) => {
      opts.commitRepoRow(tx);
      const { reconciled, summary } = reconcileAndSummarizeTx(
        tx,
        opts.repoId,
        discovered,
        clearance,
        opts.onOutput
      );
      return { summary, reconciled, total: discovered.length };
    });
    for (const stackId of applied.reconciled.removedStackIds) {
      try {
        removeStackSecretsDir(stackId);
      } catch (e) {
        opts.onOutput(
          `Warning: could not remove managed secrets for ${stackId}: ${e instanceof Error ? e.message : "unknown error"}\n`
        );
      }
    }
    try {
      const live = await db.select({ id: stacks.id }).from(stacks);
      pruneOrphanStackSecretDirs(new Set(live.map((row) => row.id)));
    } catch (e) {
      opts.onOutput(
        `Warning: could not reconcile orphaned stack secrets: ${e instanceof Error ? e.message : "unknown error"}\n`
      );
    }
    try {
      await migrateStackSecretsForRepo(
        opts.repoId,
        opts.repoDir,
        (message) => {
          opts.onOutput(`Warning: ${message}\n`);
        }
      );
    } catch (e) {
      opts.onOutput(
        `Warning: could not migrate legacy stack secrets: ${e instanceof Error ? e.message : "unknown error"}\n`
      );
    }
    return applied;
  });
}

export async function getRepository(id: string) {
  const [repo] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id))
    .limit(1);
  if (!repo) throw new NotFoundError("Repository not found");
  return toWireRepository(repo);
}

export async function listRepositories() {
  const [repos, allStacks] = await Promise.all([
    db.select().from(repositories),
    db.select().from(stacks),
  ]);

  return {
    repositories: repos.map(toWireRepository),
    stacks: allStacks.map(toWireStack),
  };
}

export async function cloneAndRegisterRepo(input: AddRepositoryInput) {
  const repoId = nanoid();
  const repoDir = getRepoDir(repoId);
  const remote: RemoteTree = {
    url: input.url,
    branch: input.branch,
    sshPrivateKey: input.sshPrivateKey,
  };

  try {
    const { value } = await runActivity<{
      reconciled: ReconcileCounts;
      total: number;
    }>({
      title: `Cloning ${input.name}`,
      failureMessage: `Failed to clone repository ${input.name}`,
      run: async (onOutput) => {
        onOutput(`Cloning ${input.url} (branch: ${input.branch})...\n`);
        await cloneRemoteTree(repoDir, remote);
        onOutput("Clone complete. Discovering stacks...\n");

        const applied = await applyDiscoveredRepo({
          repoId,
          repoDir,
          stacksPath: input.stacksPath,
          onOutput,
          expectRepo: false,
          commitRepoRow: (tx) => {
            tx.insert(repositories)
              .values({
                id: repoId,
                name: input.name,
                url: input.url,
                branch: input.branch,
                stacksPath: input.stacksPath,
                sshPrivateKey: input.sshPrivateKey,
                lastSyncedAt: new Date(),
              })
              .run();
          },
        });
        return {
          output: applied.summary,
          value: { reconciled: applied.reconciled, total: applied.total },
        };
      },
    });

    const [repo] = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, repoId))
      .limit(1);
    if (!repo) throw new Error("Repository row missing after create");

    return { discovered: value.total, repository: toWireRepository(repo) };
  } catch (e) {
    rmSync(repoDir, { recursive: true, force: true });
    throw e;
  }
}

export async function syncRepository(id: string) {
  const [repo] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id))
    .limit(1);
  if (!repo) throw new NotFoundError("Repository not found");

  const { value } = await runActivity<{
    reconciled: ReconcileCounts;
  }>({
    title: `Syncing ${repo.name}`,
    failureMessage: `Failed to sync repository ${repo.name}`,
    run: async (onOutput) => {
      onOutput(`Pulling latest changes from ${repo.url}...\n`);
      const repoDir = getRepoDir(repo.id);
      await pullOrCloneRemoteTree(repoDir, repo);
      onOutput("Pull complete. Discovering stacks...\n");

      const applied = await applyDiscoveredRepo({
        repoId: repo.id,
        repoDir,
        stacksPath: repo.stacksPath,
        onOutput,
        expectRepo: true,
        clearanceFor: (disappearing) =>
          // Fail-closed Docker probe minted outside the sync tx (which cannot await Docker); stacks.status is not consulted.
          RemovableClearance.clear(repo.id, disappearing),
        commitRepoRow: (tx) => {
          tx.update(repositories)
            .set({ lastSyncedAt: new Date(), updatedAt: new Date() })
            .where(eq(repositories.id, repo.id))
            .run();
        },
      });
      return {
        output: applied.summary,
        value: { reconciled: applied.reconciled },
      };
    },
  });

  return {
    newStacks: value.reconciled.added,
    updatedStacks: value.reconciled.updated,
    removedStacks: value.reconciled.removed,
    preservedEnvVars: value.reconciled.preservedEnvVars,
    preservedSecrets: value.reconciled.preservedSecrets,
    restoredEnvVars: value.reconciled.restoredEnvVars,
    restoredSecrets: value.reconciled.restoredSecrets,
  };
}

export async function deleteRepository(id: string) {
  const [repo] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id))
    .limit(1);
  if (!repo) throw new NotFoundError("Repository not found");

  const { value } = await runActivity<{ warnings: string[] }>({
    title: `Deleting repository ${repo.name}`,
    failureMessage: `Failed to delete repository ${repo.name}`,
    run: async (onOutput) =>
      // Down gates the row delete; teardown uses downProject directly, never the locked runStackOp.
      withRepoLock(id, async () => {
        const live = await requireLiveRepo(id);
        const repoStacks = await db
          .select()
          .from(stacks)
          .where(eq(stacks.repositoryId, id));

        for (const stack of repoStacks) {
          onOutput(`Bringing down ${stack.name}...\n`);
          try {
            await downProject({
              projectName: stack.name,
              composePath: getComposePath(
                stack.repositoryId,
                stack.relativePath,
                stack.composeFile
              ),
              onOutput,
            });
          } catch (e) {
            throw new ActionFailedError(
              `Could not bring down stack ${stack.name} (${e instanceof Error ? e.message : "unknown error"})`
            );
          }
        }

        db.transaction((tx) => {
          tx.delete(stacks).where(eq(stacks.repositoryId, id)).run();
          tx.delete(repositories).where(eq(repositories.id, id)).run();
        });

        const warnings: string[] = [];
        try {
          for (const stack of repoStacks) {
            removeStackSecretsDir(stack.id);
          }
        } catch (e) {
          warnings.push(
            `Stack secrets were left on disk: ${e instanceof Error ? e.message : "unknown error"}`
          );
        }
        try {
          const live = await db.select({ id: stacks.id }).from(stacks);
          pruneOrphanStackSecretDirs(new Set(live.map((row) => row.id)));
        } catch (e) {
          warnings.push(
            `Orphaned stack secrets were left on disk: ${e instanceof Error ? e.message : "unknown error"}`
          );
        }
        try {
          rmSync(getRepoDir(id), { recursive: true, force: true });
        } catch (e) {
          warnings.push(
            `Repository files were left on disk: ${e instanceof Error ? e.message : "unknown error"}`
          );
        }

        const output =
          `Deleted repository ${live.name} (${repoStacks.length} stack(s) down)\n` +
          warnings.map((w) => `${w}\n`).join("");
        return { output, value: { warnings } };
      }),
  });

  return { success: true, warnings: value.warnings };
}
