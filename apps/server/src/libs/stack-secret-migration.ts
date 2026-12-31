import { existsSync, unlinkSync } from "fs";
import { relative, resolve } from "path";
import { db, stacks, stackSecrets } from "@laber/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  getComposePathInDir,
  getRepoDir,
  getStackRootDir,
} from "./config";
import { errorDetails, errorMessage } from "@laber/logging";
import { loadCompose } from "./compose-parse";
import type { ComposeDocument, SecretDefinition } from "./compose-parse";
import { buildGitEnv } from "./compose-env";
import { isWithin } from "./path-confinement";
import {
  getManagedSecretPath,
  writeManagedSecretFile,
} from "./stack-secret-files";

type StackIdentity = Pick<
  typeof stacks.$inferSelect,
  "id" | "name" | "repositoryId" | "relativePath" | "composeFile"
>;

type WarningSink = (message: string) => void;

export type LoadedStackCompose = {
  raw: string;
  doc: ComposeDocument | null;
  secrets: SecretDefinition[];
};

type TrackedFiles = ReadonlySet<string> | null;
type TrackedFilesLoader = () => Promise<TrackedFiles>;

export async function listTrackedFiles(
  repoDir: string
): Promise<TrackedFiles> {
  try {
    const proc = Bun.spawn(["git", "-C", repoDir, "ls-files", "-z"], {
      env: buildGitEnv(),
      stdout: "pipe",
      stderr: "ignore",
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) return null;
    return new Set(stdout.split("\0").filter((path) => path !== ""));
  } catch {
    return null;
  }
}

function createTrackedFilesLoader(repoDir: string): TrackedFilesLoader {
  let cached: Promise<TrackedFiles> | undefined;
  return () => (cached ??= listTrackedFiles(repoDir));
}

export function migrationWarning(
  stackName: string,
  error: unknown
): string {
  return `Could not migrate legacy secrets for stack ${stackName}: ${errorDetails(error)}`;
}

export async function migrateStackSecretFiles(options: {
  stackId: string;
  composePath: string;
  repoDir: string;
  loaded: LoadedStackCompose;
  secretValues: ReadonlyMap<string, string>;
  onWarning?: WarningSink;
  getTrackedFiles?: TrackedFilesLoader;
}): Promise<void> {
  if (!options.loaded.doc) return;
  const composePath = resolve(options.composePath);
  const repoDir = resolve(options.repoDir);
  const getTrackedFiles =
    options.getTrackedFiles ?? createTrackedFilesLoader(options.repoDir);
  for (const secret of options.loaded.secrets) {
    const managedPath = getManagedSecretPath(options.stackId, secret.name);
    const storedValue = options.secretValues.get(secret.name) ?? "";
    const managedExists = existsSync(managedPath);
    if (
      secret.services.length > 0 &&
      !managedExists &&
      storedValue !== ""
    ) {
      writeManagedSecretFile(managedPath, storedValue);
    }
    const legacyPath = resolve(secret.filePath);
    if (
      legacyPath === resolve(managedPath) ||
      legacyPath === composePath
    ) {
      continue;
    }
    if (
      !(managedExists || storedValue !== "") ||
      !isWithin(repoDir, legacyPath)
    ) {
      continue;
    }
    const tracked = await getTrackedFiles();
    if (!tracked || tracked.has(relative(repoDir, legacyPath))) continue;
    try {
      unlinkSync(legacyPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        options.onWarning?.(
          `Could not remove legacy secret file "${legacyPath}" for stack ${options.stackId}: ${errorMessage(e)}`
        );
      }
    }
  }
}

export async function secretValuesFor(
  stackId: string
): Promise<Map<string, string>> {
  const rows = await db
    .select({ name: stackSecrets.name, value: stackSecrets.value })
    .from(stackSecrets)
    .where(eq(stackSecrets.stackId, stackId));
  return new Map(rows.map((row) => [row.name, row.value]));
}

async function secretValuesForStacks(
  stackIds: readonly string[]
): Promise<Map<string, Map<string, string>>> {
  const byStack = new Map<string, Map<string, string>>();
  if (stackIds.length === 0) return byStack;
  const rows = await db
    .select({
      stackId: stackSecrets.stackId,
      name: stackSecrets.name,
      value: stackSecrets.value,
    })
    .from(stackSecrets)
    .where(inArray(stackSecrets.stackId, [...stackIds]));
  for (const row of rows) {
    let values = byStack.get(row.stackId);
    if (!values) {
      values = new Map();
      byStack.set(row.stackId, values);
    }
    values.set(row.name, row.value);
  }
  return byStack;
}

export type MigrateStackOptions = {
  composePath?: string;
  loaded?: LoadedStackCompose;
  secretValues?: ReadonlyMap<string, string>;
  getTrackedFiles?: TrackedFilesLoader;
};

export async function migrateStackSecretsForStack(
  stack: StackIdentity,
  repoDir: string,
  onWarning?: WarningSink,
  options?: MigrateStackOptions
): Promise<void> {
  const composePath =
    options?.composePath ??
    getComposePathInDir(repoDir, stack.relativePath, stack.composeFile);
  const loaded =
    options?.loaded ??
    loadCompose(composePath, { missing: "empty", rootDir: repoDir });
  const secretValues =
    options?.secretValues ?? (await secretValuesFor(stack.id));
  await migrateStackSecretFiles({
    stackId: stack.id,
    composePath,
    repoDir,
    loaded,
    secretValues,
    onWarning,
    getTrackedFiles: options?.getTrackedFiles,
  });
}

export async function migrateStackSecretsForStackSafe(
  stack: StackIdentity,
  repoDir: string,
  onWarning?: WarningSink,
  options?: MigrateStackOptions
): Promise<void> {
  try {
    await migrateStackSecretsForStack(stack, repoDir, onWarning, options);
  } catch (e) {
    onWarning?.(migrationWarning(stack.name, e));
  }
}

export async function migrateStackSecretsForRepo(
  repoId: string,
  repoDir: string,
  onWarning?: WarningSink
): Promise<void> {
  const repoStacks = await db
    .select()
    .from(stacks)
    .where(and(eq(stacks.repositoryId, repoId), isNull(stacks.hostId)));
  const secretValuesByStack = await secretValuesForStacks(
    repoStacks.map((stack) => stack.id)
  );
  const trackedLoaders = new Map<string, TrackedFilesLoader>();
  for (const stack of repoStacks) {
    const rootDir = stack.pinnedCommit
      ? getStackRootDir(stack.repositoryId, stack.pinnedCommit)
      : repoDir;
    let getTrackedFiles = trackedLoaders.get(rootDir);
    if (!getTrackedFiles) {
      getTrackedFiles = createTrackedFilesLoader(rootDir);
      trackedLoaders.set(rootDir, getTrackedFiles);
    }
    try {
      await migrateStackSecretsForStack(stack, rootDir, onWarning, {
        secretValues:
          secretValuesByStack.get(stack.id) ?? new Map<string, string>(),
        getTrackedFiles,
      });
    } catch (e) {
      onWarning?.(migrationWarning(stack.name, e));
    }
  }
}

export async function migrateAllStackSecrets(
  onWarning?: WarningSink
): Promise<void> {
  const allStacks = await db
    .select()
    .from(stacks)
    .where(isNull(stacks.hostId));
  const secretValuesByStack = await secretValuesForStacks(
    allStacks.map((stack) => stack.id)
  );
  const trackedLoaders = new Map<string, TrackedFilesLoader>();
  for (const stack of allStacks) {
    const rootDir = stack.pinnedCommit
      ? getStackRootDir(stack.repositoryId, stack.pinnedCommit)
      : getRepoDir(stack.repositoryId);
    let getTrackedFiles = trackedLoaders.get(rootDir);
    if (!getTrackedFiles) {
      getTrackedFiles = createTrackedFilesLoader(rootDir);
      trackedLoaders.set(rootDir, getTrackedFiles);
    }
    try {
      await migrateStackSecretsForStack(stack, rootDir, onWarning, {
        secretValues:
          secretValuesByStack.get(stack.id) ?? new Map<string, string>(),
        getTrackedFiles,
      });
    } catch (e) {
      onWarning?.(migrationWarning(stack.name, e));
    }
  }
}
