import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "fs";
import { fileURLToPath } from "url";
import { join } from "path";

const migrationsDir = fileURLToPath(
  new URL("../drizzle", import.meta.url)
);

function applyMigration(db: Database, sql: string): void {
  for (const statement of sql.split("--> statement-breakpoint")) {
    const trimmed = statement.trim();
    if (trimmed !== "") db.run(trimmed);
  }
}

function readMigration(folder: string): string {
  return readFileSync(
    join(migrationsDir, folder, "migration.sql"),
    "utf8"
  );
}

describe("hosts migration", () => {
  it("keeps existing stacks local and refuses deleting a referenced host", () => {
    const folders = readdirSync(migrationsDir).sort();
    const target = folders.findIndex((folder) =>
      readMigration(folder).includes("CREATE TABLE `hosts`")
    );
    expect(target).toBeGreaterThan(0);
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    for (const folder of folders.slice(0, target)) {
      applyMigration(db, readMigration(folder));
    }
    db.run(
      "INSERT INTO repositories (id, name, url, created_at, updated_at) VALUES ('r1','repo','https://example.com/x.git',1,1)"
    );
    db.run(
      "INSERT INTO stacks (id, repository_id, name, relative_path, created_at, updated_at) VALUES ('s1','r1','web','stacks/web',1,1)"
    );
    applyMigration(db, readMigration(folders[target]!));

    expect(db.query("SELECT id, host_id FROM stacks").all()).toEqual([
      { id: "s1", host_id: null },
    ]);
    db.run(
      "INSERT INTO hosts (id, name, ssh_host, ssh_user, created_at, updated_at) VALUES ('h1','box','10.0.0.2','deploy',1,1)"
    );
    expect(
      db.query("SELECT ssh_port, remote_root FROM hosts").all()
    ).toEqual([{ ssh_port: 22, remote_root: "/opt/laber" }]);
    db.run("UPDATE stacks SET host_id = 'h1' WHERE id = 's1'");
    expect(() => db.run("DELETE FROM hosts WHERE id = 'h1'")).toThrow(
      /FOREIGN KEY/
    );
    db.close();
  });
});

describe("backup migration", () => {
  it("backfills job destinations, preserves runs and artifacts, and drops destination_id", () => {
    const folders = readdirSync(migrationsDir).sort();
    const target = folders.findIndex((folder) =>
      readMigration(folder).includes("CREATE TABLE `backup_restores`")
    );
    expect(target).toBeGreaterThan(0);
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    for (const folder of folders.slice(0, target)) {
      applyMigration(
        db,
        readFileSync(join(migrationsDir, folder, "migration.sql"), "utf8")
      );
    }
    db.run(
      "INSERT INTO backup_destinations (id, kind, name, config, created_at, updated_at) VALUES ('d-local','local','local','{}',1,1)"
    );
    db.run(
      "INSERT INTO backup_destinations (id, kind, name, config, created_at, updated_at) VALUES ('d-second','local','second','{}',2,2)"
    );
    db.run(
      "INSERT INTO backup_jobs (id, stack_id, destination_id, name, enabled, schedule, recipe, config, keep_count, keep_days, backup_before_deploy, backup_continue_on_failure, created_at, updated_at) VALUES ('j1', NULL, 'd-local', 'job1', 1, NULL, 'sqlite', '{}', NULL, NULL, 0, 0, 10, 10)"
    );
    db.run(
      "INSERT INTO backup_jobs (id, stack_id, destination_id, name, enabled, schedule, recipe, config, keep_count, keep_days, backup_before_deploy, backup_continue_on_failure, created_at, updated_at) VALUES ('j2', NULL, NULL, 'job2', 1, NULL, 'sqlite', '{}', NULL, NULL, 0, 0, 11, 11)"
    );
    db.run(
      "INSERT INTO backup_jobs (id, stack_id, destination_id, name, enabled, schedule, recipe, config, keep_count, keep_days, backup_before_deploy, backup_continue_on_failure, created_at, updated_at) VALUES ('j3', NULL, 'd-second', 'job3', 1, NULL, 'sqlite', '{}', NULL, NULL, 0, 0, 12, 12)"
    );
    db.run(
      "INSERT INTO backup_runs (id, job_id, trigger, status, log, error, started_at, finished_at) VALUES ('r1','j1','manual','success','log text',NULL,100,200)"
    );
    db.run(
      "INSERT INTO backup_artifacts (id, run_id, destination_id, key, bytes, sha256, manifest, created_at) VALUES ('a1','r1','d-local','job1/k.tar.gz',5,'abc','{}',300)"
    );
    const latest = folders[target]!;
    db.run("BEGIN");
    try {
      applyMigration(
        db,
        readFileSync(join(migrationsDir, latest, "migration.sql"), "utf8")
      );
      db.run("COMMIT");
    } catch (error) {
      db.run("ROLLBACK");
      throw error;
    }

    const columns = (
      db.query("PRAGMA table_info(backup_jobs)").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(columns).not.toContain("destination_id");
    expect(
      db
        .query(
          "SELECT job_id, destination_id FROM backup_job_destinations ORDER BY job_id"
        )
        .all()
    ).toEqual([
      { job_id: "j1", destination_id: "d-local" },
      { job_id: "j3", destination_id: "d-second" },
    ]);
    expect(
      db.query("SELECT id, job_id, log FROM backup_runs").all()
    ).toEqual([{ id: "r1", job_id: "j1", log: "log text" }]);
    expect(
      db.query("SELECT id, run_id, key FROM backup_artifacts").all()
    ).toEqual([{ id: "a1", run_id: "r1", key: "job1/k.tar.gz" }]);
    expect(
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='backup_restores'"
        )
        .all()
    ).toEqual([{ name: "backup_restores" }]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  });
});

describe("deployed commit migration", () => {
  it("leaves existing stacks without a recorded deploy", () => {
    const folders = readdirSync(migrationsDir).sort();
    const target = folders.findIndex((folder) =>
      readMigration(folder).includes("`deployed_commit`")
    );
    expect(target).toBeGreaterThan(0);
    const db = new Database(":memory:");
    for (const folder of folders.slice(0, target)) {
      applyMigration(db, readMigration(folder));
    }
    db.run(
      "INSERT INTO repositories (id, name, url, created_at, updated_at) VALUES ('r1','repo','https://example.com/x.git',1,1)"
    );
    db.run(
      "INSERT INTO stacks (id, repository_id, name, relative_path, status, created_at, updated_at) VALUES ('s1','r1','web','stacks/web','deployed',1,1)"
    );
    applyMigration(db, readMigration(folders[target]!));

    expect(
      db
        .query(
          "SELECT id, status, deployed_commit, deployed_at FROM stacks"
        )
        .all()
    ).toEqual([
      {
        id: "s1",
        status: "deployed",
        deployed_commit: null,
        deployed_at: null,
      },
    ]);
    db.close();
  });
});
