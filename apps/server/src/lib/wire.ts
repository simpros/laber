// DB timestamp columns materialize as Date; the JSON wire carries ISO
// strings. Rows cross the wire through explicit allowlists here: never
// spread a row, so a new secret column cannot leak by default.
import type {
  deploymentLogs,
  repositories,
  stacks,
  stackEnvVars,
} from "@laber/db";
import { getRepoDir, isStackPresentInRoot } from "./config";

type RepositoryRow = typeof repositories.$inferSelect;
type StackRow = typeof stacks.$inferSelect;
type StackEnvVarRow = typeof stackEnvVars.$inferSelect;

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
