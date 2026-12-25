import { writeFileSync, unlinkSync, readFileSync, rmdirSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { errorDetails, errorMessage, getLogger } from "@laber/logging";
import {
  downProject,
  readComposeConfig,
  runComposeCommand,
} from "./compose-cli";
import { ensureNetwork, connectTraefikToNetwork } from "./docker-engine";
import { serializeEnvFile } from "./env-file";
import { ActionFailedError, ValidationError } from "./errors";
import { runLoggedAction, type ActionIdentity } from "./logged-action";
import type { SecretDefinition } from "./compose-parse";
import {
  assertManagedSecretTarget,
  ensureManagedSecretDir,
  withStackComposeSnapshot,
  writeFileAtomic,
} from "./stack-secret-files";
import type { HostRow } from "./ssh-host";
import {
  deployRemoteStack,
  refreshRemoteStackImages,
} from "./remote-stack";
import { imageCommands } from "./stack-images";

export { assertValidEnvKey, escapeEnvValue } from "./env-file";

const logger = getLogger("server", "deploy");

type SecretFile = {
  name: string;
  filePath: string;
  value: string;
};

type StagedSecretFile = {
  filePath: string;
  previous: string | null;
};

// Applies the composeBytes snapshot exactly: networks → up → Traefik attach → commit.
type DeployOptions = {
  stackId?: string;
  composePath: string;
  composeBytes: string;
  composeSecrets?: readonly SecretDefinition[];
  commitLive?: boolean;
  envVars: Record<string, string>;
  secretFiles?: SecretFile[];
  networks?: readonly string[];
  attachTraefikTo?: string;
  projectName: string;
  // Set for a stack on an external host: secretFiles then carry remote paths,
  // and local networks and Traefik are left alone.
  remote?: {
    host: HostRow;
    repoDir: string;
    trackedFiles: ReadonlySet<string> | null;
  };
  onOutput?: (chunk: string) => void;
};

export type { DeployOptions };

type PreparedDeploy = {
  deploy: Omit<DeployOptions, "onOutput">;
  commit?: string | null;
  // Omitted to deploy with the images that are already present.
  images?: "pull" | "pull-and-build";
};

function writeEnvFile(envVars: Record<string, string>): string {
  const content = serializeEnvFile(envVars);
  const envPath = join(tmpdir(), `laber-env-${Date.now()}.env`);
  writeFileSync(envPath, content, { encoding: "utf-8", mode: 0o600 });
  return envPath;
}

function removeEnvFile(envPath: string): void {
  try {
    unlinkSync(envPath);
  } catch {
    // Cleanup must not mask the compose error.
  }
}

export async function withEnvFile<T>(
  envVars: Record<string, string>,
  run: (envArgs: string[]) => Promise<T>
): Promise<T> {
  if (Object.keys(envVars).length === 0) return run([]);
  const envPath = writeEnvFile(envVars);
  try {
    return await run(["--env-file", envPath]);
  } finally {
    removeEnvFile(envPath);
  }
}

export async function ensureNetworks(
  networks: readonly string[],
  onOutput?: (chunk: string) => void
): Promise<void> {
  const networkNames = [...new Set(networks)];
  const created = await Promise.all(
    networkNames.map((networkName) => ensureNetwork(networkName))
  );
  networkNames.forEach((networkName, index) => {
    if (created[index]) {
      onOutput?.(`Created network ${networkName}\n`);
    }
  });
}

function stageSecretFiles(
  files: SecretFile[],
  staged: StagedSecretFile[]
): void {
  for (const { filePath } of files) {
    assertManagedSecretTarget(filePath);
  }
  for (const { filePath, value } of files) {
    const target = ensureManagedSecretDir(filePath);
    let previous: string | null;
    try {
      previous = readFileSync(target, "utf-8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      previous = null;
    }
    writeFileAtomic(target, value);
    staged.push({ filePath: target, previous });
  }
}

function rollbackStagedSecretFiles(staged: StagedSecretFile[]): void {
  for (const { filePath, previous } of [...staged].reverse()) {
    try {
      if (previous === null) {
        try {
          unlinkSync(filePath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        try {
          rmdirSync(dirname(filePath));
        } catch {
          // Other staged files may still occupy the directory.
        }
      } else {
        writeFileAtomic(filePath, previous);
      }
    } catch (e) {
      logger.warn(
        "Could not roll back staged secret file {filePath}: {error}",
        { filePath, error: errorDetails(e) }
      );
    }
  }
}

function remoteInput(
  options: DeployOptions,
  remote: NonNullable<DeployOptions["remote"]>
) {
  return {
    ...remote,
    stackId: options.stackId ?? "",
    projectName: options.projectName,
    composePath: options.composePath,
    raw: options.composeBytes,
    secrets: options.composeSecrets ?? [],
    envVars: options.envVars,
    onOutput: options.onOutput,
  };
}

function withDeploySnapshot<T>(
  options: DeployOptions,
  run: (composePath: string) => Promise<T>
): Promise<T> {
  return withStackComposeSnapshot(
    options.stackId ?? "",
    {
      composePath: options.composePath,
      raw: options.composeBytes,
      secrets: options.composeSecrets ?? [],
    },
    run,
    {
      alwaysSnapshot: true,
      managedPaths: new Map(
        options.secretFiles?.map((file) => [file.name, file.filePath])
      ),
    }
  );
}

function refreshStackImages(
  options: DeployOptions,
  { rebuild }: { rebuild: boolean }
): Promise<{ output: string }> {
  const { projectName, remote, onOutput } = options;
  if (remote) {
    return refreshRemoteStackImages(remoteInput(options, remote), {
      rebuild,
    });
  }
  return withDeploySnapshot(options, (composePath) =>
    withEnvFile(options.envVars, async (envArgs) => {
      const config = await readComposeConfig(
        composePath,
        envArgs,
        projectName
      );
      let output = "";
      for (const command of imageCommands(config, {
        projectName,
        rebuild,
      })) {
        const result = await runComposeCommand(
          composePath,
          [...envArgs, ...command],
          projectName,
          onOutput
        );
        output += result.output;
      }
      return { output };
    })
  );
}

export async function deployStack(
  options: DeployOptions
): Promise<{ output: string }> {
  if ((options.composeSecrets?.length ?? 0) > 0 && !options.stackId) {
    throw new ValidationError(
      "Cannot deploy: compose secrets require a stackId"
    );
  }
  if (options.remote) {
    const result = await deployRemoteStack({
      ...remoteInput(options, options.remote),
      secretFiles: options.secretFiles ?? [],
    });
    if (options.commitLive) {
      writeFileSync(options.composePath, options.composeBytes, "utf-8");
    }
    return result;
  }
  const stagedSecretFiles: StagedSecretFile[] = [];
  const secretFiles = options.secretFiles ?? [];
  return withDeploySnapshot(options, async (composePath) => {
    let composeUp = false;
    try {
      if (secretFiles.length > 0) {
        stageSecretFiles(secretFiles, stagedSecretFiles);
      }

      const { output: base } = await withEnvFile(
        options.envVars,
        async (envArgs) => {
          await ensureNetworks(options.networks ?? [], options.onOutput);
          return runComposeCommand(
            composePath,
            [...envArgs, "up", "-d"],
            options.projectName,
            options.onOutput
          );
        }
      );
      composeUp = true;

      let output = base;

      if (options.attachTraefikTo) {
        try {
          await connectTraefikToNetwork(options.attachTraefikTo);
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e);
          const detail = `Could not attach Traefik to network ${options.attachTraefikTo}: ${reason}\n`;
          output += detail;
          options.onOutput?.(detail);
          throw new ActionFailedError(
            `Could not attach Traefik to network ${options.attachTraefikTo}: ${reason}`
          );
        }
      }

      if (options.commitLive) {
        writeFileSync(options.composePath, options.composeBytes, "utf-8");
      }
      return { output };
    } catch (e) {
      if (stagedSecretFiles.length > 0) {
        rollbackStagedSecretFiles(stagedSecretFiles);
      }
      if (composeUp) {
        try {
          await downProject({
            projectName: options.projectName,
            composePath,
            onOutput: options.onOutput,
          });
        } catch (downError) {
          options.onOutput?.(
            `Deploy cleanup (down) also failed: ${errorMessage(downError)}\n`
          );
        }
      }
      throw e;
    }
  });
}

// Order matters: a failing prepare, pull or build leaves every container alone.
export function runLoggedDeploy(options: {
  title: string;
  action: string;
  identity: ActionIdentity;
  failureMessage?: string;
  prepare: (
    onOutput: (chunk: string) => void
  ) => PreparedDeploy | Promise<PreparedDeploy>;
  beforeDeploy?: (onOutput: (chunk: string) => void) => Promise<void>;
}): Promise<{ output: string }> {
  return runLoggedAction({
    title: options.title,
    action: options.action,
    identity: options.identity,
    failureMessage: options.failureMessage,
    run: async (onOutput) => {
      let output = "";
      const record = (chunk: string) => {
        output += chunk;
        onOutput(chunk);
      };
      const { deploy, commit, images } = await options.prepare(record);
      if (commit) record(`Deploying commit ${commit}\n`);
      if (images) {
        const refreshed = await refreshStackImages(
          { ...deploy, onOutput },
          { rebuild: images === "pull-and-build" }
        );
        output += refreshed.output;
      }
      await options.beforeDeploy?.(record);
      const result = await deployStack({ ...deploy, onOutput });
      return { output: output + result.output };
    },
  });
}
