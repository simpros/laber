import { errorMessage, getLogger } from "@laber/logging";
import { runComposeCommand } from "./compose-cli";
import { downProject } from "./compose-cli";
import { runLoggedAction, type ActionIdentity } from "./logged-action";
import {
  getStackAndRepo,
  assertStackName,
  withLockedStack,
} from "./stack-context";
import {
  CORE_PROJECT,
  getCoreComposePath,
  requireCoreComposePath,
} from "./core-identity";
import { loadCompose } from "./compose-parse";
import { resolveStackInterpolationEnv } from "./compose-interpolation";
import {
  downRemoteStack,
  runRemoteStackCompose,
  trackedStackFiles,
} from "./remote-stack";
import { forgetImageCheck } from "./image-updates";
import type { HostRow } from "./ssh-host";
import { withStackComposeSnapshot } from "./stack-secret-files";
import { pruneUnreferencedPinTrees } from "./stack-pins";
import {
  migrateStackSecretsForStackSafe,
  secretValuesFor,
} from "./stack-secret-migration";

const logger = getLogger("server", "secrets");

type LifecycleOp = "stop" | "restart" | "pull";

type OpCtx = {
  projectName: string;
  composePath: string;
};

type OpDef = {
  action: string;
  stackIdentity: (stackId: string) => ActionIdentity;
  holdsRepoLock: boolean;
  title: (label: string) => string;
  failureMessage: (label: string) => string;
  run: (
    ctx: OpCtx,
    onOutput: (chunk: string) => void
  ) => Promise<{
    output: string;
  }>;
};

const OPS: Record<LifecycleOp, OpDef> = {
  stop: {
    action: "stop",
    holdsRepoLock: true,
    stackIdentity: (stackId) => ({
      kind: "stack",
      stackId,
      onSuccess: "stopped",
    }),
    title: (label) => `Stopping ${label}`,
    failureMessage: (label) => `Stopping ${label} failed`,
    run: (ctx, onOutput) =>
      downProject({
        projectName: ctx.projectName,
        composePath: ctx.composePath,
        onOutput,
      }),
  },
  restart: {
    action: "restart",
    holdsRepoLock: false,
    stackIdentity: (stackId) => ({ kind: "stack-log", stackId }),
    title: (label) => `Restarting ${label}`,
    failureMessage: (label) => `Restarting ${label} failed`,
    run: (ctx, onOutput) =>
      runComposeCommand(
        ctx.composePath,
        ["restart"],
        ctx.projectName,
        onOutput
      ),
  },
  pull: {
    action: "pull",
    holdsRepoLock: false,
    stackIdentity: (stackId) => ({ kind: "stack-log", stackId }),
    title: (label) => `Pulling images for ${label}`,
    failureMessage: (label) => `Pulling images for ${label} failed`,
    run: (ctx, onOutput) =>
      runComposeCommand(
        ctx.composePath,
        ["pull"],
        ctx.projectName,
        onOutput
      ),
  },
};

function runLifecycleOp(
  op: LifecycleOp,
  identity: ActionIdentity,
  ctx: OpCtx & { label: string },
  run: OpDef["run"] = OPS[op].run
): Promise<{ output: string }> {
  const def = OPS[op];
  return runLoggedAction({
    title: def.title(ctx.label),
    action: def.action,
    identity,
    failureMessage: def.failureMessage(ctx.label),
    run: async (onOutput) =>
      run(
        { projectName: ctx.projectName, composePath: ctx.composePath },
        onOutput
      ),
  });
}

async function runActionWithSecretSnapshot(
  op: LifecycleOp,
  def: OpDef,
  stack: Awaited<ReturnType<typeof getStackAndRepo>>["stack"],
  composePath: string,
  repoDir: string,
  host: HostRow | null,
  missing: "empty" | "error"
): Promise<{ output: string }> {
  const loaded =
    missing === "empty"
      ? loadCompose(composePath, { missing: "empty", rootDir: repoDir })
      : loadCompose(composePath, { missing: "error", rootDir: repoDir });
  if (host) {
    const envVars = await resolveStackInterpolationEnv(stack);
    const trackedFiles = await trackedStackFiles(stack);
    return runLifecycleOp(
      op,
      def.stackIdentity(stack.id),
      { projectName: stack.name, composePath, label: stack.name },
      (ctx, onOutput) => {
        const input = {
          ...ctx,
          host,
          repoDir,
          trackedFiles,
          stackId: stack.id,
          raw: loaded.raw,
          secrets: loaded.secrets,
          envVars,
          onOutput,
        };
        return op === "stop"
          ? downRemoteStack(input)
          : runRemoteStackCompose(input, [op]);
      }
    );
  }
  const secretValues = await secretValuesFor(stack.id);
  await migrateStackSecretsForStackSafe(
    stack,
    repoDir,
    (message) => logger.warn("{warning}", { warning: message }),
    { composePath, loaded, secretValues }
  );
  return withStackComposeSnapshot(
    stack.id,
    { composePath, raw: loaded.raw, secrets: loaded.secrets },
    (snapshotPath) =>
      runLifecycleOp(op, def.stackIdentity(stack.id), {
        projectName: stack.name,
        composePath: snapshotPath,
        label: stack.name,
      })
  );
}

// Stop holds the repo lock (it removes containers the sync probe reads); restart/pull run unlocked and never write status.
export async function runStackOp(
  name: string,
  op: LifecycleOp
): Promise<{ output: string }> {
  assertStackName(name);
  const def = OPS[op];
  if (!def.holdsRepoLock) {
    const { stack, host, composePath, repoDir } =
      await getStackAndRepo(name);
    try {
      return await runActionWithSecretSnapshot(
        op,
        def,
        stack,
        composePath,
        repoDir,
        host,
        "error"
      );
    } finally {
      // A failed pull may still have fetched some of the images.
      if (op === "pull") forgetImageCheck(stack.id);
    }
  }
  return withLockedStack(name, async (ctx) => {
    const { stack, host, composePath, repoDir } = ctx;
    const result = await runActionWithSecretSnapshot(
      op,
      def,
      stack,
      composePath,
      repoDir,
      host,
      "empty"
    );
    if (op === "stop") {
      try {
        await pruneUnreferencedPinTrees(stack.repositoryId, (warning) =>
          logger.warn("{warning}", { warning })
        );
      } catch (e) {
        logger.warn("Could not prune pin trees after stop: {error}", {
          error: errorMessage(e),
        });
      }
    }
    return result;
  });
}

export async function runCoreOp(
  op: LifecycleOp
): Promise<{ output: string }> {
  return runLifecycleOp(
    op,
    { kind: "core" },
    {
      projectName: CORE_PROJECT,
      composePath:
        op === "pull" ? requireCoreComposePath() : getCoreComposePath(),
      label: "Traefik",
    }
  );
}
