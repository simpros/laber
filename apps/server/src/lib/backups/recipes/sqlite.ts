import { chmodSync, rmSync, statSync } from "fs";
import { join } from "path";
import * as v from "valibot";
import { db, repositories, stacks, coreConfig } from "@laber/db";
import type { BackupRecipe } from "../types";
import { parseRecipeConfig } from "./schema";

const configSchema = v.object({});

const toIso = (value: Date | null) => value?.toISOString() ?? null;

export const sqliteRecipe: BackupRecipe = {
  kind: "sqlite",
  label: "Laber database",
  description:
    "Creates a full SQLite snapshot via VACUUM INTO plus a config.json summary. The archive contains laber credentials (owner password hash, SSH keys, core secrets, stack env vars and stack secrets); store it securely.",
  fields: [],
  parseConfig: (input) => parseRecipeConfig(configSchema, input, "sqlite"),
  async backup(ctx) {
    ctx.log("Snapshotting laber database...\n");
    const snapshotPath = join(ctx.workDir, "laber-snapshot.db");
    rmSync(snapshotPath, { force: true });
    db.$client.run("VACUUM INTO ?", [snapshotPath]);
    chmodSync(snapshotPath, 0o600);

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
