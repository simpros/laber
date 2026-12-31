import { chmodSync, createWriteStream, rmSync } from "fs";
import { boundOutputText } from "../../libs/bounded-output";
import { spawnDocker, spawnDockerProcess } from "../../libs/docker-cli";
import { ActionFailedError } from "../../libs/errors";
import {
  buildDockerExecArgv,
  buildDockerPutArchiveArgv,
  buildVolumeArchiveArgv,
  buildVolumeRestoreArgv,
  type DockerExecOptions,
} from "./docker-argv";

export type DockerExecResult = { exitCode: number; output: string };

export async function execInContainer(
  options: DockerExecOptions,
  signal?: AbortSignal
): Promise<DockerExecResult> {
  const { exitCode, stdout, stderr } = await spawnDocker(
    buildDockerExecArgv(options),
    { signal }
  );
  return { exitCode, output: boundOutputText(stdout + stderr) };
}

export async function volumeExists(
  volume: string,
  signal?: AbortSignal
): Promise<boolean> {
  const { exitCode } = await spawnDocker(["volume", "inspect", volume], {
    signal,
  });
  return exitCode === 0;
}

export async function captureVolumeArchive(
  options: { volume: string; helperImage: string; destPath: string },
  signal?: AbortSignal
): Promise<void> {
  const { proc, cleanup } = spawnDockerProcess(
    buildVolumeArchiveArgv(options),
    { signal }
  );
  const sink = createWriteStream(options.destPath, { mode: 0o600 });
  sink.on("error", () => {
    // Surfaced through the pending write/end callback; this listener prevents
    // an unhandled stream error event.
  });
  const pump = (async () => {
    const reader = proc.stdout.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await new Promise<void>((resolve, reject) => {
          sink.write(value, (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
      await new Promise<void>((resolve, reject) => {
        sink.end((error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      });
    } catch (error) {
      sink.destroy();
      throw error;
    }
  })();
  let stderr: string;
  let exitCode: number;
  try {
    const result = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
      pump,
    ]);
    stderr = result[0];
    exitCode = result[1];
  } catch (error) {
    proc.kill();
    rmSync(options.destPath, { force: true });
    throw error;
  } finally {
    cleanup();
  }
  if (exitCode !== 0) {
    rmSync(options.destPath, { force: true });
    throw new ActionFailedError(
      `Volume archive failed for ${options.volume}: ${stderr.trim() || `exit ${exitCode}`}`
    );
  }
  chmodSync(options.destPath, 0o600);
}

export async function putContainerArchive(
  options: { container: string; containerPath: string; tarPath: string },
  signal?: AbortSignal
): Promise<void> {
  const parent =
    options.containerPath.slice(
      0,
      options.containerPath.lastIndexOf("/")
    ) || "/";
  const { stdout, stderr, exitCode } = await spawnDocker(
    buildDockerPutArchiveArgv({
      container: options.container,
      destinationPath: parent,
    }),
    { stdin: Bun.file(options.tarPath), signal }
  );
  if (exitCode !== 0) {
    throw new ActionFailedError(
      `Could not restore files into ${options.container}: ${(stderr || stdout).trim() || `exit ${exitCode}`}`
    );
  }
}

export async function restoreVolumeArchive(
  options: { volume: string; helperImage: string; tarPath: string },
  signal?: AbortSignal
): Promise<void> {
  const { stdout, stderr, exitCode } = await spawnDocker(
    buildVolumeRestoreArgv({
      volume: options.volume,
      helperImage: options.helperImage,
    }),
    { stdin: Bun.file(options.tarPath), signal }
  );
  if (exitCode !== 0) {
    throw new ActionFailedError(
      `Could not restore volume ${options.volume}: ${(stderr || stdout).trim() || `exit ${exitCode}`}`
    );
  }
}
