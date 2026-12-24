// DB timestamp columns materialize as Date; the JSON wire carries ISO
// strings. Rows cross the wire through explicit allowlists here: never
// spread a row, so a new secret column cannot leak by default.
import type {
  backupArtifacts,
  backupDestinations,
  backupJobs,
  backupRuns,
  deploymentLogs,
  repositories,
  stacks,
  stackEnvVars,
} from "@laber/db";
import { getRepoDir, isStackPresentInRoot } from "./config";
import type { RecipeMeta } from "./backups/types";

type RepositoryRow = typeof repositories.$inferSelect;
type StackRow = typeof stacks.$inferSelect;
type StackEnvVarRow = typeof stackEnvVars.$inferSelect;
type JobRow = typeof backupJobs.$inferSelect;
type DestinationRow = typeof backupDestinations.$inferSelect;
type RunRow = typeof backupRuns.$inferSelect;
type ArtifactRow = typeof backupArtifacts.$inferSelect;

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

export const toWireStack = (row: StackRow): StackWire => ({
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

export const toWireRepository = (row: RepositoryRow): RepositoryWire => ({
  id: row.id,
  name: row.name,
  url: row.url,
  branch: row.branch,
  stacksPath: row.stacksPath,
  lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  hasSshKey: Boolean(row.sshPrivateKey),
});

export type BackupJobLastRunWire = {
  id: string;
  status: RunRow["status"];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};

export type BackupJobWire = {
  id: string;
  stackId: string | null;
  stackName: string | null;
  destinationId: string | null;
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
  createdAt: string;
  updatedAt: string;
};

export type BackupArtifactWire = {
  id: string;
  runId: string;
  destinationId: string;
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
  }
): BackupJobWire => ({
  id: row.id,
  stackId: row.stackId,
  stackName: options.stackName,
  destinationId: row.destinationId,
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
});

export const toWireBackupDestination = (
  row: DestinationRow
): BackupDestinationWire => ({
  id: row.id,
  kind: row.kind,
  name: row.name,
  config: parseJson(row.config),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const toWireBackupArtifact = (
  row: ArtifactRow
): BackupArtifactWire => ({
  id: row.id,
  runId: row.runId,
  destinationId: row.destinationId,
  key: row.key,
  bytes: row.bytes,
  sha256: row.sha256,
  manifest: parseJson(row.manifest),
  createdAt: row.createdAt.toISOString(),
  downloadUrl: `/api/backups/artifacts/${row.id}/download`,
});

export const toWireBackupRun = (
  row: RunRow,
  artifacts: ArtifactRow[]
): BackupRunWire => ({
  id: row.id,
  jobId: row.jobId,
  trigger: row.trigger,
  status: row.status,
  log: row.log,
  error: row.error,
  startedAt: row.startedAt.toISOString(),
  finishedAt: row.finishedAt?.toISOString() ?? null,
  artifacts: artifacts.map(toWireBackupArtifact),
});
