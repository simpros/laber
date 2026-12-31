import { nanoid } from "nanoid";
import { existsSync, rmSync } from "fs";
import { db, hosts, repositories, stacks } from "@laber/db";
import { eq } from "drizzle-orm";
import {
  cloneRepo,
  ensureRecentHistory,
  pullRepo,
  discoverStacks,
  type DiscoveredStack,
} from "../../libs/git";
import {
  reconcileStacksTx,
  ARCHIVE_RETENTION_DAYS,
  type ReconcileCounts,
} from "../../libs/stack-reconcile";
import type { StackTx } from "../../libs/db-tx";
import {
  getRepoDir,
  getComposePathInDir,
  getStackRootDir,
} from "../../libs/config";
import { loadCompose } from "../../libs/compose-parse";
import { errorMessage } from "@laber/logging";
import { downProject } from "../../libs/compose-cli";
import { resolveStackInterpolationEnv } from "../../libs/compose-interpolation";
import { getHostRow } from "../hosts/service";
import {
  downRemoteStack,
  removeRemoteStackSecrets,
  trackedStackFiles,
} from "../../libs/remote-stack";
import { RemovableClearance } from "../../libs/stack-presence";
import { withRepoLock } from "../../libs/repo-lock";
import {
  forgetRepoRemote,
  getRepoRemote,
  invalidateRepoRemote,
} from "../../libs/repo-remote";
import {
  loadPendingWork,
  loadStackWires,
  stacksWithNewWork,
} from "../../libs/stack-state";
import { toWireRepository } from "../../libs/wire";
import { runActivity } from "../../libs/logged-action";
import { NotFoundError, ActionFailedError } from "../../libs/errors";
import {
  pruneOrphanStackSecretDirs,
  removeStackSecretsDir,
  withStackComposeSnapshot,
} from "../../libs/stack-secret-files";
import { migrateStackSecretsForRepo } from "../../libs/stack-secret-migration";
import {
  ensurePinnedTreeForStack,
  pruneUnreferencedPinTrees,
  removeRepoPinTrees,
} from "../../libs/stack-pins";

import type * as RepositoriesModel from "./model";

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
  await ensureRecentHistory(
    repoDir,
    remote.branch,
    remote.sshPrivateKey ?? undefined
  );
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
  await ensureRecentHistory(
    repoDir,
    remote.branch,
    remote.sshPrivateKey ?? undefined
  );
}

async function getRepoRowOrThrow(id: string) {
  const [repo] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id))
    .limit(1);
  if (!repo) throw new NotFoundError("Repository not found");
  return repo;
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

function removeStackSecretsDirs(
  stackIds: readonly string[],
  onWarning: (stackId: string, error: unknown) => void
): void {
  for (const stackId of stackIds) {
    try {
      removeStackSecretsDir(stackId);
    } catch (e) {
      onWarning(stackId, e);
    }
  }
}

async function removeRemoteSecretsForStacks(
  removed: readonly Pick<
    typeof stacks.$inferSelect,
    "id" | "name" | "hostId"
  >[],
  onWarning: (message: string) => void
): Promise<void> {
  for (const stack of removed) {
    if (stack.hostId === null) continue;
    try {
      const host = await getHostRow(stack.hostId);
      await removeRemoteStackSecrets(host, stack.id);
    } catch (e) {
      onWarning(
        `Managed secrets of stack ${stack.name} were left on its host: ${errorMessage(e)}`
      );
    }
  }
}

export async function pruneOrphanStackSecrets(): Promise<string[]> {
  try {
    const live = await db.select({ id: stacks.id }).from(stacks);
    pruneOrphanStackSecretDirs(new Set(live.map((row) => row.id)));
    return [];
  } catch (e) {
    return [
      `Orphaned stack secrets were left on disk: ${errorMessage(e)}`,
    ];
  }
}

type PinRemote = Pick<
  typeof repositories.$inferSelect,
  "id" | "branch" | "sshPrivateKey"
>;

