import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { eq, inArray } from "drizzle-orm";
import {
  db,
  repositories,
  stackEnvVars,
  stackSecrets,
  stacks,
} from "@laber/db";
import { errorMessage, getLogger } from "@laber/logging";
import { resolveStackInterpolationEnv } from "./compose-interpolation";
import { parseComposeDocument } from "./compose-parse";
import {
  COMPOSE_FILE_CANDIDATES,
  getComposePathInDir,
  getRepoDir,
  getStackRootDir,
} from "./config";
import {
  countCommitsTouchingPath,
  diffTexts,
  listCommitsTouchingPath,
  listShasTouchingFile,
  newestCommitTouchingPath,
  readFileAtCommit,
} from "./git";
import { getNewerImages, listCheckableImages } from "./image-updates";
import { getRepoRemote } from "./repo-remote";
import type { HostRow } from "./ssh-host";
import {
  toWireStack,
  type RepositoryRemoteWire,
  type StackCommitWire,
  type StackStateWire,
  type StackWire,
} from "./wire";

const logger = getLogger("server", "stack-state");

const MAX_PENDING_COMMITS = 20;
const MAX_DIFF_BYTES = 64 * 1024;
// Each stack spawns a handful of git processes.
const STACK_CONCURRENCY = 8;

type StackRow = typeof stacks.$inferSelect;

type ComposeVersions = { deployed: Buffer; current: Buffer };

type LoadedStackWire = {
  wire: StackWire;
  // Null when the compose file is unchanged or the deployed one is unknown.
  compose: ComposeVersions | null;
};

const shortSha = (sha: string | null) => sha?.slice(0, 7) ?? null;

async function listStackCommitWires(
  repoDir: string,
  stack: StackRow,
  range: string,
  limit: number | null
): Promise<StackCommitWire[]> {
  const commits = await listCommitsTouchingPath(
    repoDir,
    stack.relativePath,
    limit,
    range
  );
  if (commits.length === 0) return [];
  const composeShas = await listShasTouchingFile(
    repoDir,
    range,
    join(stack.relativePath, stack.composeFile)
  );
  return commits.map(({ sha, subject, date }) => ({
    sha,
    shortSha: sha.slice(0, 7),
    subject,
    date,
    compose: composeShas.has(sha),
  }));
}

async function readComposeAtCommit(
  repoDir: string,
  stack: StackRow,
  sha: string
): Promise<Buffer | null> {
  // The compose file may have had another accepted name at that commit.
  for (const name of new Set([
    stack.composeFile,
    ...COMPOSE_FILE_CANDIDATES,
  ])) {
    const content = await readFileAtCommit(
      repoDir,
      sha,
      join(stack.relativePath, name)
    );
    if (content) return content;
  }
  return null;
}

async function readCurrentCompose(
  repoDir: string,
  stack: StackRow
): Promise<Buffer | null> {
  try {
    return readFileSync(
      getComposePathInDir(
        getStackRootDir(stack.repositoryId, stack.pinnedCommit),
        stack.relativePath,
        stack.composeFile
      )
    );
  } catch {
    // The pin tree is only rebuilt on demand; its content is the commit's.
    return stack.pinnedCommit
      ? readComposeAtCommit(repoDir, stack, stack.pinnedCommit)
      : null;
  }
}

async function findComposeChange(
  repoDir: string,
  stack: StackRow,
  deployedCommit: string
): Promise<ComposeVersions | null> {
  const [deployed, current] = await Promise.all([
    readComposeAtCommit(repoDir, stack, deployedCommit),
    readCurrentCompose(repoDir, stack),
  ]);
  const versions = {
    deployed: deployed ?? Buffer.alloc(0),
    current: current ?? Buffer.alloc(0),
  };
  return versions.deployed.equals(versions.current) ? null : versions;
}

