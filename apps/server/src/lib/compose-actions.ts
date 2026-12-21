import { nanoid } from "nanoid";
import { existsSync, rmSync, writeFileSync } from "fs";
import { errorDetails, getLogger } from "@laber/logging";
import { runComposeCommand } from "./compose-cli";
import { downProject } from "./compose-cli";
import { runLoggedAction, type ActionIdentity } from "./logged-action";
import {
  getStackAndRepo,
  assertStackName,
  withLockedStack,
} from "./stack-context";
import { CORE_PROJECT, getCoreComposePath } from "./core-identity";
import { loadCompose } from "./compose-parse";
import {
  getManagedSecretPath,
  rewriteComposeSecretFiles,
} from "./stack-secret-files";
import {
  migrateStackSecretsForStack,
  pruneStaleComposeSnapshots,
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
  ctx: OpCtx & { label: string }
): Promise<{ output: string }> {
  const def = OPS[op];
  return runLoggedAction({
    title: def.title(ctx.label),
    action: def.action,
    identity,
    failureMessage: def.failureMessage(ctx.label),
    run: async (onOutput) =>
      def.run(
        { projectName: ctx.projectName, composePath: ctx.composePath },
        onOutput
      ),
  });
}

function createSecretAwareSnapshot(
  stackId: string,
  composePath: string,
  repoDir: string
): { composePath: string; cleanup: () => void } {
  const { raw, secrets } = loadCompose(composePath, {
    missing: "error",
    rootDir: repoDir,
  });
  const referenced = secrets.filter(
    (secret) => secret.services.length > 0
  );
  if (referenced.length === 0) {
    return { composePath, cleanup: () => {} };
  }
  pruneStaleComposeSnapshots(composePath);
  const rewritten = rewriteComposeSecretFiles(
    raw,
    referenced.map((secret) => {
      const managedPath = getManagedSecretPath(stackId, secret.name);
      return {
        name: secret.name,
        filePath: existsSync(managedPath) ? managedPath : secret.filePath,
      };
    })
  );
  const snapshotPath = `${composePath}.run-${nanoid(8)}.tmp`;
  writeFileSync(snapshotPath, rewritten, "utf-8");
  return {
    composePath: snapshotPath,
    cleanup: () => {
      try {
        rmSync(snapshotPath, { force: true });
      } catch {
        // Cleanup must not mask the compose error.
      }
    },
  };
}

// Stop holds the repo lock (it removes containers the sync probe reads); restart/pull run unlocked and never write status.
export async function runStackOp(
  name: string,
  op: LifecycleOp
): Promise<{ output: string }> {
  assertStackName(name);
  const def = OPS[op];
  if (!def.holdsRepoLock) {
    const { stack, composePath, repoDir } = await getStackAndRepo(name);
    try {
      await migrateStackSecretsForStack(stack, repoDir, (message) =>
        logger.warn("{warning}", { warning: message })
      );
    } catch (e) {
      logger.warn(
        "Could not migrate legacy secrets for {stack}: {error}",
        { stack: stack.name, error: errorDetails(e) }
      );
    }
    const snapshot = createSecretAwareSnapshot(
      stack.id,
      composePath,
      repoDir
    );
    try {
      return await runLifecycleOp(op, def.stackIdentity(stack.id), {
        projectName: stack.name,
        composePath: snapshot.composePath,
        label: stack.name,
      });
    } finally {
      snapshot.cleanup();
    }
  }
  return withLockedStack(name, async ({ stack, composePath }) =>
    runLifecycleOp(op, def.stackIdentity(stack.id), {
      projectName: stack.name,
      composePath,
      label: stack.name,
    })
  );
}

type CoreOp = "stop" | "restart";

export function runCoreOp(op: CoreOp): Promise<{ output: string }> {
  return runLifecycleOp(
    op,
    { kind: "core" },
    {
      projectName: CORE_PROJECT,
      composePath: getCoreComposePath(),
      label: "core services",
    }
  );
}