// Callers hold the repo lock.
async function applyDiscoveredRepo(opts: {
  repoId: string;
  repoDir: string;
  stacksPath: string;
  remote: PinRemote;
  onOutput: (chunk: string) => void;
  clearanceFor?: (
    disappearing: (typeof stacks.$inferSelect)[]
  ) => Promise<RemovableClearance | undefined>;
  commitRepoRow: (tx: StackTx) => void;
}): Promise<{
  summary: string;
  reconciled: ReconcileCounts;
  total: number;
}> {
  const mainDiscovered = await discoverStacks(
    opts.repoDir,
    opts.stacksPath,
    opts.onOutput
  );
  const existing = await db
    .select()
    .from(stacks)
    .where(eq(stacks.repositoryId, opts.repoId));
  const effectiveByPath = new Map(
    mainDiscovered.map((stack) => [stack.relativePath, stack])
  );
  const pinnedTrees = new Map<string, DiscoveredStack[]>();
  for (const stack of existing) {
    if (!stack.pinnedCommit) continue;
    const pinRoot = await ensurePinnedTreeForStack(opts.remote, stack, {
      fetch: true,
    });
    let pinnedDiscovered = pinnedTrees.get(pinRoot);
    if (!pinnedDiscovered) {
      pinnedDiscovered = await discoverStacks(pinRoot, opts.stacksPath);
      pinnedTrees.set(pinRoot, pinnedDiscovered);
    }
    const pinnedEntry = pinnedDiscovered.find(
      (entry) => entry.relativePath === stack.relativePath
    );
    effectiveByPath.set(
      stack.relativePath,
      pinnedEntry ?? {
        name: stack.name,
        relativePath: stack.relativePath,
        composeFile: stack.composeFile,
      }
    );
  }
  const discovered = [...effectiveByPath.values()];
  const paths = new Set(discovered.map((s) => s.relativePath));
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
    return { summary, reconciled, total: mainDiscovered.length };
  });
  removeStackSecretsDirs(
    applied.reconciled.removedStackIds,
    (stackId, e) => {
      opts.onOutput(
        `Warning: could not remove managed secrets for ${stackId}: ${errorMessage(e)}\n`
      );
    }
  );
  const removedIds = new Set(applied.reconciled.removedStackIds);
  await removeRemoteSecretsForStacks(
    existing.filter((stack) => removedIds.has(stack.id)),
    (warning) => opts.onOutput(`Warning: ${warning}\n`)
  );
  try {
    await pruneUnreferencedPinTrees(opts.repoId, (warning) =>
      opts.onOutput(`Warning: ${warning}\n`)
    );
  } catch (e) {
    opts.onOutput(
      `Warning: could not prune pin trees: ${errorMessage(e)}\n`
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
      `Warning: could not migrate legacy stack secrets: ${errorMessage(e)}\n`
    );
  }
  return applied;
}

// Callers hold the repo lock, which also keeps the checkout from moving under
// a running deploy.
export async function pullAndReconcile(
  repo: typeof repositories.$inferSelect,
  onOutput: (chunk: string) => void
): Promise<{ summary: string; reconciled: ReconcileCounts }> {
  onOutput(`Pulling latest changes from ${repo.url}...\n`);
  const repoDir = getRepoDir(repo.id);
  await pullOrCloneRemoteTree(repoDir, repo);
  invalidateRepoRemote(repo.id);
  onOutput("Pull complete. Discovering stacks...\n");

  return applyDiscoveredRepo({
    repoId: repo.id,
    repoDir,
    stacksPath: repo.stacksPath,
    remote: repo,
    onOutput,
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
}

export async function getRepository(id: string) {
  const repo = await getRepoRowOrThrow(id);
  return toWireRepository(
    repo,
    await getRepoRemote(repo, { refresh: true })
  );
}

export async function listRepositories() {
  const [repos, allStacks] = await Promise.all([
    db.select().from(repositories),
    db
      .select({ stack: stacks, host: hosts })
      .from(stacks)
      .leftJoin(hosts, eq(stacks.hostId, hosts.id)),
  ]);

  const [repositoryWires, stackWires] = await Promise.all([
    Promise.all(
      repos.map(async (repo) =>
        toWireRepository(
          repo,
          await getRepoRemote(repo, { refresh: true })
        )
      )
    ),
    loadStackWires(allStacks, { refreshRemote: true }),
  ]);
  return {
    repositories: repositoryWires,
    stacks: stackWires.map(({ wire }) => wire),
  };
}

export async function cloneAndRegisterRepo(
  input: RepositoriesModel.Post["Body"]
) {
  const repoId = nanoid();
  const repoDir = getRepoDir(repoId);
  const remote: RemoteTree = {
    url: input.url,
    branch: input.branch ?? "main",
    sshPrivateKey: input.sshPrivateKey ?? null,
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

        const applied = await withRepoLock(repoId, () =>
          applyDiscoveredRepo({
            repoId,
            repoDir,
            stacksPath: input.stacksPath ?? "stacks",
            remote: {
              id: repoId,
              branch: input.branch ?? "main",
              sshPrivateKey: input.sshPrivateKey ?? null,
            },
            onOutput,
            commitRepoRow: (tx) => {
              tx.insert(repositories)
                .values({
                  id: repoId,
                  name: input.name,
                  url: input.url,
                  branch: input.branch,
                  stacksPath: input.stacksPath ?? "stacks",
                  sshPrivateKey: input.sshPrivateKey,
                  lastSyncedAt: new Date(),
                })
                .run();
            },
          })
        );
        return {
          output: applied.summary,
          value: { reconciled: applied.reconciled, total: applied.total },
        };
      },
    });

    const repository = await getRepository(repoId);
    return { discovered: value.total, repository };
  } catch (e) {
    rmSync(repoDir, { recursive: true, force: true });
    throw e;
  }
}

