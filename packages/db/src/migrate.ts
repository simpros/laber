import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { dirname, resolve } from "path";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { db } from "./client";

function resolveMigrationsFolder(): string {
  if (process.env.MIGRATIONS_FOLDER) {
    return resolve(process.env.MIGRATIONS_FOLDER);
  }
  const candidates = [
    // Source tree (packages/db/src/migrate.ts) and the image layout where
    // packages/db/drizzle is copied next to the compiled binary
    // (/app/apps/server/drizzle).
    fileURLToPath(new URL("../drizzle", import.meta.url).href),
    // Compiled binary at <app>/dist/laber-server with the source tree kept
    // alongside (<app>/src, <app>/package.json) or the monorepo layout.
    resolve(dirname(process.execPath), "../drizzle"),
    resolve(dirname(process.execPath), "../../../packages/db/drizzle"),
    resolve(process.cwd(), "drizzle"),
    resolve(process.cwd(), "packages/db/drizzle"),
    resolve(process.cwd(), "../packages/db/drizzle"),
    resolve(process.cwd(), "../../packages/db/drizzle"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return resolve(candidates[0]!);
}

export function runMigrations() {
  const migrationsFolder = resolveMigrationsFolder();

  migrate(db, { migrationsFolder });
}