async function loadNewerImages(
  stack: StackRow,
  host: HostRow | null,
  options: { refresh: boolean }
): Promise<string[]> {
  try {
    const content = await readCurrentCompose(
      getRepoDir(stack.repositoryId),
      stack
    );
    if (!content) return [];
    const composePath = join(
      getStackRootDir(stack.repositoryId, stack.pinnedCommit),
      stack.relativePath,
      stack.composeFile
    );
    const { doc } = parseComposeDocument(
      content.toString("utf-8"),
      composePath
    );
    const env = await resolveStackInterpolationEnv(stack);
    // Without variables of its own, compose reads a .env next to the file.
    const usesDotEnv =
      Object.keys(env).length === 0 &&
      existsSync(join(dirname(composePath), ".env"));
    return await getNewerImages(
      {
        stackId: stack.id,
        host,
        images: listCheckableImages(doc, {
          projectName: stack.name,
          env: usesDotEnv ? null : env,
        }),
      },
      options
    );
  } catch (e) {
    logger.debug("Image check failed for stack {stack}: {error}", {
      stack: stack.name,
      error: errorMessage(e),
    });
    return [];
  }
}

async function loadStackState(
  stack: StackRow,
  remote: RepositoryRemoteWire,
  changed: { env: string[]; secrets: string[] },
  newerImages: string[]
): Promise<{ state: StackStateWire; compose: ComposeVersions | null }> {
  const repoDir = getRepoDir(stack.repositoryId);
  const path = stack.relativePath;
  const head = remote.headCommit;

  const [headTarget, deployedPathCommit] = await Promise.all([
    stack.pinnedCommit === null && head
      ? newestCommitTouchingPath(repoDir, head, path)
      : null,
    stack.deployedCommit
      ? newestCommitTouchingPath(repoDir, stack.deployedCommit, path)
      : undefined,
  ]);
  const target = stack.pinnedCommit ?? headTarget ?? null;
  const deployed = deployedPathCommit ?? stack.deployedCommit;
  // A rewritten history can lose the deployed commit; nothing compares to it.
  const comparable = deployedPathCommit !== undefined && deployed !== null;
  const moved = comparable && target !== null && target !== deployed;

  const [
    pendingCommits,
    targetBehindBy,
    compose,
    behindMain,
    incomingCommits,
  ] = await Promise.all([
    moved
      ? listStackCommitWires(
          repoDir,
          stack,
          `${deployed}..${target}`,
          MAX_PENDING_COMMITS
        )
      : [],
    moved ? countCommitsTouchingPath(repoDir, target, path, deployed) : 0,
    comparable ? findComposeChange(repoDir, stack, deployed) : null,
    stack.pinnedCommit && head
      ? countCommitsTouchingPath(repoDir, stack.pinnedCommit, path, head)
      : null,
    head && remote.originCommit && remote.behindOrigin
      ? listStackCommitWires(
          repoDir,
          stack,
          `${head}..${remote.originCommit}`,
          null
        )
      : [],
  ]);

  return {
    state: {
      deployedCommit: deployed,
      deployedShortSha: shortSha(deployed),
      deployedAt: stack.deployedAt?.toISOString() ?? null,
      targetCommit: target,
      targetShortSha: shortSha(target),
      pendingCommits,
      targetBehindBy: targetBehindBy ?? 0,
      composeChanged: compose !== null,
      envChanged: changed.env,
      secretsChanged: changed.secrets,
      newerImages,
      behindMain,
      incomingCommits,
    },
    compose,
  };
}

function namesChangedSinceDeploy(
  rows: { stackId: string; name: string; updatedAt: Date }[],
  stack: StackRow
): string[] {
  const { deployedAt } = stack;
  if (!deployedAt) return [];
  return rows
    .filter(
      (row) => row.stackId === stack.id && row.updatedAt > deployedAt
    )
    .map((row) => row.name)
    .sort();
}

