import { Database } from "bun:sqlite";
import { rmSync, statSync } from "fs";
import { join } from "path";
import * as v from "valibot";
import { db, repositories, stacks, coreConfig } from "@laber/db";
import type { BackupRecipe } from "../types";
import { parseRecipeConfig } from "./schema";

const configSchema = v.object({});

const toIso = (value: Date | null) => value?.toISOString() ?? null;

function redactArchivedEnvVars(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return raw;
    const redacted = parsed.map((entry) => {
      if (
        typeof entry !== "object" ||
        entry === null ||
        Array.isArray(entry)
      ) {
        return entry;
      }
      const record = entry as Record<string, unknown>;
      return record.isSecret === true ? { ...record, value: "" } : record;
    });
    return JSON.stringify(redacted);
  } catch {
    return raw;
  }
}

function redactArchivedSecrets(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return raw;
    const redacted = parsed.map((entry) => {
      if (
        typeof entry !== "object" ||
        entry === null ||
        Array.isArray(entry)
      ) {
        return entry;
      }
      return { ...(entry as Record<string, unknown>), value: "" };
    });
    return JSON.stringify(redacted);
  } catch {
    return raw;
  }
}

function sanitizeSnapshot(snapshotPath: string): void {
  let snapshot: Database | null = null;
  try {
    snapshot = new Database(snapshotPath);
    // Overwrite deleted/updated cells, then rebuild the file so no plaintext
    // secret remains in free pages or the freelist.
    snapshot.run("PRAGMA secure_delete = ON");
    snapshot.run(
      "UPDATE repositories SET ssh_private_key = NULL WHERE ssh_private_key IS NOT NULL"
    );
    snapshot.run("UPDATE core_config SET value = '' WHERE is_secret = 1");
    snapshot.run(
      "UPDATE stack_env_vars SET value = '' WHERE is_secret = 1"
    );
    snapshot.run("UPDATE stack_secrets SET value = ''");
    snapshot.run(
      "UPDATE account SET access_token = NULL, refresh_token = NULL, id_token = NULL, password = NULL"
    );
    snapshot.run("DELETE FROM session");
    snapshot.run("DELETE FROM verification");

    const archiveRows = snapshot
      .query("SELECT id, env_vars, secrets FROM stack_config_archive")
      .all() as Array<{
      id: string;
      env_vars: string;
      secrets: string;
    }>;
    const updateArchive = snapshot.query(
      "UPDATE stack_config_archive SET env_vars = ?, secrets = ? WHERE id = ?"
    );
    for (const row of archiveRows) {
      updateArchive.run(
        redactArchivedEnvVars(row.env_vars),
        redactArchivedSecrets(row.secrets),
        row.id
      );
    }
    snapshot.run("VACUUM");
  } finally {
    snapshot?.close();
  }
}

export const sqliteRecipe: BackupRecipe = {
  kind: "sqlite",
  label: "Laber database",
  description:
    "Creates a consistent SQLite snapshot via VACUUM INTO plus config.json with repositories (SSH key omitted), stacks, and core config keys (secret values redacted).",
  fields: [],
  parseConfig: (input) => parseRecipeConfig(configSchema, input, "sqlite"),
  async backup(ctx) {
    ctx.log("Snapshotting laber database...\n");
    const snapshotPath = join(ctx.workDir, "laber-snapshot.db");
    rmSync(snapshotPath, { force: true });
    db.$client.run("VACUUM INTO ?", [snapshotPath]);
    sanitizeSnapshot(snapshotPath);

    ctx.log("Writing config tables dump...\n");
    const [repos, stackRows, coreRows] = await Promise.all([
      db.select().from(repositories),
      db.select().from(stacks),
      db.select().from(coreConfig),
    ]);
    const configDump = {
      generatedAt: new Date().toISOString(),
      repositories: repos.map((repo) => ({
        id: repo.id,
        name: repo.name,
        url: repo.url,
        branch: repo.branch,
        stacksPath: repo.stacksPath,
        hasSshKey: Boolean(repo.sshPrivateKey),
        lastSyncedAt: toIso(repo.lastSyncedAt),
        createdAt: repo.createdAt.toISOString(),
        updatedAt: repo.updatedAt.toISOString(),
      })),
      stacks: stackRows.map((stack) => ({
        id: stack.id,
        repositoryId: stack.repositoryId,
        name: stack.name,
        relativePath: stack.relativePath,
        composeFile: stack.composeFile,
        status: stack.status,
        networkName: stack.networkName,
        pinnedCommit: stack.pinnedCommit,
        deployedPinCommit: stack.deployedPinCommit,
        createdAt: stack.createdAt.toISOString(),
        updatedAt: stack.updatedAt.toISOString(),
      })),
      coreConfig: coreRows.map((row) => ({
        key: row.key,
        value: row.isSecret ? null : row.value,
        isSecret: row.isSecret,
        updatedAt: row.updatedAt.toISOString(),
      })),
    };

    const configBytes = new TextEncoder().encode(
      `${JSON.stringify(configDump, null, 2)}\n`
    );
    ctx.log(
      `Snapshotted database (${statSync(snapshotPath).size} bytes) and config tables.\n`
    );
    return {
      files: [
        { name: "db/laber.db", path: snapshotPath },
        { name: "config.json", bytes: configBytes },
      ],
    };
  },
};
