import { db, stackEnvVars } from "@laber/db";
import { eq } from "drizzle-orm";
import { errorDetails, getLogger } from "@laber/logging";
import { loadCompose } from "./compose-parse";
import { extractNetworkName } from "./compose-services";
import type { DeployOptions } from "./deploy";
import { runLoggedDeploy } from "./deploy";
import { type getStackAndRepo, withLockedStack } from "./stack-context";
import { ValidationError } from "./errors";
import { managedSecretPathsFor } from "./stack-secret-files";
import {
  migrateStackSecretsForStack,
  secretValuesFor,
} from "./stack-secret-migration";

const logger = getLogger("server", "secrets");

type StackRow = Awaited<ReturnType<typeof getStackAndRepo>>["stack"];

export async function resolveStackDeployInputsFor(
  stack: StackRow,
  composePath: string,
  repoDir: string
): Promise<{
  stackId: string;
  repositoryId: string;
  composeRaw: string;
  deploy: Omit<DeployOptions, "onOutput" | "composeBytes">;
}> {
  const envVars = await db
    .select()
    .from(stackEnvVars)
    .where(eq(stackEnvVars.stackId, stack.id));

  const envMap: Record<string, string> = {};
  for (const ev of envVars) envMap[ev.key] = ev.value;

  const {
    raw,
    doc,
    secrets: defs,
  } = loadCompose(composePath, {
    missing: "error",
    errorPrefix: "Cannot deploy",
    rootDir: repoDir,
  });
  const networkName = extractNetworkName(doc);
  const referencedDefs = defs.filter((d) => d.services.length > 0);
  let secretFiles: { name: string; filePath: string; value: string }[] =
    [];
  if (referencedDefs.length > 0) {
    const secretMap = await secretValuesFor(stack.id);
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
      referencedDefs.map((d) => d.name)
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
    deploy: {
      composePath,
      envVars: envMap,
      secretFiles,
      networks: networkName ? [networkName] : [],
      attachTraefikTo: networkName,
      projectName: stack.name,
    },
  };
}

export async function deployStackByName(name: string) {
  return withLockedStack(name, async ({ stack, composePath, repoDir }) => {
    const { stackId, deploy, composeRaw } =
      await resolveStackDeployInputsFor(stack, composePath, repoDir);
    const result = await runLoggedDeploy({
      title: `Deploying ${name}`,
      action: "deploy",
      identity: { kind: "stack", stackId, onSuccess: "deployed" },
      failureMessage: `Deploying ${name} failed`,
      deploy: { ...deploy, composeBytes: composeRaw },
    });
    try {
      await migrateStackSecretsForStack(stack, repoDir, (message) =>
        logger.warn("{warning}", { warning: message })
      );
    } catch (e) {
      logger.warn(
        "Could not clean up legacy secrets for {stack}: {error}",
        { stack: stack.name, error: errorDetails(e) }
      );
    }
    return result;
  });
}
