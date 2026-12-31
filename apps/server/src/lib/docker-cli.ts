import { BoundedOutput } from "./bounded-output";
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

async function readBounded(
  stream: ReadableStream<Uint8Array>
): Promise<string> {
  const output = new BoundedOutput();
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) output.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return output.toString();
}

export async function spawnDocker(
  args: string[],
  options: SpawnDockerOptions = {}
): Promise<SpawnDockerResult> {
  const { proc, cleanup } = spawnDockerProcess(args, options);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBounded(proc.stdout),
      readBounded(proc.stderr),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    cleanup();
  }
}
