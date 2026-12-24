import type { ContainerInfo } from "../types";
import type { backupJobs } from "@laber/db";
import type { BackupFile } from "./archive";

export type BackupJobRow = typeof backupJobs.$inferSelect;

export type BackupDockerHelpers = {
  getArchive: (
    container: string,
    containerPath: string,
    destPath: string
  ) => Promise<void>;
  exec: (
    container: string,
    argv: string[],
    user?: string
  ) => Promise<{ exitCode: number; output: string }>;
  volumeExists: (volume: string) => Promise<boolean>;
  captureVolume: (
    volume: string,
    helperImage: string,
    destPath: string
  ) => Promise<void>;
  putArchive: (
    container: string,
    containerPath: string,
    tarPath: string
  ) => Promise<void>;
  restoreVolume: (
    volume: string,
    helperImage: string,
    tarPath: string
  ) => Promise<void>;
  stop: (container: string) => Promise<boolean | void>;
  start: (container: string) => Promise<void>;
};

export type BackupRecipeContext = {
  job: BackupJobRow;
  stack: { id: string; name: string; relativePath: string } | null;
  containers: ContainerInfo[];
  config: unknown;
  log: (chunk: string) => void;
  signal: AbortSignal;
  workDir: string;
  docker: BackupDockerHelpers;
};

export type BackupManifest = {
  schemaVersion: number;
  job: { id: string; name: string };
  stack: {
    id: string;
    name: string;
    relativePath: string;
    composeFile?: string | null;
  } | null;
  recipe: string;
  config: unknown;
  createdAt: string;
  imageRefs: string[];
  compose: string | null;
  files: Array<{ path: string; bytes: number; sha256: string }>;
  laberVersion: string;
  details?: Record<string, unknown>;
};

export type BackupRestoreArtifact = {
  id: string;
  runId: string;
  destinationId: string;
  key: string;
  bytes: number;
  sha256: string;
  manifest: BackupManifest;
};

export type BackupRestoreContext = BackupRecipeContext & {
  manifest: BackupManifest;
  artifact: BackupRestoreArtifact;
  archiveDir: string;
  restore: { id: string; force: boolean };
};

export type BackupRecipeOutput = {
  files: BackupFile[];
  manifest?: Record<string, unknown>;
  imageRefs?: string[];
};

export type RecipeFieldKind = "text" | "string-list" | "boolean";

export type RecipeFieldMeta = {
  name: string;
  label: string;
  kind: RecipeFieldKind;
  required: boolean;
  placeholder?: string;
  help?: string;
  defaultValue?: string | string[] | boolean;
};

export type RecipeMeta = {
  kind: string;
  label: string;
  description: string;
  fields: RecipeFieldMeta[];
};

export type BackupRecipe = RecipeMeta & {
  parseConfig: (input: unknown) => unknown;
  backup: (ctx: BackupRecipeContext) => Promise<BackupRecipeOutput>;
  restore?: (ctx: BackupRestoreContext) => Promise<void>;
  validateRestore?: (config: unknown) => void;
  redactConfig?: (config: unknown) => unknown;
};
