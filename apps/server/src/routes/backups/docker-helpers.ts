import { rmSync } from "fs";
import { join } from "path";
import {
  getContainerArchive,
  startContainer,
  stopContainer,
} from "../../libs/docker-engine";
import {
  captureVolumeArchive,
  execInContainer,
  putContainerArchive,
  restoreVolumeArchive,
  volumeExists,
} from "./docker-cli";
import { writeFileAtomic } from "./fs";
import type { BackupDockerHelpers } from "./types";

export function isDockerNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    (error as { statusCode?: unknown }).statusCode === 404
  );
}

export function createDockerHelpers(options: {
  workDir: string;
  signal: AbortSignal;
}): {
  docker: BackupDockerHelpers;
  hasStoppedContainers: () => boolean;
} {
  const { workDir, signal } = options;
  const stoppedStatePath = join(workDir, "stopped-containers.json");
  let stoppedContainers: string[] = [];
  const persistStopped = () => {
    if (stoppedContainers.length === 0) {
      rmSync(stoppedStatePath, { force: true });
      return;
    }
    writeFileAtomic(stoppedStatePath, JSON.stringify(stoppedContainers));
  };
  const removeStopped = (container: string) => {
    stoppedContainers = stoppedContainers.filter(
      (candidate) => candidate !== container
    );
    persistStopped();
  };
  const docker: BackupDockerHelpers = {
    getArchive: (container, containerPath, destPath) =>
      getContainerArchive({
        container,
        path: containerPath,
        destPath,
      }),
    exec: (container, argv, user) =>
      execInContainer({ container, argv, user }, signal),
    volumeExists: (volume) => volumeExists(volume, signal),
    captureVolume: (volume, helperImage, destPath) =>
      captureVolumeArchive({ volume, helperImage, destPath }, signal),
    putArchive: (container, containerPath, tarPath) =>
      putContainerArchive({ container, containerPath, tarPath }, signal),
    restoreVolume: (volume, helperImage, tarPath) =>
      restoreVolumeArchive({ volume, helperImage, tarPath }, signal),
    stop: async (container) => {
      if (!stoppedContainers.includes(container)) {
        // Persist the intent before stopping so a crash during the stop
        // grace period still leaves a record to restart this container.
        stoppedContainers.push(container);
        persistStopped();
      }
      let stopped: boolean;
      try {
        stopped = (await stopContainer(container)) !== false;
      } catch (error) {
        if (isDockerNotFound(error)) removeStopped(container);
        throw error;
      }
      if (!stopped) {
        removeStopped(container);
        return false;
      }
      return true;
    },
    start: async (container) => {
      if (!stoppedContainers.includes(container)) return;
      try {
        await startContainer(container);
      } catch (error) {
        if (isDockerNotFound(error)) removeStopped(container);
        throw error;
      }
      removeStopped(container);
    },
  };
  return {
    docker,
    hasStoppedContainers: () => stoppedContainers.length > 0,
  };
}
