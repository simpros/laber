// Copied to the data dir and run there by the image being installed, so this
// file may import nothing but built-ins.
import {
  appendFileSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";

export type UpdateState = {
  from: string;
  to: string;
  startedAt: number;
  finishedAt?: number;
  status: "pulling" | "restarting" | "succeeded" | "failed";
  helper: string;
  error?: string;
};

export type UpdatePlan = {
  composePath: string;
  project: string;
  service: string;
  to: string;
  envFile: string;
  systemDir: string;
};

export type RunCompose = (
  args: string[],
  onOutput: (chunk: string) => void
) => Promise<number>;

const PINNED_IMAGE_LINE =
  /^(\s+image:\s*)(["']?)ghcr\.io\/simpros\/laber:\d+\.\d+\.\d+\2(\s*|\s+#.*)$/;

const indentOf = (line: string) => line.length - line.trimStart().length;

function isKeyLine(line: string, key: string): boolean {
  const text = line.trimStart();
  return [key, `"${key}"`, `'${key}'`].some(
    (name) =>
      text.startsWith(name) && /^\s*:(\s|$)/.test(text.slice(name.length))
  );
}

// Direct children of the block opened by line `start`.
function childLines(lines: string[], start: number): number[] {
  const parentIndent = indentOf(lines[start]!);
  const children: number[] = [];
  let childIndent: number | undefined;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent <= parentIndent) break;
    childIndent ??= indent;
    if (indent === childIndent) children.push(i);
  }
  return children;
}

// Edits the text instead of re-serializing the YAML, which would drop the
// owner's quotes, comments and layout.
export function rewriteImagePin(
  content: string,
  service: string,
  version: string
): string {
  const lines = content.split("\n");
  const matches = lines
    .flatMap((line, i) =>
      indentOf(line) === 0 && isKeyLine(line, "services") ? [i] : []
    )
    .flatMap((i) => childLines(lines, i))
    .filter((i) => isKeyLine(lines[i]!, service))
    .flatMap((i) => childLines(lines, i))
    .filter((i) => PINNED_IMAGE_LINE.test(lines[i]!));
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one ghcr.io/simpros/laber:<version> image line in service "${service}", found ${matches.length}`
    );
  }
  const index = matches[0]!;
  lines[index] = lines[index]!.replace(
    PINNED_IMAGE_LINE,
    (_line, prefix: string, quote: string, rest: string) =>
      `${prefix}${quote}ghcr.io/simpros/laber:${version}${quote}${rest}`
  );
  return lines.join("\n");
}

export const updateStatePath = (systemDir: string) =>
  join(systemDir, "update-state.json");

export const updateLogPath = (systemDir: string) =>
  join(systemDir, "update.log");

export function writeUpdateState(
  systemDir: string,
  state: UpdateState
): void {
  const path = updateStatePath(systemDir);
  // The server and the helper both use this file; a rename never exposes a
  // half-written one.
  writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

async function runDockerCompose(
  args: string[],
  onOutput: (chunk: string) => void
): Promise<number> {
  const { PATH, HOME } = process.env;
  const proc = Bun.spawn(["docker", "compose", ...args], {
    // Shell variables beat --env-file, so the image's own ENV must stay out.
    env: { PATH, HOME },
    stdout: "pipe",
    stderr: "pipe",
  });
  const forward = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onOutput(decoder.decode(value, { stream: true }));
    }
  };
  await Promise.all([forward(proc.stdout), forward(proc.stderr)]);
  return proc.exited;
}

export async function applyUpdate(
  plan: UpdatePlan,
  runCompose: RunCompose = runDockerCompose
): Promise<boolean> {
  const { composePath, systemDir } = plan;
  const log = (text: string) => {
    process.stdout.write(text);
    appendFileSync(updateLogPath(systemDir), text);
  };
  const compose = async (...command: string[]) => {
    log(`$ docker compose ${command.join(" ")}\n`);
    const exitCode = await runCompose(
      [
        "-f",
        composePath,
        "--project-name",
        plan.project,
        "--env-file",
        plan.envFile,
        ...command,
      ],
      log
    );
    log(`exit code ${exitCode}\n`);
    if (exitCode !== 0) {
      throw new Error(
        `docker compose ${command[0]} failed with exit code ${exitCode}`
      );
    }
  };
  const finish = (result: Pick<UpdateState, "status" | "error">) => {
    const state = JSON.parse(
      readFileSync(updateStatePath(systemDir), "utf-8")
    ) as UpdateState;
    writeUpdateState(systemDir, {
      ...state,
      ...result,
      finishedAt: Date.now(),
    });
  };

  try {
    log(`\n${new Date().toISOString()} Updating laber to ${plan.to}\n`);
    // Compose must accept the file and env before the pin changes.
    await compose("config", "--quiet");
    writeFileSync(
      composePath,
      rewriteImagePin(
        readFileSync(composePath, "utf-8"),
        plan.service,
        plan.to
      )
    );
    // Only this service's variables were checked; reconciling a dependency
    // could recreate it with blank ones.
    await compose("up", "-d", "--no-deps", plan.service);
    finish({ status: "succeeded" });
    return true;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    finish({ status: "failed", error });
    log(`Update failed: ${error}\n`);
    return false;
  } finally {
    // It holds the auth secret.
    rmSync(plan.envFile, { force: true });
  }
}

if (import.meta.main) {
  const plan = JSON.parse(process.argv[2]!) as UpdatePlan;
  process.exit((await applyUpdate(plan)) ? 0 : 1);
}
