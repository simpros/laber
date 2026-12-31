import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { basename, dirname, join, resolve } from "path";
import { nanoid } from "nanoid";
import { parse, stringify } from "yaml";
import { DATA_DIR } from "./config";
import type { SecretDefinition } from "./compose-parse";
import { InputError } from "./errors";
import { isWithin } from "./path-confinement";

const STACK_SECRETS_ROOT = resolve(DATA_DIR, "stack-secrets");

const STALE_SNAPSHOT_MS = 60 * 60 * 1000;
const COMPOSE_SNAPSHOT_PATTERN = /^(?:snapshot|run|deploy)-.+\.tmp$/;

type ComposeSnapshotKind = "snapshot" | "run" | "deploy";

export function composeSnapshotPath(
  composePath: string,
  kind: ComposeSnapshotKind = "snapshot"
): string {
  return `${composePath}.${kind}-${nanoid(8)}.tmp`;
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

export type StackComposeSnapshotInput = {
  composePath: string;
  raw: string;
  secrets: readonly SecretDefinition[];
};

export async function withStackComposeSnapshot<T>(
  stackId: string,
  input: StackComposeSnapshotInput,
  fn: (composePath: string) => Promise<T>,
  options?: {
    alwaysSnapshot?: boolean;
    managedPaths?: ReadonlyMap<string, string>;
  }
): Promise<T> {
  pruneStaleComposeSnapshots(input.composePath);
  const referenced = input.secrets.filter(
    (secret) => secret.services.length > 0
  );
  if (!options?.alwaysSnapshot && referenced.length === 0) {
    return fn(input.composePath);
  }
  let bytes = input.raw;
  if (referenced.length > 0) {
    bytes = rewriteComposeSecretFiles(
      input.raw,
      referenced.map((secret) => {
        const mapped = options?.managedPaths?.get(secret.name);
        const managedPath =
          mapped ?? getManagedSecretPath(stackId, secret.name);
        return {
          name: secret.name,
          filePath:
            mapped !== undefined || existsSync(managedPath)
              ? managedPath
              : secret.filePath,
        };
      })
    );
  }
  const snapshotPath = composeSnapshotPath(input.composePath);
  writeFileSync(snapshotPath, bytes, "utf-8");
  try {
    return await fn(snapshotPath);
  } finally {
    try {
      rmSync(snapshotPath, { force: true });
    } catch {
      // Cleanup must not mask the compose error.
    }
  }
}

function isManagedSecretPath(path: string): boolean {
  return isWithin(STACK_SECRETS_ROOT, path);
}

export function isSafeSegment(value: string): boolean {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

export function safeSegment(value: string, label: string): string {
  if (!isSafeSegment(value)) {
    throw new InputError(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

export function secretFileName(name: string): string {
  return encodeURIComponent(safeSegment(name, "secret name"));
}

export function getStackSecretsDir(stackId: string): string {
  return join(STACK_SECRETS_ROOT, safeSegment(stackId, "stack id"));
}

export function getManagedSecretPath(
  stackId: string,
  name: string
): string {
  return join(getStackSecretsDir(stackId), secretFileName(name));
}

export function assertManagedSecretTarget(filePath: string): string {
  const target = resolve(filePath);
  if (!isManagedSecretPath(target)) {
    throw new InputError(
      `Secret file target "${filePath}" is outside the managed stack secrets directory`
    );
  }
  return target;
}

export function removeStackSecretsDir(stackId: string): void {
  const dir = getStackSecretsDir(stackId);
  if (!isManagedSecretPath(dir)) {
    throw new InputError(
      `Stack secrets directory "${dir}" escapes the managed root`
    );
  }
  rmSync(dir, { recursive: true, force: true });
}

// Callers pass stack ids from every repository: a managed secret directory
// exists only after its stack row commits, so no live other-repo dir is pruned.
export function pruneOrphanStackSecretDirs(
  liveStackIds: ReadonlySet<string>
): void {
  if (!existsSync(STACK_SECRETS_ROOT)) return;
  for (const entry of readdirSync(STACK_SECRETS_ROOT, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory() || liveStackIds.has(entry.name)) continue;
    const dir = join(STACK_SECRETS_ROOT, entry.name);
    if (!isManagedSecretPath(dir)) {
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

export function ensureManagedSecretDir(filePath: string): string {
  const target = assertManagedSecretTarget(filePath);
  const dir = dirname(target);
  mkdirSync(STACK_SECRETS_ROOT, { recursive: true, mode: 0o700 });
  chmodSync(STACK_SECRETS_ROOT, 0o700);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return target;
}

// Compose bind-mounts secret files with their host mode, so a non-root
// service user (e.g. Grafana, uid 472) needs other-read; the 0700 parent
// directories keep them unreachable from the host by anyone but root.
export const MANAGED_SECRET_FILE_MODE = 0o644;

export function writeFileAtomic(filePath: string, content: string): void {
  const tempPath = `${filePath}.${nanoid(8)}.tmp`;
  try {
    writeFileSync(tempPath, content, {
      encoding: "utf-8",
      mode: MANAGED_SECRET_FILE_MODE,
    });
    chmodSync(tempPath, MANAGED_SECRET_FILE_MODE);
    renameSync(tempPath, filePath);
  } catch (e) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Cleanup must not mask the write error.
    }
    throw e;
  }
}

export function writeManagedSecretFile(
  filePath: string,
  value: string
): string {
  const target = ensureManagedSecretDir(filePath);
  writeFileAtomic(target, value);
  return target;
}

export function rewriteComposeSecretFiles(
  composeBytes: string,
  files: readonly { name: string; filePath: string }[]
): string {
  const doc: unknown = parse(composeBytes);
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return composeBytes;
  }
  const secrets = (doc as { secrets?: unknown }).secrets;
  if (
    typeof secrets !== "object" ||
    secrets === null ||
    Array.isArray(secrets)
  ) {
    return composeBytes;
  }
  let changed = false;
  for (const file of files) {
    const entry = (secrets as Record<string, unknown>)[file.name];
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry)
    ) {
      continue;
    }
    (entry as Record<string, unknown>).file = file.filePath;
    changed = true;
  }
  return changed ? stringify(doc) : composeBytes;
}

export function managedSecretPathsFor(
  stackId: string,
  secretNames: readonly string[],
  pathFor: (stackId: string, name: string) => string = getManagedSecretPath
): Array<{ name: string; filePath: string }> {
  return secretNames.map((name) => ({
    name,
    filePath: pathFor(stackId, name),
  }));
}
