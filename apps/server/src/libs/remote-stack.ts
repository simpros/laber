import {
  existsSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from "fs";
import { basename, dirname, join, relative, resolve } from "path";
import { nanoid } from "nanoid";
import type { stacks } from "@laber/db";
import { errorMessage, getLogger } from "@laber/logging";
import {
  tarChunks,
  type ArchiveEntryInput,
} from "../routes/backups/archive";
import type { SecretDefinition } from "./compose-parse";
import { getRepoDir } from "./config";
import { serializeEnvFile } from "./env-file";
import { ActionFailedError } from "./errors";
import { listCommitFiles } from "./git";
import { isWithin } from "./path-confinement";
import {
  readRemoteComposeConfig,
  removeRemoteProjectContainers,
  runRemoteCompose,
} from "./remote-docker";
import {
  remoteCommand,
  remotePath,
  remoteScript,
  runSshOrThrow,
  shellQuote,
  type HostRow,
} from "./ssh-host";
import { imageCommands } from "./stack-images";
import {
  managedSecretPathsFor,
  rewriteComposeSecretFiles,
  safeSegment,
  secretFileName,
} from "./stack-secret-files";
import { listTrackedFiles } from "./stack-secret-migration";

const logger = getLogger("server", "remote-stack");

const SKIPPED_NAMES = new Set([".git", "node_modules"]);

type OnOutput = (chunk: string) => void;

type RemoteStackInput = {
  host: HostRow;
  repoDir: string;
  trackedFiles: ReadonlySet<string> | null;
  stackId: string;
  projectName: string;
  composePath: string;
  raw: string;
  secrets: readonly SecretDefinition[];
  envVars: Record<string, string>;
  onOutput?: OnOutput;
};

type RemoteComposeTarget = {
  remoteComposePath: string;
  envFile?: string;
};

function remoteStackSecretsDir(host: HostRow, stackId: string): string {
  return remotePath(host, "secrets", safeSegment(stackId, "stack id"));
}

export function remoteSecretPath(
  host: HostRow,
  stackId: string,
  name: string
): string {
  return join(remoteStackSecretsDir(host, stackId), secretFileName(name));
}

// Untracked files next to a stack are service data from a time it ran locally;
// copying them would overwrite the live data on the remote host. Null means the
// source is not a git checkout, so every file counts.
export async function trackedStackFiles(
  stack: Pick<
    typeof stacks.$inferSelect,
    "name" | "repositoryId" | "pinnedCommit"
  >
): Promise<ReadonlySet<string> | null> {
  const repoDir = getRepoDir(stack.repositoryId);
  if (!existsSync(join(repoDir, ".git"))) return null;
  const tracked = stack.pinnedCommit
    ? await listCommitFiles(repoDir, stack.pinnedCommit)
    : await listTrackedFiles(repoDir);
  if (!tracked) {
    throw new ActionFailedError(
      `Could not list the repository files of stack ${stack.name}`
    );
  }
  return tracked;
}

function withParentDirs(files: ReadonlySet<string>): Set<string> {
  const paths = new Set(files);
  for (const file of files) {
    let dir = dirname(file);
    while (dir !== "." && !paths.has(dir)) {
      paths.add(dir);
      dir = dirname(dir);
    }
  }
  return paths;
}

function resolveLink(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function* stackSourceEntries(options: {
  stackDir: string;
  repoDir: string;
  trackedFiles: ReadonlySet<string> | null;
  excluded: ReadonlySet<string>;
  onSkip: (path: string) => void;
}): Generator<ArchiveEntryInput> {
  const realStackDir = realpathSync(options.stackDir);
  const realRepoDir = realpathSync(options.repoDir);
  const included =
    options.trackedFiles && withParentDirs(options.trackedFiles);

  function* symlinkEntry(
    path: string,
    name: string
  ): Generator<ArchiveEntryInput> {
    const real = resolveLink(path);
    if (real !== null && isWithin(realStackDir, real)) {
      yield {
        name,
        linkTarget: relative(realpathSync(dirname(path)), real) || ".",
      };
      return;
    }
    // A link that leaves the stack directory would dangle remotely, or let a
    // later upload write through it; ship the shared repository file instead.
    if (real !== null && isWithin(realRepoDir, real)) {
      const stats = statSync(real);
      const inGitDir =
        relative(realRepoDir, real).split("/")[0] === ".git";
      if (stats.isFile() && !inGitDir) {
        yield { name, path: real, mode: stats.mode & 0o777 };
        return;
      }
    }
    options.onSkip(name);
  }

  function* walk(dir: string): Generator<ArchiveEntryInput> {
    const entries: Dirent[] = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIPPED_NAMES.has(entry.name) || entry.name.endsWith(".tmp")) {
        continue;
      }
      const path = join(dir, entry.name);
      if (options.excluded.has(path)) continue;
      if (included && !included.has(relative(options.repoDir, path))) {
        continue;
      }
      const name = relative(options.stackDir, path);
      if (entry.isDirectory()) {
        yield* walk(path);
      } else if (entry.isSymbolicLink()) {
        yield* symlinkEntry(path, name);
      } else if (entry.isFile()) {
        yield { name, path, mode: statSync(path).mode & 0o777 };
      }
    }
  }

  yield* walk(options.stackDir);
}

