import simpleGit from "simple-git";
import {
  mkdtempSync,
  writeFileSync,
  readdirSync,
  existsSync,
  rmSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { errorMessage } from "@laber/logging";
import { confineComposePath } from "./path-confinement";

const SSH_OPTIONS = { unsafe: { allowUnsafeSshCommand: true } };
const SIMPLE_GIT_UNSAFE_ENV =
  /^(?:git_.*|pager|editor|prefix|ssh_askpass)$/i;

function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    // simple-git rejects these inherited variables as unsafe when env is set.
    if (value === undefined || SIMPLE_GIT_UNSAFE_ENV.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function withSshKey(
  sshKey: string | undefined,
  fn: (gitEnv: Record<string, string> | undefined) => Promise<void>
): Promise<void> {
  if (!sshKey) return fn(undefined);

  const tmpDir = mkdtempSync(join(tmpdir(), "laber-ssh-"));
  const keyPath = join(tmpDir, "id_key");
  const wrapperPath = join(tmpDir, "ssh-wrapper");
  writeFileSync(keyPath, sshKey, { mode: 0o600 });
  // GIT_SSH_COMMAND with arguments runs through /bin/sh, which the distroless
  // runtime does not ship. GIT_SSH is exec'd directly, so wrap ssh in a script
  // run by the current Bun binary to pass the key options without a shell.
  writeFileSync(
    wrapperPath,
    `#!${process.execPath}
const proc = Bun.spawnSync(
  ["/usr/bin/ssh", "-i", ${JSON.stringify(keyPath)}, "-o", "StrictHostKeyChecking=no", ...process.argv.slice(2)],
  { stdin: "inherit", stdout: "inherit", stderr: "inherit" }
);
process.exit(proc.exitCode ?? 1);
`,
    { mode: 0o700 }
  );

  const gitEnv: Record<string, string> = {
    ...baseEnv(),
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

    await (gitEnv ? git.env(gitEnv) : git).clone(
      url,
      targetDir,
      cloneOpts
    );
  });
}

export async function pullRepo(
  repoDir: string,
  sshKey?: string
): Promise<void> {
  await withSshKey(sshKey, async (gitEnv) => {
    const git = simpleGit(repoDir, SSH_OPTIONS);
    await (gitEnv ? git.env(gitEnv) : git).pull();
  });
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
