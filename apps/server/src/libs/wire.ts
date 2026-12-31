// DB timestamp columns materialize as Date; the JSON wire carries ISO
// strings. Rows cross the wire through explicit allowlists here: never
// spread a row, so a new secret column cannot leak by default.
import type {
  backupArtifacts,
  backupDestinations,
  backupJobs,
  backupRestores,
  backupRuns,
  deploymentLogs,
  hosts,
  repositories,
  stacks,
  stackEnvVars,
} from "@laber/db";
import { getRepoDir, isStackPresentInRoot } from "./config";
import type { RecipeMeta } from "../routes/backups/types";
import {
  destinationHasSecret,
  destinationHasSessionToken,
  destinationStoredConfig,
  sanitizeDestinationConfig,
} from "../routes/backups/destinations/index";

type RepositoryRow = typeof repositories.$inferSelect;
type HostRow = typeof hosts.$inferSelect;
type StackRow = typeof stacks.$inferSelect;
type StackEnvVarRow = typeof stackEnvVars.$inferSelect;
type JobRow = typeof backupJobs.$inferSelect;
type DestinationRow = typeof backupDestinations.$inferSelect;
type RunRow = typeof backupRuns.$inferSelect;
type ArtifactRow = typeof backupArtifacts.$inferSelect;
type RestoreRow = typeof backupRestores.$inferSelect;

export type RepositoryRemoteWire = {
  headCommit: string | null;
  originCommit: string | null;
  behindOrigin: number | null;
  // Last successful origin check.
  checkedAt: string | null;
};

export type RepositoryWire = {
  id: string;
  name: string;
  url: string;
  branch: string;
  stacksPath: string;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
  hasSshKey: boolean;
} & RepositoryRemoteWire;

export type StackCommitWire = {
  sha: string;
  shortSha: string;
  subject: string;
  date: string | null;
  compose: boolean;
};

export type StackStateWire = {
  // Newest commit touching the stack path at or before the deployed one.
  deployedCommit: string | null;
  deployedShortSha: string | null;
  deployedAt: string | null;
  targetCommit: string | null;
  targetShortSha: string | null;
  // Newest first, capped.
  pendingCommits: StackCommitWire[];
  // Commits to go back when the target is older than the deployed commit.
  targetBehindBy: number;
  composeChanged: boolean;
  envChanged: string[];
  secretsChanged: string[];
  newerImages: string[];
  // Null when the stack is not pinned.
  behindMain: number | null;
  incomingCommits: StackCommitWire[];
};

export type StackWire = {
  id: string;
  repositoryId: string;
  name: string;
  relativePath: string;
  composeFile: string;
  status: StackRow["status"];
  networkName: string | null;
  pinnedCommit: string | null;
  presentInMain: boolean;
  hostId: string | null;
  hostName: string;
  hostIsLocal: boolean;
  state: StackStateWire;
  createdAt: string;
  updatedAt: string;
};

export const LOCAL_HOST_NAME = "Local";

export type LocalHostWire = {
  id: "local";
  name: string;
  isLocal: true;
};

export type HostWire = {
  id: string;
  name: string;
  isLocal: false;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  remoteRoot: string;
  hasPrivateKey: boolean;
  stackCount: number;
  createdAt: string;
  updatedAt: string;
};

export type StackEnvVarWire = {
  id: string;
  stackId: string;
  key: string;
  value: string;
  isSecret: boolean;
  hasValue: boolean;
  createdAt: string;
  updatedAt: string;
};

export const toWireLog = (row: typeof deploymentLogs.$inferSelect) => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});