async function uploadStackSource(
  input: RemoteStackInput,
  remoteStackDir: string,
  snapshotName: string
): Promise<void> {
  const { host, composePath, onOutput } = input;
  const stackDir = resolve(dirname(composePath));
  const referenced = input.secrets.filter((s) => s.services.length > 0);
  const bytes = rewriteComposeSecretFiles(
    input.raw,
    managedSecretPathsFor(
      input.stackId,
      referenced.map((s) => s.name),
      (stackId, name) => remoteSecretPath(host, stackId, name)
    )
  );
  const excluded = new Set(referenced.map((s) => resolve(s.filePath)));
  excluded.delete(resolve(composePath));

  function* entries(): Generator<ArchiveEntryInput> {
    yield* stackSourceEntries({
      stackDir,
      repoDir: resolve(input.repoDir),
      trackedFiles: input.trackedFiles,
      excluded,
      onSkip: (path) =>
        onOutput?.(
          `Warning: not copying symlink ${path}: it points outside the repository or at a directory outside the stack\n`
        ),
    });
    yield {
      name: snapshotName,
      bytes: new TextEncoder().encode(bytes),
      mode: 0o600,
    };
  }

  let sourceError: unknown;
  const chunks = tarChunks(entries());
  const stdin = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) {
        // Closing early ends the remote tar; the read error is rethrown below.
        sourceError = new ActionFailedError(
          `Could not read stack files: ${errorMessage(e)}`
        );
        controller.close();
      }
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
  const dir = shellQuote(remoteStackDir);
  // tar replaces files but deletes nothing: relative bind mounts keep service
  // data in this directory.
  const upload = runSshOrThrow(
    host,
    "copy stack files",
    remoteScript(`mkdir -p ${dir} && tar -x -o -f - -C ${dir}`),
    { stdin }
  );
  try {
    await upload;
  } catch (e) {
    throw sourceError ?? e;
  }
  if (sourceError) throw sourceError;
}

async function uploadEnvFile(
  host: HostRow,
  envFile: string,
  envVars: Record<string, string>
): Promise<void> {
  const file = shellQuote(envFile);
  await runSshOrThrow(
    host,
    "write the environment file",
    remoteScript(
      `mkdir -p ${shellQuote(dirname(envFile))} && umask 077 && cat > ${file} && chmod 600 ${file}`
    ),
    { stdin: new TextEncoder().encode(serializeEnvFile(envVars)) }
  );
}

async function withStagedStack<T>(
  input: RemoteStackInput,
  fn: (target: RemoteComposeTarget) => Promise<T>
): Promise<T> {
  const { host } = input;
  const remoteStackDir = remotePath(
    host,
    "stacks",
    safeSegment(input.projectName, "stack name")
  );
  const id = nanoid(8);
  const snapshotName = `${basename(input.composePath)}.run-${id}.tmp`;
  const remoteComposePath = join(remoteStackDir, snapshotName);
  const envFile =
    Object.keys(input.envVars).length > 0
      ? remotePath(host, `.env-${id}.tmp`)
      : undefined;
  try {
    input.onOutput?.(`Copying stack files to host ${host.name}...\n`);
    await uploadStackSource(input, remoteStackDir, snapshotName);
    if (envFile) await uploadEnvFile(host, envFile, input.envVars);
    return await fn({ remoteComposePath, envFile });
  } finally {
    try {
      await runSshOrThrow(
        host,
        "remove temporary files",
        remoteCommand([
          "rm",
          "-f",
          remoteComposePath,
          ...(envFile ? [envFile] : []),
        ])
      );
    } catch (e) {
      const message = `Temporary files may remain under ${host.remoteRoot}: ${errorMessage(e)}`;
      logger.warn("{warning}", { warning: message });
      input.onOutput?.(`Warning: ${message}\n`);
    }
  }
}

type RemoteSecretFile = { name: string; filePath: string; value: string };

