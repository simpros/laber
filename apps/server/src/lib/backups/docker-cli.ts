import { chmodSync, createWriteStream, rmSync } from "fs";
import { ActionFailedError } from "../errors";
import { buildComposeEnv } from "../compose-env";
import {
  buildDockerExecArgv,
  buildDockerPutArchiveArgv,
  buildVolumeArchiveArgv,
  buildVolumeRestoreArgv,
  type DockerExecOptions,
} from "./docker-argv";

export type DockerExecResult = { exitCode: number; output: string };

export async function spawnDocker(
  args: string[],
  signal?: AbortSignal
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["docker", ...args], {
    env: buildComposeEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const onAbort = () => proc.kill();
  if (signal) {
    if (signal.aborted) proc.kill();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  signal?.removeEventListener("abort", onAbort);
  return { exitCode, stdout, stderr };
}

export async function execInContainer(
  options: DockerExecOptions,
  signal?: AbortSignal
): Promise<DockerExecResult> {
  const { exitCode, stdout, stderr } = await spawnDocker(
    buildDockerExecArgv(options),
    signal
  );
  return { exitCode, output: stdout + stderr };
}

export async function volumeExists(
  volume: string,
  signal?: AbortSignal
): Promise<boolean> {
  const { exitCode } = await spawnDocker(
    ["volume", "inspect", volume],
    signal
  );
  return exitCode === 0;
}

export async function captureVolumeArchive(
  options: { volume: string; helperImage: string; destPath: string },
  signal?: AbortSignal
): Promise<void> {
  const proc = Bun.spawn(["docker", ...buildVolumeArchiveArgv(options)], {
    env: buildComposeEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const onAbort = () => proc.kill();
  if (signal) {
    if (signal.aborted) proc.kill();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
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
    signal?.removeEventListener("abort", onAbort);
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
  const proc = Bun.spawn(
    [
      "docker",
      ...buildDockerPutArchiveArgv({
        container: options.container,
        destinationPath: parent,
      }),
    ],
    {
      env: buildComposeEnv(),
      stdin: Bun.file(options.tarPath),
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const onAbort = () => proc.kill();
  if (signal) {
    if (signal.aborted) proc.kill();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new ActionFailedError(
        `Could not restore files into ${options.container}: ${(stderr || stdout).trim() || `exit ${exitCode}`}`
      );
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function restoreVolumeArchive(
  options: { volume: string; helperImage: string; tarPath: string },
  signal?: AbortSignal
): Promise<void> {
  const proc = Bun.spawn(
    [
      "docker",
      ...buildVolumeRestoreArgv({
        volume: options.volume,
        helperImage: options.helperImage,
      }),
    ],
    {
      env: buildComposeEnv(),
      stdin: Bun.file(options.tarPath),
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const onAbort = () => proc.kill();
  if (signal) {
    if (signal.aborted) proc.kill();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new ActionFailedError(
        `Could not restore volume ${options.volume}: ${(stderr || stdout).trim() || `exit ${exitCode}`}`
      );
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