export const toWireHost = (
  row: HostRow,
  stackCount: number
): HostWire => ({
  id: row.id,
  name: row.name,
  isLocal: false,
  sshHost: row.sshHost,
  sshPort: row.sshPort,
  sshUser: row.sshUser,
  remoteRoot: row.remoteRoot,
  hasPrivateKey: Boolean(row.sshPrivateKey),
  stackCount,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const toWireStack = (
  row: StackRow,
  host: Pick<HostRow, "name"> | null,
  state: StackStateWire
): StackWire => ({
  id: row.id,
  repositoryId: row.repositoryId,
  name: row.name,
  relativePath: row.relativePath,
  composeFile: row.composeFile,
  status: row.status,
  networkName: row.networkName,
  pinnedCommit: row.pinnedCommit,
  presentInMain:
    row.pinnedCommit === null
      ? true
      : isStackPresentInRoot(
          getRepoDir(row.repositoryId),
          row.relativePath
        ),
  hostId: row.hostId,
  hostName: host?.name ?? LOCAL_HOST_NAME,
  hostIsLocal: row.hostId === null,
  state,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const toWireEnvVar = (
  row: StackEnvVarRow,
  options: { maskValue?: boolean } = {}
): StackEnvVarWire => ({
  id: row.id,
  stackId: row.stackId,
  key: row.key,
  value: options.maskValue ? "" : row.value,
  isSecret: row.isSecret,
  hasValue: row.value !== "",
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const toWireRepository = (
  row: RepositoryRow,
  remote: RepositoryRemoteWire
): RepositoryWire => ({
  id: row.id,
  name: row.name,
  url: row.url,
  branch: row.branch,
  stacksPath: row.stacksPath,
  lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  hasSshKey: Boolean(row.sshPrivateKey),
  ...remote,
});

export type BackupJobLastRunWire = {
  id: string;
  status: RunRow["status"];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};

export type BackupJobDestinationWire = {
  id: string;
  name: string;
  kind: string;
};

export type BackupJobWire = {
  id: string;
  stackId: string | null;
  stackName: string | null;
  destinationIds: string[];
  destinations: BackupJobDestinationWire[];
  destinationNames: string[];
  name: string;
  enabled: boolean;
  schedule: string | null;
  recipe: string;
  config: unknown;
  keepCount: number | null;
  keepDays: number | null;
  backupBeforeDeploy: boolean;
  backupContinueOnFailure: boolean;
  createdAt: string;
  updatedAt: string;
  lastRun: BackupJobLastRunWire | null;
};

export type BackupDestinationWire = {
  id: string;
  kind: DestinationRow["kind"];
  name: string;
  config: unknown;
  hasSecret: boolean;
  hasSessionToken: boolean;
  createdAt: string;
  updatedAt: string;
};

export type BackupArtifactWire = {
  id: string;
  runId: string;
  destinationId: string;
  destinationName: string | null;
  destinationKind: string | null;
  key: string;
  bytes: number;
  sha256: string;
  manifest: unknown;
  createdAt: string;
  downloadUrl: string;
};

export type BackupRunWire = {
  id: string;
  jobId: string;
  trigger: RunRow["trigger"];
  status: RunRow["status"];
  log: string;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  artifacts: BackupArtifactWire[];
};

export type BackupRecipeWire = RecipeMeta;

export type BackupRestoreWire = {
  id: string;
  artifactId: string;
  jobId: string | null;
  status: RestoreRow["status"];
  log: string;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export const toWireBackupJob = (
  row: JobRow,
  options: {
    stackName: string | null;
    lastRun: RunRow | null;
    destinations?: BackupJobDestinationWire[];
  }
): BackupJobWire => {
  const destinations = options.destinations ?? [];
  return {
    id: row.id,
    stackId: row.stackId,
    stackName: options.stackName,
    destinationIds: destinations.map((destination) => destination.id),
    destinations,
    destinationNames: destinations.map((destination) => destination.name),
    name: row.name,
    enabled: row.enabled,
    schedule: row.schedule,
    recipe: row.recipe,
    config: parseJson(row.config),
    keepCount: row.keepCount,
    keepDays: row.keepDays,
    backupBeforeDeploy: row.backupBeforeDeploy,
    backupContinueOnFailure: row.backupContinueOnFailure,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastRun: options.lastRun
      ? {
          id: options.lastRun.id,
          status: options.lastRun.status,
          startedAt: options.lastRun.startedAt.toISOString(),
          finishedAt: options.lastRun.finishedAt?.toISOString() ?? null,
          error: options.lastRun.error,
        }
      : null,
  };
};

export const toWireBackupDestination = (
  row: DestinationRow
): BackupDestinationWire => {
  const config = destinationStoredConfig(row);
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    config: sanitizeDestinationConfig(row.kind, config),
    hasSecret: destinationHasSecret(row.kind, config),
    hasSessionToken: destinationHasSessionToken(row.kind, config),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
};

export const toWireBackupArtifact = (
  row: ArtifactRow,
  destination?: Pick<DestinationRow, "name" | "kind"> | null
): BackupArtifactWire => ({
  id: row.id,
  runId: row.runId,
  destinationId: row.destinationId,
  destinationName: destination?.name ?? null,
  destinationKind: destination?.kind ?? null,
  key: row.key,
  bytes: row.bytes,
  sha256: row.sha256,
  manifest: parseJson(row.manifest),
  createdAt: row.createdAt.toISOString(),
  downloadUrl: `/api/backups/artifacts/${row.id}/download`,
});

export const toWireBackupRun = (
  row: RunRow,
  artifacts: ArtifactRow[],
  destinations?: Map<string, Pick<DestinationRow, "name" | "kind">>
): BackupRunWire => ({
  id: row.id,
  jobId: row.jobId,
  trigger: row.trigger,
  status: row.status,
  log: row.log,
  error: row.error,
  startedAt: row.startedAt.toISOString(),
  finishedAt: row.finishedAt?.toISOString() ?? null,
  artifacts: artifacts.map((artifact) =>
    toWireBackupArtifact(
      artifact,
      destinations?.get(artifact.destinationId)
    )
  ),
});

export const toWireBackupRestore = (
  row: RestoreRow
): BackupRestoreWire => ({
  id: row.id,
  artifactId: row.artifactId,
  jobId: row.jobId,
  status: row.status,
  log: row.log,
  error: row.error,
  startedAt: row.startedAt.toISOString(),
  finishedAt: row.finishedAt?.toISOString() ?? null,
});
