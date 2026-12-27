import simpleGit from "simple-git";
import {
  mkdtempSync,
  writeFileSync,
  readdirSync,
  existsSync,
  rmSync,
  mkdirSync,
  renameSync,
} from "fs";
import { basename, delimiter, dirname, join, resolve } from "path";
import { tmpdir } from "os";
import { errorMessage } from "@laber/logging";
import { buildGitEnv } from "./compose-env";
import { confineComposePath } from "./path-confinement";
import { ValidationError } from "./errors";

const SSH_OPTIONS = { unsafe: { allowUnsafeSshCommand: true } };

function resolveBunExecutable(): string {
  // Under `bun run`, execPath is bun. A compiled server would relaunch itself
  // from the shebang instead of running the wrapper, so use the image's bun.
  if (basename(process.execPath) === "bun") return process.execPath;
  const fromPath = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, "bun"))
    .find((candidate) => existsSync(candidate));
  return fromPath ?? "/usr/local/bin/bun";
}

function withSshKey<T>(
  sshKey: string | undefined,
  fn: (gitEnv: Record<string, string>) => Promise<T>
): Promise<T> {
  const base = buildGitEnv();
  if (!sshKey) return fn(base);

  const tmpDir = mkdtempSync(join(tmpdir(), "laber-ssh-"));
  const keyPath = join(tmpDir, "id_key");
  const wrapperPath = join(tmpDir, "ssh-wrapper");
  writeFileSync(keyPath, sshKey, { mode: 0o600 });
  // GIT_SSH_COMMAND with arguments runs through /bin/sh, which the distroless
  // runtime does not ship. GIT_SSH is exec'd directly, so wrap ssh in a script
  // run by the current Bun binary to pass the key options without a shell.
  writeFileSync(
    wrapperPath,
    `#!${resolveBunExecutable()}
const proc = Bun.spawnSync(
  ["/usr/bin/ssh", "-i", ${JSON.stringify(keyPath)}, "-o", "StrictHostKeyChecking=no", ...process.argv.slice(2)],
  { stdin: "inherit", stdout: "inherit", stderr: "inherit" }
);
process.exit(proc.exitCode ?? 1);
`,
    { mode: 0o700 }
  );

  const gitEnv: Record<string, string> = {
    ...base,
    GIT_SSH: wrapperPath,
    GIT_SSH_VARIANT: "ssh",
  };

  return fn(gitEnv).finally(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Cleanup must not mask the git error.
    }
  });
}

export async function cloneRepo(
  url: string,
  targetDir: string,
  branch?: string,
  sshKey?: string
): Promise<void> {
  await withSshKey(sshKey, async (gitEnv) => {
    const git = simpleGit(SSH_OPTIONS);
    const cloneOpts = ["--depth", "1"];
    if (branch) cloneOpts.push("--branch", branch);

    await git.env(gitEnv).clone(url, targetDir, cloneOpts);
  });
}

// Bounds how long an unresponsive remote can hold the repo lock.
const REMOTE_TIMEOUT_MS = 5 * 60_000;

// git echoes the remote URL, which may embed an access token.
function remoteGitError(stderr: string, fallback: string): Error {
  return new Error(
    stderr.trim().replace(/\/\/[^/\s]+@/g, "//***@") || fallback
  );
}

export async function pullRepo(
  repoDir: string,
  sshKey?: string,
  timeoutMs = REMOTE_TIMEOUT_MS
): Promise<void> {
  const res = await withSshKey(sshKey, (gitEnv) =>
    runGit(
      repoDir,
      ["pull"],
      { ...gitEnv, GIT_TERMINAL_PROMPT: "0" },
      timeoutMs
    )
  );
  if (!res.ok) {
    throw remoteGitError(res.stderr || res.stdout, "git pull failed");
  }
}

type GitResult = {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
};

type GitBytesResult = Omit<GitResult, "stdout"> & { stdout: Buffer };

