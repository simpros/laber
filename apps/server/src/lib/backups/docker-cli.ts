import { ActionFailedError } from "../errors";
import { buildComposeEnv } from "../compose-env";
import {
  buildDockerExecArgv,
  buildVolumeArchiveArgv,
  type DockerExecOptions,
} from "./docker-argv";

export type DockerExecResult = { exitCode: number; output: string };

async function spawnDocker(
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

export async function captureVolumeArchive(
  options: { volume: string; helperImage: string },
  signal?: AbortSignal
): Promise<Uint8Array> {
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
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  signal?.removeEventListener("abort", onAbort);
  if (exitCode !== 0) {
    throw new ActionFailedError(
      `Volume archive failed for ${options.volume}: ${stderr.trim() || `exit ${exitCode}`}`
    );
  }
  return new Uint8Array(stdout);
}
