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
  restore?: (ctx: BackupRecipeContext) => Promise<void>;
  redactConfig?: (config: unknown) => unknown;
};