// Each target gets a sibling backup (".old") or a creation marker (".new"), so
// a rollback stays correct when the connection drops halfway through a write.
function secretStager(
  host: HostRow,
  stackId: string,
  files: readonly RemoteSecretFile[]
) {
  const id = nanoid(8);
  const dir = remoteStackSecretsDir(host, stackId);
  const targets = files.map((file) => {
    const target = remotePath(
      host,
      relative(host.remoteRoot, file.filePath)
    );
    const sibling = (kind: string) =>
      shellQuote(`${target}.${id}.${kind}`);
    return {
      file,
      target: shellQuote(target),
      part: sibling("part"),
      previous: sibling("old"),
      created: sibling("new"),
    };
  });
  const attempted: typeof targets = [];

  return {
    async stage(): Promise<void> {
      const root = shellQuote(remotePath(host, "secrets"));
      const quotedDir = shellQuote(dir);
      for (const entry of targets) {
        attempted.push(entry);
        const { file, target, part, previous, created } = entry;
        await runSshOrThrow(
          host,
          `write secret ${file.name}`,
          remoteScript(
            [
              `mkdir -p ${quotedDir}`,
              `chmod 700 ${root} ${quotedDir}`,
              "umask 077",
              `cat > ${part}`,
              // Non-root service users read the bind-mounted file; the 0700
              // directories keep it private on the host.
              `chmod 644 ${part}`,
              `if [ -e ${target} ]; then ln ${target} ${previous}; else : > ${created}; fi`,
              `mv -f ${part} ${target}`,
            ].join(" && ")
          ),
          { stdin: new TextEncoder().encode(file.value) }
        );
      }
    },
    async rollback(): Promise<void> {
      if (attempted.length === 0) return;
      const steps = [...attempted]
        .reverse()
        .map(
          ({ target, part, previous, created }) =>
            `if [ -e ${previous} ]; then mv -f ${previous} ${target} || failed=1; elif [ -e ${created} ]; then rm -f ${target} || failed=1; fi; rm -f ${part} ${previous} ${created}`
        );
      await runSshOrThrow(
        host,
        "roll back secret files",
        remoteScript(
          `failed=0; ${steps.join("; ")}; rmdir ${shellQuote(dir)} 2>/dev/null; [ "$failed" = 0 ]`
        )
      );
    },
    async commit(): Promise<void> {
      if (attempted.length === 0) return;
      await runSshOrThrow(
        host,
        "remove previous secret files",
        `rm -f ${attempted.flatMap((e) => [e.previous, e.created]).join(" ")}`
      );
    },
  };
}

export async function deployRemoteStack(
  input: RemoteStackInput & { secretFiles: readonly RemoteSecretFile[] }
): Promise<{ output: string }> {
  const { host, projectName, onOutput } = input;
  return withStagedStack(input, async (target) => {
    const secrets = secretStager(host, input.stackId, input.secretFiles);
    let upAttempted = false;
    let result: { output: string };
    try {
      await secrets.stage();
      upAttempted = true;
      result = await runRemoteCompose(
        host,
        { ...target, projectName, command: ["up", "-d"] },
        onOutput
      );
    } catch (e) {
      try {
        await secrets.rollback();
      } catch (rollbackError) {
        onOutput?.(
          `Secret rollback also failed: ${errorMessage(rollbackError)}\n`
        );
      }
      if (upAttempted) {
        try {
          await runRemoteCompose(
            host,
            { ...target, projectName, command: ["down"] },
            onOutput
          );
        } catch (downError) {
          onOutput?.(
            `Deploy cleanup (down) also failed: ${errorMessage(downError)}\n`
          );
        }
      }
      throw e;
    }
    try {
      await secrets.commit();
    } catch (e) {
      onOutput?.(`Warning: ${errorMessage(e)}\n`);
    }
    return result;
  });
}

export function runRemoteStackCompose(
  input: RemoteStackInput,
  command: string[]
): Promise<{ output: string }> {
  return withStagedStack(input, (target) =>
    runRemoteCompose(
      input.host,
      { ...target, projectName: input.projectName, command },
      input.onOutput
    )
  );
}

export function refreshRemoteStackImages(
  input: RemoteStackInput,
  options: { rebuild: boolean }
): Promise<{ output: string }> {
  const { host, projectName, onOutput } = input;
  return withStagedStack(input, async (target) => {
    const project = { ...target, projectName };
    const config = await readRemoteComposeConfig(host, project);
    let output = "";
    for (const command of imageCommands(config, {
      projectName,
      ...options,
    })) {
      const result = await runRemoteCompose(
        host,
        { ...project, command },
        onOutput
      );
      output += result.output;
    }
    return { output };
  });
}

// An empty compose source means the repository no longer has the file.
export function downRemoteStack(
  input: RemoteStackInput
): Promise<{ output: string }> {
  return input.raw === ""
    ? removeRemoteProjectContainers(
        input.host,
        input.projectName,
        input.onOutput
      )
    : runRemoteStackCompose(input, ["down"]);
}

export async function removeRemoteStackSecrets(
  host: HostRow,
  stackId: string
): Promise<void> {
  await runSshOrThrow(
    host,
    "remove managed secrets",
    remoteCommand(["rm", "-rf", remoteStackSecretsDir(host, stackId)]),
    { timeoutMs: 30_000 }
  );
}
