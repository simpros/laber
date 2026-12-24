# Backups

Laber owns its backup engine instead of calling homelab shell scripts. A backup
job stores a recipe kind, a validated JSON config, an optional stack, and an
optional destination. Running a job writes one gzip tar archive per run.

## Tables

- `backup_jobs` — job definition (`recipe`, validated `config`, optional stack,
  optional destination, `enabled`, `schedule`, `keep_count`, `keep_days`,
  `backup_before_deploy`, and `backup_continue_on_failure`).
- `backup_destinations` — storage targets. Only the `local` kind exists today.
  The built-in `local` row is lazily created the first time destinations, jobs,
  or runs are used; local files always live under `${DATA_DIR}/backups/`.
- `backup_runs` — one row per run with trigger (`manual`, `schedule`, or
  `pre-deploy`), status, persisted log, error, and timestamps.
- `backup_artifacts` — archive metadata: destination, relative `key`, byte size,
  SHA-256 checksum, and the embedded manifest JSON.

## Recipes

Recipes live in `apps/server/src/lib/backups/recipes/`; adding one is a module
plus one registry line in `recipes/index.ts`. Every recipe validates its config
with valibot, logs each step, and returns staged files as in-memory
`{ name, bytes }` or on-disk `{ name, path }` entries that the service packs
into the archive. `container-files`, `exec-export`, and `volume-archive` store
Docker's raw tar stream as a nested `.tar` member
(`files/<container path>.tar` or `volumes/<volume>.tar`), preserving entry
metadata and links.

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
commands are argv-only. Archives are written with a streaming custom tar writer
plus Node's `zlib` gzip pipeline instead of `Bun.Archive`; this is a deliberate
deviation from LABER-98's acceptance criteria so file-backed and nested tar
payloads stream to disk with abort support while preserving Docker metadata.
Checksums use `Bun.CryptoHasher`.

## Scheduling

Enabled jobs with a non-empty `schedule` are registered with Bun's native
`Bun.cron` at boot and re-synced whenever a job is created, updated, enabled,
disabled, cleared, or deleted. Schedules are standard five-field cron
expressions (`minute hour day month weekday`, plus `@hourly`, `@daily`,
`@weekly`, `@monthly`, `@yearly` aliases) and are evaluated in the server
process timezone (the container TZ, UTC by default). Invalid expressions are
rejected with a validation error at create/update time. The drawer validates
schedules and previews the next fire time through the server
(`GET /api/backups/schedule/preview`) using `Bun.cron.parse` in that same
server timezone, and labels the readout with the timezone name.

A scheduled fire uses the same run lifecycle as a manual run with trigger
`schedule`. If the job already has an active run, the fire is skipped and
logged without creating a run row or queueing a later run. All archive paths
and timestamps remain computed the same way for every trigger.

## Retention

After a successful run, and only then, retention is enforced per job and per
destination when `keep_count` and/or `keep_days` are set. The newest
`keep_count` runs' artifacts are kept, and artifacts older than `keep_days`
days are removed; when both are set the stricter limit wins. Artifacts of a
currently active run are never deleted. Pruning removes the stored local file
under `${DATA_DIR}/backups/` (confined to that root, with empty parent
directories cleaned up) together with its `backup_artifacts` row, and appends a
log line with the pruned count and keys to the run log.

## Pre-deploy backups

Enabling `backup_before_deploy` on a job linked to a stack runs that job
sequentially before `deployStackByName` replaces anything, using trigger
`pre-deploy`. The deploy awaits each run to completion and keeps runs visible
in run history and activity. If a pre-deploy run fails, the deploy is blocked
with an error naming the job and run id and the failure is recorded in the
deployment log; setting `backup_continue_on_failure` logs a warning and lets
the deploy proceed instead. If a recipe needs a container that does not exist
yet (a stack's first deploy or a recovery deploy), the backup fails and blocks
the deploy unless `backup_continue_on_failure` is enabled. If a manual or
scheduled run of the same job is already active, the deploy waits for it to
finish and then runs the pre-deploy snapshot. Stacks without matching enabled
jobs deploy as before. S3 destinations and restore flows remain deferred.
