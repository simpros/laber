import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { nanoid } from "nanoid";
import { parse, stringify } from "yaml";
import { DATA_DIR } from "./config";
import { ValidationError } from "./errors";

const STACK_SECRETS_ROOT = resolve(DATA_DIR, "stack-secrets");
const REPOS_ROOT = resolve(DATA_DIR, "repos");

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function safeSegment(value: string, label: string): string {
  if (
    value === "" ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\")
  ) {
    throw new ValidationError(
      `Invalid ${label}: ${JSON.stringify(value)}`
    );
  }
  return value;
}

function secretFileName(name: string): string {
  const encoded = encodeURIComponent(safeSegment(name, "secret name"));
  return encoded === "." || encoded === ".."
    ? encoded.replaceAll(".", "%2E")
    : encoded;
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
  if (!isWithin(STACK_SECRETS_ROOT, target)) {
    throw new ValidationError(
      `Secret file target "${filePath}" is outside the managed stack secrets directory`
    );
  }
  if (isWithin(REPOS_ROOT, target)) {
    throw new ValidationError(
      `Secret file target "${filePath}" resolves inside a repository directory`
    );
  }
  return target;
}

export function removeStackSecretsDir(stackId: string): void {
  const dir = getStackSecretsDir(stackId);
  if (!isWithin(STACK_SECRETS_ROOT, dir) || isWithin(REPOS_ROOT, dir)) {
    throw new ValidationError(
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
    if (!isWithin(STACK_SECRETS_ROOT, dir) || isWithin(REPOS_ROOT, dir)) {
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

export function writeFileAtomic(filePath: string, content: string): void {
  const tempPath = `${filePath}.${nanoid(8)}.tmp`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf-8", mode: 0o600 });
    chmodSync(tempPath, 0o600);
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
  secretNames: readonly string[]
): Array<{ name: string; filePath: string }> {
  return secretNames.map((name) => ({
    name,
    filePath: getManagedSecretPath(stackId, name),
  }));
}
