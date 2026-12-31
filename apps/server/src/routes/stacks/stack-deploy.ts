import { db, stackEnvVars } from "@laber/db";
import { eq } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import { loadCompose } from "../../libs/compose-parse";
import type {
  ComposeDocument,
  SecretDefinition,
} from "../../libs/compose-parse";
import { extractNetworkName } from "../../libs/compose-services";
import { resolveStackInterpolationEnv } from "../../libs/compose-interpolation";
import type { DeployOptions } from "../../libs/deploy";
import { runLoggedDeploy } from "../../libs/deploy";
import { getHeadSha } from "../../libs/git";
import { forgetImageCheck } from "../../libs/image-updates";
import { pullAndReconcile } from "../repositories/service";
import {
  getStackAndRepo,
  withLockedStack,
  type StackContext,
} from "../../libs/stack-context";
import { pruneUnreferencedPinTrees } from "../../libs/stack-pins";
import { NotFoundError, InputError } from "../../libs/errors";
import {
  remoteSecretPath,
  trackedStackFiles,
} from "../../libs/remote-stack";
import type { HostRow } from "../../libs/ssh-host";
import { managedSecretPathsFor } from "../../libs/stack-secret-files";
import {
  migrateStackSecretsForStackSafe,
  secretValuesFor,
} from "../../libs/stack-secret-migration";
import { runPreDeployBackups } from "../backups/pre-deploy";

const logger = getLogger("server", "secrets");

type StackRow = StackContext["stack"];

export async function resolveStackDeployInputsFor(
  stack: StackRow,
  composePath: string,
  repoDir: string,
  host: HostRow | null = null
): Promise<{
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
      throw new InputError(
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

async function prepareStackDeploy(
  ctx: StackContext,
  images: "pull" | "pull-and-build"
) {
  const { stack, host, composePath, repoDir } = ctx;
  // Taken before the inputs are read, so a sync or a config edit that lands
  // during the deploy still counts as pending afterwards.
  const deployedAt = new Date();
  const commit = stack.pinnedCommit ?? (await getHeadSha(repoDir));
  const { deploy, composeRaw, loaded, secretValues } =
    await resolveStackDeployInputsFor(stack, composePath, repoDir, host);
  return {
    ctx,
    commit,
    deployedAt,
    loaded,
    secretValues,
    deploy: { ...deploy, composeBytes: composeRaw },
    images,
  };
}

type PreparedStackDeploy = Awaited<ReturnType<typeof prepareStackDeploy>>;

// Callers hold the repo lock.
async function runStackDeploy(options: {
  stack: StackRow;
  action: "deploy" | "redeploy";
  label: string;
  prepare: (
    onOutput: (chunk: string) => void
  ) => Promise<PreparedStackDeploy>;
}): Promise<{ output: string }> {
  const { id: stackId, name, repositoryId } = options.stack;
  let prepared!: PreparedStackDeploy;
  const result = await runLoggedDeploy({
    title: `${options.label} ${name}`,
    action: options.action,
    identity: {
      kind: "stack",
      stackId,
      onSuccess: "deployed",
      deployed: () => ({
        deployedPinCommit: prepared.ctx.stack.pinnedCommit,
        deployedCommit: prepared.commit,
        deployedAt: prepared.deployedAt,
      }),
    },
    failureMessage: `${options.label} ${name} failed`,
    prepare: async (onOutput) =>
      (prepared = await options.prepare(onOutput)),
    beforeDeploy: (onOutput) =>
      runPreDeployBackups({ stackId, stackName: name, log: onOutput }),
  }).finally(() => forgetImageCheck(stackId));
  const { ctx, loaded, secretValues } = prepared;
  if (!ctx.host) {
    await migrateStackSecretsForStackSafe(
      ctx.stack,
      ctx.repoDir,
      (message) => logger.warn("{warning}", { warning: message }),
      { composePath: ctx.composePath, loaded, secretValues }
    );
  }
  try {
    await pruneUnreferencedPinTrees(repositoryId, (warning) =>
      logger.warn("{warning}", { warning })
    );
  } catch (e) {
    logger.warn("Could not prune pin trees after deploy: {error}", {
      error: errorMessage(e),
    });
  }
  return result;
}

export async function deployStackByName(name: string) {
  return withLockedStack(name, async (ctx) => {
    // Outside the logged action: invalid inputs are rejected without marking
    // the stack as failed.
    const prepared = await prepareStackDeploy(ctx, "pull");
    return runStackDeploy({
      stack: ctx.stack,
      action: "deploy",
      label: "Deploying",
      prepare: async () => prepared,
    });
  });
}

async function syncStackSource(
  { stack, repo }: StackContext,
  onOutput: (chunk: string) => void
): Promise<StackContext> {
  await pullAndReconcile(repo, onOutput);
  try {
    return await getStackAndRepo(stack.name);
  } catch (e) {
    if (!(e instanceof NotFoundError)) throw e;
    throw new NotFoundError(
      `Cannot redeploy: stack ${stack.name} no longer exists in repository ${repo.name}`
    );
  }
}

export async function redeployStackByName(name: string) {
  return withLockedStack(name, (ctx) =>
    runStackDeploy({
      stack: ctx.stack,
      action: "redeploy",
      label: "Redeploying",
      prepare: async (onOutput) =>
        prepareStackDeploy(
          ctx.stack.pinnedCommit
            ? ctx
            : await syncStackSource(ctx, onOutput),
          // up reuses an existing image even when its build context changed.
          "pull-and-build"
        ),
    })
  );
}