async function runGitBytes(
  repoDir: string,
  args: string[],
  env: Record<string, string> = {
    ...buildGitEnv(),
    GIT_TERMINAL_PROMPT: "0",
  },
  timeoutMs?: number
): Promise<GitBytesResult> {
  const proc = Bun.spawn(["git", "-C", repoDir, ...args], {
    // Without the ceiling, a directory that is not a repository resolves to
    // whichever repository encloses the data directory.
    env: { ...env, GIT_CEILING_DIRECTORIES: dirname(resolve(repoDir)) },
    stdout: "pipe",
    stderr: "pipe",
    // Own process group, so a timeout also reaches git's ssh/https helpers.
    detached: timeoutMs !== undefined,
  });
  const finished = Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => ({
    ok: exitCode === 0,
    exitCode,
    stdout: Buffer.from(stdout),
    stderr,
  }));
  if (timeoutMs === undefined) return finished;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<GitBytesResult>((done) => {
    timer = setTimeout(() => {
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        // The group already exited.
      }
      done({
        ok: false,
        exitCode: -1,
        stdout: Buffer.alloc(0),
        stderr: `git timed out after ${timeoutMs} ms`,
      });
    }, timeoutMs);
  });
  try {
    return await Promise.race([finished, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function runGit(
  repoDir: string,
  args: string[],
  env?: Record<string, string>,
  timeoutMs?: number
): Promise<GitResult> {
  const res = await runGitBytes(repoDir, args, env, timeoutMs);
  return { ...res, stdout: res.stdout.toString("utf-8") };
}

const COMMIT_SHA_PATTERN = /^[0-9a-fA-F]{40}$/;

export function isValidCommitSha(value: unknown): value is string {
  return typeof value === "string" && COMMIT_SHA_PATTERN.test(value);
}

export function assertCommitSha(value: string): string {
  if (!isValidCommitSha(value)) {
    throw new ValidationError(
      `Invalid commit SHA: expected a 40-character hexadecimal commit hash`
    );
  }
  return value.toLowerCase();
}

export async function hasCommit(
  repoDir: string,
  sha: string
): Promise<boolean> {
  const res = await runGit(repoDir, [
    "rev-parse",
    "--verify",
    `${sha}^{commit}`,
  ]);
  // Compare the resolved object id so a 40-hex branch/tag name cannot stand in for a commit.
  return res.ok && res.stdout.trim().toLowerCase() === sha.toLowerCase();
}

export async function getHeadSha(repoDir: string): Promise<string | null> {
  const res = await runGit(repoDir, ["rev-parse", "--verify", "HEAD"]);
  const sha = res.stdout.trim();
  return res.ok && isValidCommitSha(sha) ? sha.toLowerCase() : null;
}

async function isShallowRepository(repoDir: string): Promise<boolean> {
  const res = await runGit(repoDir, [
    "rev-parse",
    "--is-shallow-repository",
  ]);
  return res.ok && res.stdout.trim() === "true";
}

async function isAncestorOfHead(
  repoDir: string,
  sha: string
): Promise<boolean> {
  const res = await runGit(repoDir, [
    "merge-base",
    "--is-ancestor",
    sha,
    "HEAD",
  ]);
  return res.ok;
}

async function deepenUntilAncestor(
  repoDir: string,
  sha: string,
  branch: string,
  env: Record<string, string>
): Promise<void> {
  if (!(await isShallowRepository(repoDir))) return;
  if (await isAncestorOfHead(repoDir, sha)) return;
  for (const depth of [32, 128, 512, 2048, 8192]) {
    await runGit(
      repoDir,
      ["fetch", `--deepen=${depth}`, "origin", branch],
      env
    );
    if (await isAncestorOfHead(repoDir, sha)) return;
    if (!(await isShallowRepository(repoDir))) return;
  }
  await runGit(repoDir, ["fetch", "--unshallow", "origin", branch], env);
}

export async function fetchPinnedCommit(
  repoDir: string,
  inputSha: string,
  branch: string,
  sshKey?: string
): Promise<string> {
  const sha = assertCommitSha(inputSha);
  const present = await hasCommit(repoDir, sha);
  const connected =
    present &&
    (!(await isShallowRepository(repoDir)) ||
      (await isAncestorOfHead(repoDir, sha)));
  if (!present || !connected) {
    await withSshKey(sshKey, async (gitEnv) => {
      const env = { ...gitEnv, GIT_TERMINAL_PROMPT: "0" };
      if (!(await hasCommit(repoDir, sha))) {
        // Servers that allow fetching an arbitrary object answer this directly.
        await runGit(
          repoDir,
          ["fetch", "--depth", "1", "origin", sha],
          env
        );
        if (!(await hasCommit(repoDir, sha))) {
          await runGit(
            repoDir,
            ["fetch", "--depth", "1", "origin", branch],
            env
          );
          for (const depth of [64, 256, 1024, 4096, 16384]) {
            if (await hasCommit(repoDir, sha)) break;
            await runGit(
              repoDir,
              ["fetch", `--deepen=${depth}`, "origin", branch],
              env
            );
          }
          if (!(await hasCommit(repoDir, sha))) {
            await runGit(
              repoDir,
              ["fetch", "--unshallow", "origin", branch],
              env
            );
          }
        }
      }
      if (await hasCommit(repoDir, sha)) {
        await deepenUntilAncestor(repoDir, sha, branch, env);
      }
    });
  }
  if (!(await hasCommit(repoDir, sha))) {
    throw new ValidationError(
      `Commit ${sha} could not be fetched from the repository (unknown commit or fetch failed)`
    );
  }
  return sha;
}

export async function materializeCommitTree(
  repoDir: string,
  sha: string,
  targetDir: string
): Promise<string> {
  if (existsSync(targetDir)) return targetDir;
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const stagingRoot = mkdtempSync(join(parent, ".stage-"));
  const treeDir = join(stagingRoot, "tree");
  mkdirSync(treeDir);
  const env: Record<string, string> = {
    ...buildGitEnv(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_INDEX_FILE: join(stagingRoot, "index"),
  };
  try {
    const read = await runGit(repoDir, ["read-tree", sha], env);
    if (!read.ok) {
      throw new ValidationError(
        `Could not read commit ${sha} tree: ${read.stderr.trim() || read.stdout.trim()}`
      );
    }
    const checkout = await runGit(
      repoDir,
      ["checkout-index", "--all", `--prefix=${treeDir}/`],
      env
    );
    if (!checkout.ok) {
      throw new ValidationError(
        `Could not materialize commit ${sha}: ${checkout.stderr.trim() || checkout.stdout.trim()}`
      );
    }
    try {
      renameSync(treeDir, targetDir);
    } catch (e) {
      if (!existsSync(targetDir)) throw e;
    }
    return targetDir;
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export type CommitInfo = {
  sha: string;
  subject: string;
  date: string | null;
};

export async function listCommitFiles(
  repoDir: string,
  sha: string
): Promise<Set<string> | null> {
  const res = await runGit(repoDir, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    sha,
  ]);
  if (!res.ok) return null;
  return new Set(res.stdout.split("\0").filter((path) => path !== ""));
}

export async function getCommitInfo(
  repoDir: string,
  sha: string
): Promise<CommitInfo | null> {
  const res = await runGit(repoDir, [
    "show",
    "-s",
    "--format=%H%x00%aI%x00%s",
    sha,
  ]);
  if (!res.ok) return null;
  const [full, date, subject] = res.stdout.replace(/\n$/, "").split("\0");
  if (!full) return null;
  return {
    sha: full,
    subject: subject ?? "",
    date: date ?? null,
  };
}

export async function countCommitsTouchingPath(
  repoDir: string,
  fromSha: string,
  relativePath: string,
  toRef = "HEAD"
): Promise<number | null> {
  return countCommits(repoDir, `${fromSha}..${toRef}`, relativePath);
}

export async function countCommits(
  repoDir: string,
  range: string,
  relativePath?: string
): Promise<number | null> {
  const res = await runGit(repoDir, [
    "--literal-pathspecs",
    "rev-list",
    "--count",
    range,
    "--",
    ...(relativePath === undefined ? [] : [relativePath]),
  ]);
  if (!res.ok) return null;
  const parsed = Number.parseInt(res.stdout.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function listCommitsTouchingPath(
  repoDir: string,
  relativePath: string,
  limit: number | null = 20,
  range = "HEAD"
): Promise<CommitInfo[]> {
  const res = await runGit(repoDir, [
    "--literal-pathspecs",
    "log",
    ...(limit === null ? [] : ["-n", String(limit)]),
    "--format=%H%x00%aI%x00%s",
    range,
    "--",
    relativePath,
  ]);
  if (!res.ok) return [];
  return res.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha, date, subject] = line.split("\0");
      return { sha, date: date ?? null, subject: subject ?? "" };
    })
    .filter((commit) => isValidCommitSha(commit.sha));
}

// Undefined when the commit itself cannot be read, null when no commit up to it
// touches the path.
export async function newestCommitTouchingPath(
  repoDir: string,
  sha: string,
  relativePath: string
): Promise<string | null | undefined> {
  const res = await runGit(repoDir, [
    "--literal-pathspecs",
    "rev-list",
    "-1",
    sha,
    "--",
    relativePath,
  ]);
  if (!res.ok) return undefined;
  return res.stdout.trim() || null;
}

export async function listShasTouchingFile(
  repoDir: string,
  range: string,
  filePath: string
): Promise<Set<string>> {
  // Full history: simplification for this narrower path could drop a commit
  // that the listing for the whole stack folder contains.
  const res = await runGit(repoDir, [
    "--literal-pathspecs",
    "rev-list",
    "--full-history",
    range,
    "--",
    filePath,
  ]);
  return new Set(res.ok ? res.stdout.split("\n").filter(Boolean) : []);
}

export async function readFileAtCommit(
  repoDir: string,
  sha: string,
  filePath: string
): Promise<Buffer | null> {
  const res = await runGitBytes(repoDir, [
    "cat-file",
    "blob",
    `${sha}:${filePath}`,
  ]);
  return res.ok ? res.stdout : null;
}

export async function diffTexts(
  fileName: string,
  before: Buffer,
  after: Buffer
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "laber-diff-"));
  try {
    for (const [side, content] of [
      ["a", before],
      ["b", after],
    ] as const) {
      mkdirSync(join(dir, side));
      writeFileSync(join(dir, side, fileName), content, { mode: 0o600 });
    }
    const res = await runGit(dir, [
      "diff",
      "--no-index",
      "--no-prefix",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--text",
      "--",
      `a/${fileName}`,
      `b/${fileName}`,
    ]);
    // --no-index exits 1 when the files differ.
    if (res.exitCode > 1 || res.exitCode < 0) {
      throw new Error(`git diff failed: ${res.stderr.trim()}`);
    }
    return res.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Runs without the repo lock, next to a pull or sync. It therefore writes only
// its own ref: sharing FETCH_HEAD or refs/remotes/origin would break the pull.
export async function fetchOriginCommit(
  repoDir: string,
  branch: string,
  sshKey: string | undefined,
  timeoutMs: number
): Promise<string> {
  const ref = `refs/laber/origin/${branch}`;
  const res = await withSshKey(sshKey, (gitEnv) =>
    runGit(
      repoDir,
      [
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--refmap=",
        "origin",
        `+refs/heads/${branch}:${ref}`,
      ],
      { ...gitEnv, GIT_TERMINAL_PROMPT: "0" },
      timeoutMs
    )
  );
  if (!res.ok) {
    throw remoteGitError(res.stderr, "git fetch failed");
  }
  const parsed = await runGit(repoDir, ["rev-parse", "--verify", ref]);
  const sha = parsed.stdout.trim();
  if (!parsed.ok || !isValidCommitSha(sha)) {
    throw new Error(`Could not resolve ${ref}`);
  }
  return sha;
}

const RECENT_HISTORY_DEPTH = 200;

// In a depth-1 clone the only commit appears to touch every path, so each
// stack's newest commit would resolve to HEAD.
export async function ensureRecentHistory(
  repoDir: string,
  branch: string,
  sshKey?: string
): Promise<void> {
  if (!(await isShallowRepository(repoDir))) return;
  const present = await countCommits(repoDir, "HEAD");
  if (present !== null && present >= RECENT_HISTORY_DEPTH) return;
  await fetchRecentHistoryBestEffort(
    repoDir,
    branch,
    sshKey,
    RECENT_HISTORY_DEPTH
  );
}

export async function fetchRecentHistoryBestEffort(
  repoDir: string,
  branch: string,
  sshKey?: string,
  depth = 30
): Promise<void> {
  try {
    await withSshKey(sshKey, async (gitEnv) => {
      await runGit(
        repoDir,
        ["fetch", `--deepen=${depth}`, "origin", branch],
        { ...gitEnv, GIT_TERMINAL_PROMPT: "0" },
        REMOTE_TIMEOUT_MS
      );
    });
  } catch {
    // A picker still lists whatever history the shallow clone already has.
  }
}

export async function discoverStacks(
  repoDir: string,
  stacksPath: string,
  onOutput?: (chunk: string) => void
): Promise<
  Array<{
    name: string;
    relativePath: string;
    composeFile: string;
  }>
> {
  const fullPath = join(repoDir, stacksPath);
  if (!existsSync(fullPath)) return [];

  const entries = readdirSync(fullPath, { withFileTypes: true });
  const stacks: Array<{
    name: string;
    relativePath: string;
    composeFile: string;
  }> = [];
  const skipped: Array<{ path: string; error: string }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = join(fullPath, entry.name);

    for (const candidate of [
      "compose.yaml",
      "compose.yml",
      "docker-compose.yaml",
      "docker-compose.yml",
    ]) {
      const composePath = join(dirPath, candidate);
      if (!existsSync(composePath)) continue;
      try {
        confineComposePath(composePath, repoDir);
      } catch (e) {
        skipped.push({ path: composePath, error: errorMessage(e) });
        continue;
      }
      stacks.push({
        name: entry.name,
        relativePath: join(stacksPath, entry.name),
        composeFile: candidate,
      });
      break;
    }
  }

  for (const { path, error } of skipped) {
    onOutput?.(`Warning: skipping compose file "${path}": ${error}\n`);
  }

  return stacks;
}

export type DiscoveredStack = Awaited<
  ReturnType<typeof discoverStacks>
>[number];
