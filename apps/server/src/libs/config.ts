import { resolveDataDir } from "@laber/db/paths";
import { env } from "../env";
import { existsSync } from "fs";
import { resolve } from "path";
import { confineComposePath, isWithin } from "./path-confinement";
import { InputError } from "./errors";

export const DATA_DIR = resolveDataDir(process.cwd(), env.DATA_DIR);

export const COMPOSE_FILE_CANDIDATES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
] as const;

export function getRepoDir(repoId: string) {
  return resolve(DATA_DIR, "repos", repoId);
}

export function getPinsRoot() {
  return resolve(DATA_DIR, "pins");
}

export function getBackupsRoot() {
  return resolve(DATA_DIR, "backups");
}

export function getBackupsTmpRoot() {
  return resolve(DATA_DIR, "tmp");
}

export function getRepoPinsDir(repoId: string) {
  const root = getPinsRoot();
  const dir = resolve(root, repoId);
  if (!isWithin(root, dir)) {
    throw new InputError(
      `Invalid repository id: ${JSON.stringify(repoId)}`
    );
  }
  return dir;
}

export function getPinTreeDir(repoId: string, commit: string) {
  const repoPinsDir = getRepoPinsDir(repoId);
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new InputError(`Invalid commit SHA: ${JSON.stringify(commit)}`);
  }
  return resolve(repoPinsDir, commit.toLowerCase());
}

export function getComposePathInDir(
  rootDir: string,
  relativePath: string,
  composeFile: string
) {
  const root = resolve(rootDir);
  return confineComposePath(
    resolve(root, relativePath, composeFile),
    root
  );
}

export function getComposePath(
  repoId: string,
  relativePath: string,
  composeFile: string
) {
  return getComposePathInDir(
    getRepoDir(repoId),
    relativePath,
    composeFile
  );
}

export function getStackRootDir(
  repoId: string,
  pinnedCommit: string | null | undefined
) {
  return pinnedCommit
    ? getPinTreeDir(repoId, pinnedCommit)
    : getRepoDir(repoId);
}

export function findComposeFileInDir(
  rootDir: string,
  relativePath: string
): string | null {
  const root = resolve(rootDir);
  for (const candidate of COMPOSE_FILE_CANDIDATES) {
    const composePath = resolve(root, relativePath, candidate);
    try {
      confineComposePath(composePath, root);
    } catch {
      continue;
    }
    if (existsSync(composePath)) return candidate;
  }
  return null;
}

export function isStackPresentInRoot(
  rootDir: string,
  relativePath: string
): boolean {
  return findComposeFileInDir(rootDir, relativePath) !== null;
}

// Three-state: null (or omitted) keeps, "" clears, string sets.
export type ConfigValue = string | null;