export async function loadStackWires(
  rows: { stack: StackRow; host: HostRow | null }[],
  options: { refreshRemote: boolean }
): Promise<LoadedStackWire[]> {
  if (rows.length === 0) return [];
  // All started up front, so a list waits for one budget and not one per batch.
  const newerImages = new Map(
    rows.map(({ stack, host }) => [
      stack.id,
      loadNewerImages(stack, host, { refresh: options.refreshRemote }),
    ])
  );
  const stackIds = rows.map(({ stack }) => stack.id);
  const repoIds = [
    ...new Set(rows.map(({ stack }) => stack.repositoryId)),
  ];
  const [repos, envRows, secretRows] = await Promise.all([
    db
      .select()
      .from(repositories)
      .where(inArray(repositories.id, repoIds)),
    db
      .select({
        stackId: stackEnvVars.stackId,
        name: stackEnvVars.key,
        updatedAt: stackEnvVars.updatedAt,
      })
      .from(stackEnvVars)
      .where(inArray(stackEnvVars.stackId, stackIds)),
    db
      .select({
        stackId: stackSecrets.stackId,
        name: stackSecrets.name,
        updatedAt: stackSecrets.updatedAt,
      })
      .from(stackSecrets)
      .where(inArray(stackSecrets.stackId, stackIds)),
  ]);
  const remotes = new Map(
    await Promise.all(
      repos.map(
        async (repo) =>
          [
            repo.id,
            await getRepoRemote(repo, { refresh: options.refreshRemote }),
          ] as const
      )
    )
  );

  const loadOne = async ({
    stack,
    host,
  }: (typeof rows)[number]): Promise<LoadedStackWire> => {
    const { state, compose } = await loadStackState(
      stack,
      remotes.get(stack.repositoryId) ?? {
        headCommit: null,
        originCommit: null,
        behindOrigin: null,
        checkedAt: null,
      },
      {
        env: namesChangedSinceDeploy(envRows, stack),
        secrets: namesChangedSinceDeploy(secretRows, stack),
      },
      (await newerImages.get(stack.id)) ?? []
    );
    return { wire: toWireStack(stack, host, state), compose };
  };

  const loaded: LoadedStackWire[] = [];
  for (let i = 0; i < rows.length; i += STACK_CONCURRENCY) {
    loaded.push(
      ...(await Promise.all(
        rows.slice(i, i + STACK_CONCURRENCY).map(loadOne)
      ))
    );
  }
  return loaded;
}

type PendingWork = Map<string, { name: string; work: string | null }>;

// Null when there is nothing to deploy or update.
function describeWork(state: StackStateWire): string | null {
  const { pendingCommits, composeChanged, envChanged, secretsChanged } =
    state;
  const pending =
    pendingCommits.length > 0 ||
    composeChanged ||
    envChanged.length > 0 ||
    secretsChanged.length > 0 ||
    state.targetBehindBy > 0 ||
    (state.behindMain ?? 0) > 0;
  if (!pending) return null;
  return JSON.stringify([
    pendingCommits.map((commit) => commit.sha),
    composeChanged,
    envChanged,
    secretsChanged,
    state.targetBehindBy,
    state.behindMain,
  ]);
}

export async function loadPendingWork(
  repositoryId: string
): Promise<PendingWork> {
  const rows = await db
    .select()
    .from(stacks)
    .where(eq(stacks.repositoryId, repositoryId));
  const loaded = await loadStackWires(
    rows.map((stack) => ({ stack, host: null })),
    { refreshRemote: false }
  );
  return new Map(
    loaded.map(({ wire }) => [
      wire.id,
      { name: wire.name, work: describeWork(wire.state) },
    ])
  );
}

export function stacksWithNewWork(
  before: PendingWork,
  after: PendingWork
): string[] {
  return [...after]
    .filter(
      ([id, { work }]) =>
        work !== null && work !== (before.get(id)?.work ?? null)
    )
    .map(([, { name }]) => name)
    .sort();
}

// For mutation responses: reads the cached origin and image state, never the
// network.
export async function loadStackWire(
  stack: StackRow,
  host: HostRow | null
): Promise<StackWire> {
  const [loaded] = await loadStackWires([{ stack, host }], {
    refreshRemote: false,
  });
  return loaded.wire;
}

export async function diffCompose(
  composeFile: string,
  versions: ComposeVersions
): Promise<string> {
  const diff = await diffTexts(
    composeFile,
    versions.deployed,
    versions.current
  );
  const bytes = Buffer.from(diff, "utf-8");
  if (bytes.length <= MAX_DIFF_BYTES) return diff;
  // Cut after a whole line, which also keeps multi-byte characters intact.
  const end = bytes.lastIndexOf("\n", MAX_DIFF_BYTES - 1) + 1;
  return bytes.subarray(0, end).toString("utf-8");
}
