import { buildComposeEnv } from "./compose-env";

export type SpawnDockerOptions = {
  signal?: AbortSignal;
  stdin?: Blob | Uint8Array;
  killOnAbort?: boolean;
};

export type SpawnDockerResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export function spawnDockerProcess(
  args: string[],
  options: SpawnDockerOptions = {}
) {
  const { signal, stdin, killOnAbort = true } = options;
  const proc = Bun.spawn(["docker", ...args], {
    env: buildComposeEnv(),
    ...(stdin !== undefined ? { stdin } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  const onAbort = () => {
    if (killOnAbort) proc.kill();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    proc,
    cleanup: () => signal?.removeEventListener("abort", onAbort),
  };
}

export async function spawnDocker(
  args: string[],
  options: SpawnDockerOptions = {}
): Promise<SpawnDockerResult> {
  const { proc, cleanup } = spawnDockerProcess(args, options);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    cleanup();
  }
}
