import { spawnSync } from "child_process";
import { existsSync, readdirSync, statSync, unlinkSync } from "fs";
import { basename, dirname, relative, resolve } from "path";
import { db, stacks, stackSecrets } from "@laber/db";
import { eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import { getComposePath, getRepoDir } from "./config";
import { errorDetails, errorMessage } from "@laber/logging";
import { loadCompose } from "./compose-parse";
import { isWithin } from "./path-confinement";
import {
  getManagedSecretPath,
  writeManagedSecretFile,
} from "./stack-secret-files";

const STALE_SNAPSHOT_MS = 60 * 60 * 1000;
const COMPOSE_SNAPSHOT_PATTERN = /^(?:run|deploy)-.+\.tmp$/;

type StackIdentity = Pick<
  typeof stacks.$inferSelect,
  "id" | "repositoryId" | "relativePath" | "composeFile"
>;

type WarningSink = (message: string) => void;

type ComposeSnapshotKind = "run" | "deploy";

export function composeSnapshotPath(
  composePath: string,
  kind: ComposeSnapshotKind
): string {
  return `${composePath}.${kind}-${nanoid(8)}.tmp`;
}

function isUntrackedFile(repoDir: string, filePath: string): boolean {
  const root = resolve(repoDir);
  const target = resolve(filePath);
  if (!isWithin(root, target)) {
    return false;
  }
  const rel = relative(root, target);
  const result = spawnSync("git", ["-C", repoDir, "ls-files", "--", rel], {
    encoding: "utf-8",
  });
  if (result.error || result.status !== 0) return false;
  return result.stdout.trim() === "";
}

export function pruneStaleComposeSnapshots(
  composePath: string,
  now = Date.now()
): void {
  const dir = dirname(composePath);
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const prefix = `${basename(composePath)}.`;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    if (!COMPOSE_SNAPSHOT_PATTERN.test(entry.name.slice(prefix.length))) {
      continue;
    }
    const full = resolve(dir, entry.name);
    try {
      if (now - statSync(full).mtimeMs > STALE_SNAPSHOT_MS) {
        unlinkSync(full);
      }
    } catch {
      // A concurrent cleanup already removed it.
    }
  }
}

export function migrateStackSecretFiles(options: {
  stackId: string;
  composePath: string;
  repoDir: string;
  secretValues: ReadonlyMap<string, string>;
  onWarning?: WarningSink;
}): void {
  const loaded = loadCompose(options.composePath, {
    missing: "empty",
    rootDir: options.repoDir,
  });
  if (!loaded.doc) {
    pruneStaleComposeSnapshots(options.composePath);
    return;
  }
  const composePath = resolve(options.composePath);
  const repoDir = resolve(options.repoDir);
  for (const secret of loaded.secrets) {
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
    const removable =
      (managedExists || storedValue !== "") &&
      isWithin(repoDir, legacyPath) &&
      isUntrackedFile(options.repoDir, legacyPath);
    if (!removable) continue;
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
  pruneStaleComposeSnapshots(options.composePath);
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

function migrateStackSecretsWithValues(
  stack: StackIdentity,
  repoDir: string,
  secretValues: ReadonlyMap<string, string>,
  onWarning?: WarningSink
): void {
  migrateStackSecretFiles({
    stackId: stack.id,
    composePath: getComposePath(
      stack.repositoryId,
      stack.relativePath,
      stack.composeFile
    ),
    repoDir,
    secretValues,
    onWarning,
  });
}

export async function migrateStackSecretsForStack(
  stack: StackIdentity,
  repoDir: string,
  onWarning?: WarningSink
): Promise<void> {
  const secretValues = await secretValuesFor(stack.id);
  migrateStackSecretsWithValues(stack, repoDir, secretValues, onWarning);
}

export async function migrateStackSecretsForRepo(
  repoId: string,
  repoDir: string,
  onWarning?: WarningSink
): Promise<void> {
  const repoStacks = await db
    .select()
    .from(stacks)
    .where(eq(stacks.repositoryId, repoId));
  const secretValuesByStack = await secretValuesForStacks(
    repoStacks.map((stack) => stack.id)
  );
  for (const stack of repoStacks) {
    try {
      migrateStackSecretsWithValues(
        stack,
        repoDir,
        secretValuesByStack.get(stack.id) ?? new Map<string, string>(),
        onWarning
      );
    } catch (e) {
      onWarning?.(
        `Could not migrate legacy secrets for stack ${stack.name}: ${errorDetails(e)}`
      );
    }
  }
}

export async function migrateAllStackSecrets(
  onWarning?: WarningSink
): Promise<void> {
  const allStacks = await db.select().from(stacks);
  const secretValuesByStack = await secretValuesForStacks(
    allStacks.map((stack) => stack.id)
  );
  for (const stack of allStacks) {
    try {
      migrateStackSecretsWithValues(
        stack,
        getRepoDir(stack.repositoryId),
        secretValuesByStack.get(stack.id) ?? new Map<string, string>(),
        onWarning
      );
    } catch (e) {
      onWarning?.(
        `Could not migrate legacy secrets for stack ${stack.name}: ${errorDetails(e)}`
      );
    }
  }
}
