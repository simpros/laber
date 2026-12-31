import { existsSync, readdirSync, rmSync } from "fs";
import { join } from "path";
import { eq } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import { db, repositories, stacks } from "@laber/db";
import {
  findComposeFileInDir,
  getPinTreeDir,
  getPinsRoot,
  getRepoDir,
  getRepoPinsDir,
  isStackPresentInRoot,
} from "./config";
import {
  assertCommitSha,
  countCommitsTouchingPath,
  fetchPinnedCommit,
  fetchRecentHistoryBestEffort,
  getCommitInfo,
  listCommitFiles,
  listCommitsTouchingPath,
  materializeCommitTree,
  type CommitInfo,
} from "./git";
import { NotFoundError, InputError } from "./errors";
import { withRepoLock } from "./repo-lock";
import { findStackHost } from "../routes/hosts/service";
import { loadStackWire } from "./stack-state";
import type { StackWire } from "./wire";

const logger = getLogger("server", "pins");

type StackRow = typeof stacks.$inferSelect;
type RepoRow = typeof repositories.$inferSelect;
type PinRepo = Pick<RepoRow, "id" | "branch" | "sshPrivateKey">;

async function findStackAndRepo(
  name: string
): Promise<{ stack: StackRow; repo: RepoRow }> {
  const [stack] = await db
    .select()
    .from(stacks)
    .where(eq(stacks.name, name))
    .limit(1);
  if (!stack) throw new NotFoundError("Stack not found");
  const [repo] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, stack.repositoryId))
    .limit(1);
  if (!repo) throw new NotFoundError("Repository not found");
  return { stack, repo };
}

async function getStackWire(id: string): Promise<StackWire> {
  const [row] = await db
    .select()
    .from(stacks)
    .where(eq(stacks.id, id))
    .limit(1);
  if (!row) throw new NotFoundError("Stack not found");
  return loadStackWire(row, await findStackHost(row.name));
}

export async function ensurePinnedTreeForStack(
  repo: PinRepo,
  stack: StackRow,
  options?: { fetch?: boolean }
): Promise<string> {
  if (!stack.pinnedCommit) {
    throw new Error("Stack is not pinned");
  }
  const sha = assertCommitSha(stack.pinnedCommit);
  const repoDir = getRepoDir(repo.id);
  const target = getPinTreeDir(repo.id, sha);
  if (options?.fetch) {
    await fetchPinnedCommit(
      repoDir,
      sha,
      repo.branch,
      repo.sshPrivateKey ?? undefined
    );
  } else if (!existsSync(target)) {
    await fetchPinnedCommit(
      repoDir,
      sha,
      repo.branch,
      repo.sshPrivateKey ?? undefined
    );
  }
  return materializeCommitTree(repoDir, sha, target);
}

function listTreeFiles(rootDir: string, relative = ""): string[] {
  const dir = relative ? join(rootDir, relative) : rootDir;
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relative ? join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...listTreeFiles(rootDir, rel));
    } else {
      files.push(rel);
    }
  }
  return files;
}

export async function pruneUnreferencedPinTrees(
  repoId: string,
  onWarning?: (message: string) => void
): Promise<string[]> {
  const repoPinsDir = getRepoPinsDir(repoId);
  if (!existsSync(repoPinsDir)) return [];
  const rows = await db
    .select({
      pinnedCommit: stacks.pinnedCommit,
      deployedPinCommit: stacks.deployedPinCommit,
    })
    .from(stacks)
    .where(eq(stacks.repositoryId, repoId));
  const referenced = new Set<string>();
  for (const row of rows) {
    if (row.pinnedCommit) referenced.add(row.pinnedCommit.toLowerCase());
    if (row.deployedPinCommit) {
      referenced.add(row.deployedPinCommit.toLowerCase());
    }
  }
  const repoDir = getRepoDir(repoId);
  const removed: string[] = [];
  for (const entry of readdirSync(repoPinsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    if (referenced.has(entry.name.toLowerCase())) continue;
    const treeDir = join(repoPinsDir, entry.name);
    let untrackedFiles: string[];
    try {
      const tracked = await listCommitFiles(
        repoDir,
        entry.name.toLowerCase()
      );
      if (tracked === null) {
        onWarning?.(
          `Preserved pin tree ${entry.name}: commit tree could not be read`
        );
        continue;
      }
      untrackedFiles = listTreeFiles(treeDir).filter(
        (file) => !tracked.has(file)
      );
    } catch (e) {
      onWarning?.(`Preserved pin tree ${entry.name}: ${errorMessage(e)}`);
      continue;
    }
    if (untrackedFiles.length > 0) {
      const sample = untrackedFiles.slice(0, 3).join(", ");
      const extra =
        untrackedFiles.length > 3
          ? ` and ${untrackedFiles.length - 3} more`
          : "";
      onWarning?.(
        `Preserved pin tree ${entry.name}: contains untracked files (${sample}${extra})`
      );
      continue;
    }
    rmSync(treeDir, {
      recursive: true,
      force: true,
    });
    removed.push(entry.name);
  }
  return removed;
}

export async function removeRepoPinTrees(repoId: string): Promise<void> {
  rmSync(getRepoPinsDir(repoId), { recursive: true, force: true });
}

export async function pruneOrphanPinTrees(): Promise<string[]> {
  const warnings: string[] = [];
  try {
    const root = getPinsRoot();
    if (!existsSync(root)) return warnings;
    const repos = await db
      .select({ id: repositories.id })
      .from(repositories);
    const live = new Set(repos.map((repo) => repo.id));
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!live.has(entry.name)) {
        rmSync(join(root, entry.name), {
          recursive: true,
          force: true,
        });
        continue;
      }
      await pruneUnreferencedPinTrees(entry.name, (warning) =>
        warnings.push(warning)
      );
    }
    return warnings;
  } catch (e) {
    return [
      ...warnings,
      `Orphaned pin trees were left on disk: ${errorMessage(e)}`,
    ];
  }
}