export async function syncRepository(id: string) {
  const repo = await getRepoRowOrThrow(id);

  const { value } = await runActivity<{
    reconciled: ReconcileCounts;
    affectedStacks: string[];
  }>({
    title: `Syncing ${repo.name}`,
    failureMessage: `Failed to sync repository ${repo.name}`,
    run: (onOutput) =>
      withRepoLock(id, async () => {
        // Re-check under lock: a concurrent delete may have committed between lookup and lock.
        const live = await getRepoRowOrThrow(id);
        const before = await loadPendingWork(id);
        const { summary, reconciled } = await pullAndReconcile(
          live,
          onOutput
        );
        const affectedStacks = stacksWithNewWork(
          before,
          await loadPendingWork(id)
        );
        return { output: summary, value: { reconciled, affectedStacks } };
      }),
  });

  return {
    newStacks: value.reconciled.added,
    updatedStacks: value.reconciled.updated,
    removedStacks: value.reconciled.removed,
    preservedEnvVars: value.reconciled.preservedEnvVars,
    preservedSecrets: value.reconciled.preservedSecrets,
    restoredEnvVars: value.reconciled.restoredEnvVars,
    restoredSecrets: value.reconciled.restoredSecrets,
    archiveRetentionDays: ARCHIVE_RETENTION_DAYS,
    affectedStacks: value.affectedStacks,
  };
}

export async function deleteRepository(id: string) {
  const repo = await getRepoRowOrThrow(id);

  const { value } = await runActivity<{ warnings: string[] }>({
    title: `Deleting repository ${repo.name}`,
    failureMessage: `Failed to delete repository ${repo.name}`,
    run: async (onOutput) =>
      // Down gates the row delete; teardown uses downProject directly, never the locked runStackOp.
      withRepoLock(id, async () => {
        const live = await getRepoRowOrThrow(id);
        const repoDir = getRepoDir(id);
        const repoStacks = await db
          .select()
          .from(stacks)
          .where(eq(stacks.repositoryId, id));

        for (const stack of repoStacks) {
          onOutput(`Bringing down ${stack.name}...\n`);
          try {
            const stackRoot = stack.pinnedCommit
              ? await ensurePinnedTreeForStack(
                  {
                    id: repo.id,
                    branch: repo.branch,
                    sshPrivateKey: repo.sshPrivateKey,
                  },
                  stack
                )
              : getStackRootDir(repo.id, null);
            const composePath = getComposePathInDir(
              stackRoot,
              stack.relativePath,
              stack.composeFile
            );
            const loaded = loadCompose(composePath, {
              missing: "empty",
              rootDir: stackRoot,
            });
            if (stack.hostId !== null) {
              await downRemoteStack({
                host: await getHostRow(stack.hostId),
                repoDir: stackRoot,
                trackedFiles: await trackedStackFiles(stack),
                stackId: stack.id,
                projectName: stack.name,
                composePath,
                raw: loaded.raw,
                secrets: loaded.secrets,
                envVars: await resolveStackInterpolationEnv(stack),
                onOutput,
              });
              continue;
            }
            await withStackComposeSnapshot(
              stack.id,
              { composePath, raw: loaded.raw, secrets: loaded.secrets },
              (snapshotPath) =>
                downProject({
                  projectName: stack.name,
                  composePath: snapshotPath,
                  onOutput,
                })
            );
          } catch (e) {
            throw new ActionFailedError(
              `Could not bring down stack ${stack.name} (${errorMessage(e)})`
            );
          }
        }

        db.transaction((tx) => {
          tx.delete(stacks).where(eq(stacks.repositoryId, id)).run();
          tx.delete(repositories).where(eq(repositories.id, id)).run();
        });
        forgetRepoRemote(id);

        const warnings: string[] = [];
        removeStackSecretsDirs(
          repoStacks.map((stack) => stack.id),
          (_stackId, e) => {
            warnings.push(
              `Stack secrets were left on disk: ${errorMessage(e)}`
            );
          }
        );
        await removeRemoteSecretsForStacks(repoStacks, (warning) =>
          warnings.push(warning)
        );
        try {
          rmSync(repoDir, { recursive: true, force: true });
        } catch (e) {
          warnings.push(
            `Repository files were left on disk: ${errorMessage(e)}`
          );
        }
        try {
          await removeRepoPinTrees(id);
        } catch (e) {
          warnings.push(`Pin trees were left on disk: ${errorMessage(e)}`);
        }

        const output =
          `Deleted repository ${live.name} (${repoStacks.length} stack(s) down)\n` +
          warnings.map((w) => `${w}\n`).join("");
        return { output, value: { warnings } };
      }),
  });

  return { success: true, warnings: value.warnings };
}
