import { lstatSync, realpathSync } from "fs";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "path";
import { ValidationError } from "./errors";

const DEFAULT_SECRET_FILE_ROOTS = ["/opt/stacks"];

export function getConfiguredSecretRoots(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const raw = env.SECRET_FILE_ROOTS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_SECRET_FILE_ROOTS.map((root) => resolve(root));
  }
  const roots = raw
    .split(delimiter)
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => resolve(part));
  return roots.length > 0
    ? roots
    : DEFAULT_SECRET_FILE_ROOTS.map((root) => resolve(root));
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

// Resolves symlinks in the existing prefix and keeps the missing suffix lexical;
// a dangling symlink is rejected so a later write cannot follow it outside the root.
function canonicalPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (true) {
    let stats;
    try {
      stats = lstatSync(current);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ValidationError(
          `Cannot inspect path "${path}": ${e instanceof Error ? e.message : "unknown error"}`
        );
      }
      const parent = dirname(current);
      if (parent === current) return resolve("/", ...suffix);
      suffix.unshift(basename(current));
      current = parent;
      continue;
    }
    if (stats.isSymbolicLink()) {
      try {
        const target = realpathSync(current);
        return suffix.length > 0 ? join(target, ...suffix) : target;
      } catch {
        throw new ValidationError(
          `Path "${path}" contains a dangling symlink`
        );
      }
    }
    const real = realpathSync(current);
    return suffix.length > 0 ? join(real, ...suffix) : real;
  }
}

export function confineSecretFile(
  rawFile: string,
  composePath: string,
  options?: { allowedRoots?: readonly string[] }
): string {
  const stackDir = resolve(dirname(composePath));
  const candidate = isAbsolute(rawFile)
    ? resolve(rawFile)
    : resolve(stackDir, rawFile);
  const configuredRoots = (
    options?.allowedRoots ?? getConfiguredSecretRoots()
  ).map((root) => resolve(root));
  const allowedRoots = isAbsolute(rawFile)
    ? [stackDir, ...configuredRoots]
    : [stackDir];

  const lexicalRoot = allowedRoots.find((root) =>
    isWithin(root, candidate)
  );
  if (!lexicalRoot) {
    throw new ValidationError(
      `secret file path "${rawFile}" is outside the allowed roots`
    );
  }
  const realRoot = canonicalPath(lexicalRoot);
  const realCandidate = canonicalPath(candidate);
  if (!isWithin(realRoot, realCandidate)) {
    throw new ValidationError(
      `secret file path "${rawFile}" resolves outside the allowed roots`
    );
  }
  return candidate;
}

export function confineComposePath(
  composePath: string,
  rootDir: string
): string {
  const candidate = resolve(composePath);
  const root = resolve(rootDir);
  if (!isWithin(root, candidate)) {
    throw new ValidationError(
      `Compose file path "${composePath}" is outside the repository root`
    );
  }
  const realRoot = canonicalPath(root);
  const realCandidate = canonicalPath(candidate);
  if (!isWithin(realRoot, realCandidate)) {
    throw new ValidationError(
      `Compose file path "${composePath}" resolves outside the repository root`
    );
  }
  return candidate;
}