export type PinInfo = {
  commit: string;
  shortSha: string;
  subject: string;
  date: string | null;
  behindBy: number | null;
  presentInMain: boolean;
};

export async function getPinInfo(
  stack: StackRow,
  repo: RepoRow
): Promise<PinInfo | null> {
  if (!stack.pinnedCommit) return null;
  const sha = stack.pinnedCommit.toLowerCase();
  const repoDir = getRepoDir(repo.id);
  const info = await getCommitInfo(repoDir, sha);
  const behindBy = await countCommitsTouchingPath(
    repoDir,
    sha,
    stack.relativePath
  );
  return {
    commit: sha,
    shortSha: sha.slice(0, 7),
    subject: info?.subject ?? "",
    date: info?.date ?? null,
    behindBy,
    presentInMain: isStackPresentInRoot(repoDir, stack.relativePath),
  };
}

export async function setStackPin(
  name: string,
  commit: string | null
): Promise<StackWire> {
  const pre = await findStackAndRepo(name);
  return withRepoLock(pre.repo.id, async () => {
    const { stack, repo } = await findStackAndRepo(name);
    const repoDir = getRepoDir(repo.id);
    const warn = (warning: string) =>
      logger.warn("{warning}", { warning });
    if (commit === null) {
      const composeFile = findComposeFileInDir(
        repoDir,
        stack.relativePath
      );
      // A pinned stack may outlive its path in main; keep the last known
      // compose file so unpinning stays possible and the next sync removes it.
      db.update(stacks)
        .set({
          pinnedCommit: null,
          ...(composeFile === null ? {} : { composeFile }),
          updatedAt: new Date(),
        })
        .where(eq(stacks.id, stack.id))
        .run();
      await pruneUnreferencedPinTrees(repo.id, warn);
      return getStackWire(stack.id);
    }

    const sha = assertCommitSha(commit);
    try {
      await fetchPinnedCommit(
        repoDir,
        sha,
        repo.branch,
        repo.sshPrivateKey ?? undefined
      );
      const pinRoot = await materializeCommitTree(
        repoDir,
        sha,
        getPinTreeDir(repo.id, sha)
      );
      const composeFile = findComposeFileInDir(
        pinRoot,
        stack.relativePath
      );
      if (composeFile === null) {
        throw new InputError(
          `Cannot pin stack ${stack.name}: no compose file at ${stack.relativePath} in commit ${sha}`
        );
      }
      db.update(stacks)
        .set({
          pinnedCommit: sha,
          composeFile,
          updatedAt: new Date(),
        })
        .where(eq(stacks.id, stack.id))
        .run();
    } catch (e) {
      try {
        await pruneUnreferencedPinTrees(repo.id, warn);
      } catch {
        // Cleanup must not mask the pin failure.
      }
      throw e;
    }
    await pruneUnreferencedPinTrees(repo.id, warn);
    return getStackWire(stack.id);
  });
}

export async function listStackCommits(
  name: string,
  limit = 30
): Promise<{ commits: CommitInfo[] }> {
  const { stack, repo } = await findStackAndRepo(name);
  const repoDir = getRepoDir(repo.id);
  await fetchRecentHistoryBestEffort(
    repoDir,
    repo.branch,
    repo.sshPrivateKey ?? undefined,
    30
  );
  return {
    commits: await listCommitsTouchingPath(
      repoDir,
      stack.relativePath,
      limit
    ),
  };
}
