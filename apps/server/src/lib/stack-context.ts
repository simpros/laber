import { db, stacks, repositories } from "@laber/db";
import { eq } from "drizzle-orm";
import { getComposePath, getRepoDir } from "./config";
import { NotFoundError, ValidationError } from "./errors";
import { confineComposePath } from "./path-confinement";
import { withRepoLock } from "./repo-lock";

export async function getStackAndRepo(stackName: string) {
  const [stack] = await db
    .select()
    .from(stacks)
    .where(eq(stacks.name, stackName))
    .limit(1);

  if (!stack) throw new NotFoundError("Stack not found");

  const [repo] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, stack.repositoryId))
    .limit(1);

  if (!repo) throw new NotFoundError("Repository not found");

  const repoDir = getRepoDir(repo.id);
  const composePath = confineComposePath(
    getComposePath(repo.id, stack.relativePath, stack.composeFile),
    repoDir
  );

  return { stack, repo, composePath, repoDir };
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
    composePath: string;
    repoDir: string;
  }) => Promise<T>
): Promise<T> {
  assertStackName(name);
  const { stack: pre } = await getStackAndRepo(name);
  return withRepoLock(pre.repositoryId, async () => {
    const { stack, composePath, repoDir } = await getStackAndRepo(name);
    return fn({ stack, composePath, repoDir });
  });
}
