import { errorMessage } from "@laber/logging";
import { ActionFailedError } from "../../../libs/errors";
import type { BackupRecipeContext } from "../types";

export async function withStoppedContainers<T>(
  ctx: BackupRecipeContext,
  containers: string[],
  fn: () => Promise<T>
): Promise<T> {
  const stopped: string[] = [];
  let result: T | undefined;
  let failure: unknown;
  try {
    for (const container of containers) {
      ctx.log(`Stopping container ${container}...\n`);
      const wasStopped = await ctx.docker.stop(container);
      if (wasStopped !== false) stopped.push(container);
    }
    result = await fn();
  } catch (error) {
    failure = error;
  } finally {
    for (const container of stopped.reverse()) {
      ctx.log(`Starting container ${container}...\n`);
      try {
        await ctx.docker.start(container);
      } catch (error) {
        if (failure === undefined) {
          failure = new ActionFailedError(
            `Failed to restart container ${container}: ${errorMessage(error)}`
          );
        } else {
          ctx.log(
            `Warning: failed to restart ${container}: ${errorMessage(error)}\n`
          );
        }
      }
    }
  }
  if (failure !== undefined) throw failure;
  return result as T;
}
