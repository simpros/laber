import { errorMessage, getLogger } from "@laber/logging";
import type { repositories } from "@laber/db";
import { getRepoDir } from "./config";
import { countCommits, fetchOriginCommit, getHeadSha } from "./git";
import type { RepositoryRemoteWire } from "./wire";

const logger = getLogger("server", "repo-remote");

const CACHE_TTL_MS = 3 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

type RemoteRepo = Pick<
  typeof repositories.$inferSelect,
  "id" | "branch" | "sshPrivateKey"
>;

type RemoteCheck = {
  originCommit: string | null;
  checkedAt: Date | null;
  // Failures count as attempts too, so an unreachable remote does not hold up
  // every page load until the timeout.
  attemptedAt: number;
};

const checks = new Map<string, RemoteCheck>();
const pending = new Map<string, Promise<void>>();
const invalidatedInFlight = new Set<string>();

function isFresh(repoId: string): boolean {
  const check = checks.get(repoId);
  return (
    check !== undefined && Date.now() - check.attemptedAt < CACHE_TTL_MS
  );
}

async function checkOrigin(repo: RemoteRepo): Promise<void> {
  let result = checks.get(repo.id) ?? {
    originCommit: null,
    checkedAt: null,
    attemptedAt: 0,
  };
  try {
    const originCommit = await fetchOriginCommit(
      getRepoDir(repo.id),
      repo.branch,
      repo.sshPrivateKey ?? undefined,
      FETCH_TIMEOUT_MS
    );
    result = { ...result, originCommit, checkedAt: new Date() };
  } catch (e) {
    logger.warn("Origin check failed for repository {id}: {error}", {
      id: repo.id,
      error: errorMessage(e),
    });
  }
  const invalidated = invalidatedInFlight.delete(repo.id);
  checks.set(repo.id, {
    ...result,
    attemptedAt: invalidated ? 0 : Date.now(),
  });
}

async function refreshIfStale(repo: RemoteRepo): Promise<void> {
  // Loops when a sync invalidates the check that was in flight.
  while (!isFresh(repo.id)) {
    let check = pending.get(repo.id);
    if (!check) {
      check = checkOrigin(repo).finally(() => pending.delete(repo.id));
      pending.set(repo.id, check);
    }
    await check;
  }
}

export function invalidateRepoRemote(repoId: string): void {
  if (pending.has(repoId)) invalidatedInFlight.add(repoId);
  const check = checks.get(repoId);
  if (check) checks.set(repoId, { ...check, attemptedAt: 0 });
}

export function forgetRepoRemote(repoId: string): void {
  checks.delete(repoId);
}

export async function getRepoRemote(
  repo: RemoteRepo,
  options: { refresh: boolean }
): Promise<RepositoryRemoteWire> {
  if (options.refresh) await refreshIfStale(repo);
  const check = checks.get(repo.id);
  const originCommit = check?.originCommit ?? null;
  const repoDir = getRepoDir(repo.id);
  const headCommit = await getHeadSha(repoDir);
  return {
    headCommit,
    originCommit,
    // Counted on read, so it follows a HEAD that moved since the fetch.
    behindOrigin:
      headCommit && originCommit
        ? await countCommits(repoDir, `${headCommit}..${originCommit}`)
        : null,
    checkedAt: check?.checkedAt?.toISOString() ?? null,
  };
}
