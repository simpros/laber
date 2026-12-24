import { db, hosts, stacks, repositories } from "@laber/db";
import { eq } from "drizzle-orm";
import { getComposePathInDir, getRepoDir } from "./config";
import { NotFoundError, ValidationError } from "./errors";
import type { HostRow } from "./ssh-host";
import { withRepoLock } from "./repo-lock";
import { ensurePinnedTreeForStack } from "./stack-pins";

export async function getStackAndRepo(stackName: string) {
  const [row] = await db
    .select({ stack: stacks, host: hosts })
    .from(stacks)
    .leftJoin(hosts, eq(stacks.hostId, hosts.id))
    .where(eq(stacks.name, stackName))
    .limit(1);

  if (!row) throw new NotFoundError("Stack not found");
  const { stack, host } = row;

  const [repo] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, stack.repositoryId))
    .limit(1);

  if (!repo) throw new NotFoundError("Repository not found");

  const repoDir = stack.pinnedCommit
    ? await ensurePinnedTreeForStack(repo, stack)
    : getRepoDir(repo.id);
  const composePath = getComposePathInDir(
    repoDir,
    stack.relativePath,
    stack.composeFile
  );

  return { stack, repo, host, composePath, repoDir };
}

export function assertStackName(name: string): string {
  if (!name) throw new ValidationError("Stack name must not be empty");
  return name;
}

// Re-resolve under lock so a mid-flight sync delete 404s instead of mutating an orphan.
export async function withLockedStack<T>(
  name: string,
  fn: (ctx: {
    stack: Awaited<ReturnType<typeof getStackAndRepo>>["stack"];
    host: HostRow | null;
    composePath: string;
    repoDir: string;
  }) => Promise<T>
): Promise<T> {
  assertStackName(name);
  const { stack: pre } = await getStackAndRepo(name);
  return withRepoLock(pre.repositoryId, async () => {
    const { stack, host, composePath, repoDir } =
      await getStackAndRepo(name);
    return fn({ stack, host, composePath, repoDir });
  });
}
