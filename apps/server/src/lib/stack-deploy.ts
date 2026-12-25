import { db, stackEnvVars } from "@laber/db";
import { eq } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import { loadCompose } from "./compose-parse";
import type { ComposeDocument, SecretDefinition } from "./compose-parse";
import { extractNetworkName } from "./compose-services";
import { resolveStackInterpolationEnv } from "./compose-interpolation";
import type { DeployOptions } from "./deploy";
import { runLoggedDeploy } from "./deploy";
import { getHeadSha } from "./git";
import { type getStackAndRepo, withLockedStack } from "./stack-context";
import { pruneUnreferencedPinTrees } from "./stack-pins";
import { ValidationError } from "./errors";
import { remoteSecretPath, trackedStackFiles } from "./remote-stack";
import type { HostRow } from "./ssh-host";
import { managedSecretPathsFor } from "./stack-secret-files";
import {
  migrateStackSecretsForStackSafe,
  secretValuesFor,
} from "./stack-secret-migration";
import { runPreDeployBackups } from "./backups/pre-deploy";

const logger = getLogger("server", "secrets");

type StackRow = Awaited<ReturnType<typeof getStackAndRepo>>["stack"];

export async function resolveStackDeployInputsFor(
  stack: StackRow,
  composePath: string,
  repoDir: string,
  host: HostRow | null = null
): Promise<{
  stackId: string;
  repositoryId: string;
  composeRaw: string;
  loaded: {
    raw: string;
    doc: ComposeDocument;
    secrets: SecretDefinition[];
  };
  secretValues: Map<string, string>;
  deploy: Omit<DeployOptions, "onOutput" | "composeBytes">;
}> {
  const envRows = await db
    .select()
    .from(stackEnvVars)
    .where(eq(stackEnvVars.stackId, stack.id));
  const envVars = await resolveStackInterpolationEnv(stack, envRows);

  const loaded = loadCompose(composePath, {
    missing: "error",
    errorPrefix: "Cannot deploy",
    rootDir: repoDir,
  });
  const { raw, doc, secrets: defs } = loaded;
  const networkName = extractNetworkName(doc);
  const referencedDefs = defs.filter((d) => d.services.length > 0);
  const secretMap = await secretValuesFor(stack.id);
  let secretFiles: { name: string; filePath: string; value: string }[] =
    [];
  if (referencedDefs.length > 0) {
    const missing = referencedDefs
      .filter((d) => (secretMap.get(d.name) ?? "") === "")
      .map((d) => d.name);
    if (missing.length > 0) {
      throw new ValidationError(
        `Cannot deploy: missing values for secret(s): ${missing.join(", ")}`
      );
    }
    secretFiles = managedSecretPathsFor(
      stack.id,
      referencedDefs.map((d) => d.name),
      host
        ? (stackId, name) => remoteSecretPath(host, stackId, name)
        : undefined
    ).map(({ name, filePath }) => ({
      name,
      filePath,
      value: secretMap.get(name)!,
    }));
  }

  return {
    stackId: stack.id,
    repositoryId: stack.repositoryId,
    composeRaw: raw,
    loaded,
    secretValues: secretMap,
    deploy: {
      stackId: stack.id,
      composePath,
      composeSecrets: defs,
      envVars,
      secretFiles,
      networks: networkName ? [networkName] : [],
      attachTraefikTo: networkName,
      projectName: stack.name,
      remote: host
        ? { host, repoDir, trackedFiles: await trackedStackFiles(stack) }
        : undefined,
    },
  };
}

export async function deployStackByName(name: string) {
  return withLockedStack(name, async (ctx) => {
    const { stack, host, composePath, repoDir } = ctx;
    // Taken before the inputs are read, so a sync or a config edit that lands
    // during the deploy still counts as pending afterwards.
    const deployedAt = new Date();
    const deployedCommit =
      stack.pinnedCommit ?? (await getHeadSha(repoDir));
    const { stackId, deploy, composeRaw, loaded, secretValues } =
      await resolveStackDeployInputsFor(stack, composePath, repoDir, host);
    const result = await runLoggedDeploy({
      title: `Deploying ${name}`,
      action: "deploy",
      identity: {
        kind: "stack",
        stackId,
        onSuccess: "deployed",
        deployedPinCommit: stack.pinnedCommit,
        deployedCommit,
        deployedAt,
      },
      failureMessage: `Deploying ${name} failed`,
      commit: deployedCommit,
      beforeDeploy: (onOutput) =>
        runPreDeployBackups({
          stackId,
          stackName: name,
          log: onOutput,
        }),
      deploy: { ...deploy, composeBytes: composeRaw },
    });
    if (!host) {
      await migrateStackSecretsForStackSafe(
        stack,
        repoDir,
        (message) => logger.warn("{warning}", { warning: message }),
        { composePath, loaded, secretValues }
      );
    }
    try {
      await pruneUnreferencedPinTrees(stack.repositoryId, (warning) =>
        logger.warn("{warning}", { warning })
      );
    } catch (e) {
      logger.warn("Could not prune pin trees after deploy: {error}", {
        error: errorMessage(e),
      });
    }
    return result;
  });
}
