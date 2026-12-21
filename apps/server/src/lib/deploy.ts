import {
  writeFileSync,
  unlinkSync,
  mkdirSync,
  rmSync,
  openSync,
  closeSync,
} from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { nanoid } from "nanoid";
import { runComposeCommand, downProject } from "./compose-cli";
import { ensureNetwork, connectTraefikToNetwork } from "./docker-engine";
import { ActionFailedError, ValidationError } from "./errors";
import { runLoggedAction, type ActionIdentity } from "./logged-action";

type SecretFile = {
  filePath: string;
  value: string;
};

// Applies the composeBytes snapshot exactly: networks → up → Traefik attach → commit.
type DeployOptions = {
  composePath: string;
  composeBytes: string;
  commitLive?: boolean;
  envVars: Record<string, string>;
  secretFiles?: SecretFile[];
  networks?: readonly string[];
  attachTraefikTo?: string;
  projectName: string;
  onOutput?: (chunk: string) => void;
};

export type { DeployOptions };

export function assertValidEnvKey(key: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new ValidationError(
      `Invalid environment variable key: ${JSON.stringify(key)}`
    );
  }
}

export function escapeEnvValue(value: string): string {
  if (!/[\s#"'\\$]/.test(value)) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\$/g, "$$$$");
  return `"${escaped}"`;
}

function writeEnvFile(envVars: Record<string, string>): string {
  for (const key of Object.keys(envVars)) {
    assertValidEnvKey(key);
  }
  const envPath = join(tmpdir(), `laber-env-${Date.now()}.env`);
  const content = Object.entries(envVars)
    .map(([k, v]) => `${k}=${escapeEnvValue(v)}`)
    .join("\n");
  writeFileSync(envPath, content, { encoding: "utf-8", mode: 0o600 });
  return envPath;
}

function writeSecretFiles(files: SecretFile[], created: string[]): void {
  for (const { filePath, value } of files) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    let fd: number | undefined;
    try {
      fd = openSync(filePath, "wx", 0o600);
      created.push(filePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (fd !== undefined) {
      try {
        writeFileSync(fd, value, "utf-8");
      } finally {
        closeSync(fd);
      }
    } else {
      writeFileSync(filePath, value, { encoding: "utf-8", mode: 0o600 });
    }
  }
}

function removeSecretFiles(filePaths: string[]): void {
  for (const filePath of filePaths) {
    try {
      unlinkSync(filePath);
    } catch {
      // Cleanup must not mask the deploy error.
    }
  }
}

export async function deployStack(
  options: DeployOptions
): Promise<{ output: string }> {
  let envFilePath: string | undefined;
  const createdSecretFiles: string[] = [];
  let composeUp = false;
  let snapshotPath: string | undefined;
  let composePath = options.composePath;
  const secretFiles = options.secretFiles ?? [];
  try {
    snapshotPath = `${options.composePath}.deploy-${nanoid(8)}.tmp`;
    writeFileSync(snapshotPath, options.composeBytes, "utf-8");
    composePath = snapshotPath;

    if (secretFiles.length > 0) {
      writeSecretFiles(secretFiles, createdSecretFiles);
    }

    const envArgs: string[] = [];
    if (Object.keys(options.envVars).length > 0) {
      envFilePath = writeEnvFile(options.envVars);
      envArgs.push("--env-file", envFilePath);
    }

    const networkNames = [...new Set(options.networks ?? [])];
    const created = await Promise.all(
      networkNames.map((networkName) => ensureNetwork(networkName))
    );
    networkNames.forEach((networkName, index) => {
      if (created[index]) {
        options.onOutput?.(`Created network ${networkName}\n`);
      }
    });

    const { output: base } = await runComposeCommand(
      composePath,
      [...envArgs, "up", "-d"],
      options.projectName,
      options.onOutput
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
    if (createdSecretFiles.length > 0) {
      removeSecretFiles(createdSecretFiles);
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
          `Deploy cleanup (down) also failed: ${downError instanceof Error ? downError.message : "unknown error"}\n`
        );
      }
    }
    throw e;
  } finally {
    if (envFilePath) {
      try {
        unlinkSync(envFilePath);
      } catch {
        // Cleanup must not mask the deploy error.
      }
    }
    if (snapshotPath) {
      try {
        rmSync(snapshotPath, { force: true });
      } catch {
        // Cleanup must not mask the deploy error.
      }
    }
  }
}

export function runLoggedDeploy(options: {
  title: string;
  action: string;
  identity: ActionIdentity;
  failureMessage?: string;
  deploy: Omit<DeployOptions, "onOutput">;
}): Promise<{ output: string }> {
  return runLoggedAction({
    title: options.title,
    action: options.action,
    identity: options.identity,
    failureMessage: options.failureMessage,
    run: async (onOutput) => {
      const result = await deployStack({ ...options.deploy, onOutput });
      return { output: result.output };
    },
  });
}
