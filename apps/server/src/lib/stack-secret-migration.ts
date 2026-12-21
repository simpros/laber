import { spawnSync } from "child_process";
import { existsSync, readdirSync, statSync, unlinkSync } from "fs";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "path";
import { db, stacks, stackSecrets } from "@laber/db";
import { eq } from "drizzle-orm";
import { getComposePath, getRepoDir } from "./config";
import { errorDetails } from "@laber/logging";
import { loadCompose } from "./compose-parse";
import {
  getManagedSecretPath,
  writeManagedSecretFile,
} from "./stack-secret-files";

const STALE_SNAPSHOT_MS = 60 * 60 * 1000;

type StackIdentity = Pick<
  typeof stacks.$inferSelect,
  "id" | "repositoryId" | "relativePath" | "composeFile"
>;

type WarningSink = (message: string) => void;

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function isUntrackedFile(repoDir: string, filePath: string): boolean {
  const rel = relative(resolve(repoDir), resolve(filePath));
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    return false;
  }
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
    if (
      !/^(?:run|deploy)-.+\.tmp$/.test(entry.name.slice(prefix.length))
    ) {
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
  for (const secret of loaded.secrets) {
    const managedPath = getManagedSecretPath(options.stackId, secret.name);
    const storedValue = options.secretValues.get(secret.name) ?? "";
    if (
      secret.services.length > 0 &&
      !existsSync(managedPath) &&
      storedValue !== ""
    ) {
      writeManagedSecretFile(managedPath, storedValue);
    }
    const managedExists = existsSync(managedPath);
    const legacyPath = resolve(secret.filePath);
    if (
      legacyPath === resolve(managedPath) ||
      legacyPath === composePath
    ) {
      continue;
    }
    if (!existsSync(legacyPath)) continue;
    const removable =
      (managedExists || storedValue !== "") &&
      isWithin(options.repoDir, legacyPath) &&
      isUntrackedFile(options.repoDir, legacyPath);
    if (!removable) continue;
    try {
      unlinkSync(legacyPath);
    } catch (e) {
      options.onWarning?.(
        `Could not remove legacy secret file "${legacyPath}" for stack ${options.stackId}: ${e instanceof Error ? e.message : "unknown error"}`
      );
    }
  }
  pruneStaleComposeSnapshots(options.composePath);
}

async function secretValuesFor(
  stackId: string
): Promise<Map<string, string>> {
  const rows = await db
    .select({ name: stackSecrets.name, value: stackSecrets.value })
    .from(stackSecrets)
    .where(eq(stackSecrets.stackId, stackId));
  return new Map(rows.map((row) => [row.name, row.value]));
}

export async function migrateStackSecretsForStack(
  stack: StackIdentity,
  repoDir: string,
  onWarning?: WarningSink
): Promise<void> {
  const secretValues = await secretValuesFor(stack.id);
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

export async function migrateStackSecretsForRepo(
  repoId: string,
  repoDir: string,
  onWarning?: WarningSink
): Promise<void> {
  const repoStacks = await db
    .select()
    .from(stacks)
    .where(eq(stacks.repositoryId, repoId));
  for (const stack of repoStacks) {
    try {
      await migrateStackSecretsForStack(stack, repoDir, onWarning);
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
  for (const stack of allStacks) {
    try {
      await migrateStackSecretsForStack(
        stack,
        getRepoDir(stack.repositoryId),
        onWarning
      );
    } catch (e) {
      onWarning?.(
        `Could not migrate legacy secrets for stack ${stack.name}: ${errorDetails(e)}`
      );
    }
  }
}
