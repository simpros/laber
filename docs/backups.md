# Backups

Laber owns its backup engine instead of calling homelab shell scripts. A backup
job stores a recipe kind, a validated JSON config, an optional stack, and an
optional destination. Running a job writes one gzip tar archive per run.

## Tables

- `backup_jobs` — job definition (`recipe`, validated `config`, optional stack,
  optional destination, `enabled`, and reserved `schedule`/`keep_count`/`keep_days`
  columns for later tickets).
- `backup_destinations` — storage targets. Only the `local` kind exists today.
  The built-in `local` row is lazily created the first time destinations, jobs,
  or runs are used; local files always live under `${DATA_DIR}/backups/`.
- `backup_runs` — one row per manual run, with status, persisted log, error, and
  timestamps.
- `backup_artifacts` — archive metadata: destination, relative `key`, byte size,
  SHA-256 checksum, and the embedded manifest JSON.

## Recipes

Recipes live in `apps/server/src/lib/backups/recipes/`; adding one is a module
plus one registry line in `recipes/index.ts`. Every recipe validates its config
with valibot, logs each step, and returns staged files (`{ name, bytes }`) that
the service packs into the archive.

| Kind              | Captures                                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `container-files` | Paths from a container via Docker archive, optionally stopping containers and restarting them in a finally step.                                                                                  |
| `exec-export`     | Runs argv in a container without a shell, creates output directories as the configured user unless disabled, verifies required paths, captures output paths, then removes them in a finally step. |
| `volume-archive`  | Streams a Docker volume through a read-only helper container (`alpine:3` by default) using `Bun.spawn`.                                                                                           |
| `sqlite`          | Runs `VACUUM INTO` for a full laber database snapshot (including the owner password hash, SSH keys, core config values, stack env vars and stack secrets) plus a `config.json` summary.           |

## Archive layout

Archives are staged under `${DATA_DIR}/tmp/`, then written to
`${DATA_DIR}/backups/<job>/<timestamp>-<runId>/<job>-<timestamp>.tar.gz` using a
partial file and rename. Archive files are `0600` inside `0700` directories; the
sqlite archive contains credentials. Every archive contains `manifest.json`
(`schemaVersion: 1`, job/stack name, stack compose content when the job is
linked to a stack, recipe and redacted config, createdAt, image refs, file list
with sizes/checksums, laber version) alongside the recipe files. `exec-export`
argv is redacted in the manifest and only the executable is logged. Docker
commands are argv-only; archives use `Bun.Archive` and checksums use
`Bun.CryptoHasher`. Scheduling, retention pruning, S3, and restore flows are
deferred to LABER-99/100.
