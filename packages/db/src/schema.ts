import {
  primaryKey,
  sqliteTable,
  text,
  integer,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";

export * from "./auth-schema";

export const repositories = sqliteTable("repositories", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  name: text("name").notNull(),
  url: text("url").notNull(),
  branch: text("branch").notNull().default("main"),
  sshPrivateKey: text("ssh_private_key"),
  stacksPath: text("stacks_path").notNull().default("stacks"),
  lastSyncedAt: integer("last_synced_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const hosts = sqliteTable("hosts", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  name: text("name").notNull().unique(),
  sshHost: text("ssh_host").notNull(),
  sshPort: integer("ssh_port").notNull().default(22),
  sshUser: text("ssh_user").notNull(),
  sshPrivateKey: text("ssh_private_key"),
  remoteRoot: text("remote_root").notNull().default("/opt/laber"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const stacks = sqliteTable("stacks", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  repositoryId: text("repository_id")
    .notNull()
    .references(() => repositories.id, { onDelete: "cascade" }),
  name: text("name").notNull().unique(),
  relativePath: text("relative_path").notNull(),
  composeFile: text("compose_file")
    .notNull()
    .default("docker-compose.yaml"),
  status: text("status", {
    enum: ["discovered", "deployed", "stopped", "error"],
  })
    .notNull()
    .default("discovered"),
  networkName: text("network_name"),
  pinnedCommit: text("pinned_commit"),
  deployedPinCommit: text("deployed_pin_commit"),
  // Unlike deployedPinCommit, both survive a stop and a failed deploy.
  deployedCommit: text("deployed_commit"),
  deployedAt: integer("deployed_at", { mode: "timestamp" }),
  // Null is the machine laber runs on.
  hostId: text("host_id").references(() => hosts.id),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Wire vocabulary lives with the column that defines it.
export type StackStatus = (typeof stacks.$inferSelect)["status"];

export const stackEnvVars = sqliteTable("stack_env_vars", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  stackId: text("stack_id")
    .notNull()
    .references(() => stacks.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  value: text("value").notNull(),
  isSecret: integer("is_secret", { mode: "boolean" })
    .notNull()
    .default(false),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const coreConfig = sqliteTable("core_config", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  key: text("key").notNull().unique(),
  value: text("value").notNull(),
  isSecret: integer("is_secret", { mode: "boolean" })
    .notNull()
    .default(false),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const stackSecrets = sqliteTable("stack_secrets", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  stackId: text("stack_id")
    .notNull()
    .references(() => stacks.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  value: text("value").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const stackConfigArchive = sqliteTable(
  "stack_config_archive",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => nanoid()),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    relativePath: text("relative_path").notNull(),
    name: text("name").notNull(),
    envVars: text("env_vars").notNull().default("[]"),
    secrets: text("secrets").notNull().default("[]"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("stack_config_archive_identity_idx").on(
      table.repositoryId,
      table.relativePath
    ),
  ]
);

export const deploymentLogs = sqliteTable("deployment_logs", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  stackId: text("stack_id").references(() => stacks.id, {
    onDelete: "set null",
  }),
  isCore: integer("is_core", { mode: "boolean" }).notNull().default(false),
  action: text("action").notNull(),
  status: text("status", { enum: ["running", "success", "error"] })
    .notNull()
    .default("running"),
  output: text("output"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const backupDestinations = sqliteTable("backup_destinations", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  kind: text("kind", { enum: ["local", "s3"] })
    .notNull()
    .default("local"),
  name: text("name").notNull().unique(),
  config: text("config").notNull().default("{}"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const backupJobs = sqliteTable("backup_jobs", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  stackId: text("stack_id").references(() => stacks.id, {
    onDelete: "set null",
  }),
  name: text("name").notNull().unique(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  schedule: text("schedule"),
  recipe: text("recipe").notNull(),
  config: text("config").notNull().default("{}"),
  keepCount: integer("keep_count"),
  keepDays: integer("keep_days"),
  backupBeforeDeploy: integer("backup_before_deploy", {
    mode: "boolean",
  })
    .notNull()
    .default(false),
  backupContinueOnFailure: integer("backup_continue_on_failure", {
    mode: "boolean",
  })
    .notNull()
    .default(false),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const backupRuns = sqliteTable("backup_runs", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  jobId: text("job_id")
    .notNull()
    .references(() => backupJobs.id, { onDelete: "cascade" }),
  trigger: text("trigger", {
    enum: ["manual", "schedule", "pre-deploy"],
  })
    .notNull()
    .default("manual"),
  status: text("status", { enum: ["running", "success", "error"] })
    .notNull()
    .default("running"),
  log: text("log").notNull().default(""),
  error: text("error"),
  startedAt: integer("started_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  finishedAt: integer("finished_at", { mode: "timestamp" }),
});

export type BackupRunTrigger = (typeof backupRuns.$inferSelect)["trigger"];

export const backupArtifacts = sqliteTable("backup_artifacts", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  runId: text("run_id")
    .notNull()
    .references(() => backupRuns.id, { onDelete: "cascade" }),
  destinationId: text("destination_id")
    .notNull()
    .references(() => backupDestinations.id, { onDelete: "restrict" }),
  key: text("key").notNull(),
  bytes: integer("bytes").notNull(),
  sha256: text("sha256").notNull(),
  manifest: text("manifest").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const backupJobDestinations = sqliteTable(
  "backup_job_destinations",
  {
    jobId: text("job_id")
      .notNull()
      .references(() => backupJobs.id, { onDelete: "cascade" }),
    destinationId: text("destination_id")
      .notNull()
      .references(() => backupDestinations.id, { onDelete: "restrict" }),
  },
  (table) => [primaryKey({ columns: [table.jobId, table.destinationId] })]
);

export const backupRestores = sqliteTable("backup_restores", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => nanoid()),
  artifactId: text("artifact_id")
    .notNull()
    .references(() => backupArtifacts.id, { onDelete: "cascade" }),
  jobId: text("job_id").references(() => backupJobs.id, {
    onDelete: "set null",
  }),
  status: text("status", { enum: ["running", "success", "error"] })
    .notNull()
    .default("running"),
  log: text("log").notNull().default(""),
  error: text("error"),
  startedAt: integer("started_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  finishedAt: integer("finished_at", { mode: "timestamp" }),
});
