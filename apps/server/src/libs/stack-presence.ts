import { errorMessage } from "@laber/logging";
import { ActionFailedError, ConflictError } from "./errors";
import { listHostContainers } from "./host-containers";
import { getHostRow } from "../routes/hosts/service";
import type { HostRow } from "./ssh-host";

// Only the probe below mints one, so removal cannot skip Docker; stacks.status is not part of the gate.
export class RemovableClearance {
  private constructor(
    readonly repoId: string,
    readonly names: readonly string[]
  ) {}

  static async clear(
    repoId: string,
    disappearing: { name: string; hostId: string | null }[]
  ): Promise<RemovableClearance> {
    await Promise.all(
      disappearing.map((stack) => assertStackRemovable(stack))
    );
    return new RemovableClearance(
      repoId,
      disappearing.map((s) => s.name)
    );
  }
}
export async function countProjectContainers(
  projectName: string,
  host: HostRow | null
): Promise<number> {
  const containers = await listHostContainers(host, projectName);
  return containers.filter((c) => c.state === "running").length;
}

export async function assertStackRemovable(stack: {
  name: string;
  hostId: string | null;
}): Promise<void> {
  let running: number;
  try {
    const host =
      stack.hostId === null ? null : await getHostRow(stack.hostId);
    running = await countProjectContainers(stack.name, host);
  } catch (e) {
    throw new ActionFailedError(
      `Cannot sync: cannot verify running containers for stack ${stack.name} (${errorMessage(e)}); refusing to remove it`
    );
  }
  if (running > 0) {
    throw new ConflictError(
      `Cannot sync: stack ${stack.name} still has running containers. Stop it before syncing.`
    );
  }
}
