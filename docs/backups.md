# Backups

Laber owns its backup engine instead of calling homelab shell scripts. A backup
job stores a recipe kind, a validated JSON config, an optional stack, and zero
or more destinations. Running a job writes one gzip tar archive and fans it out
to every configured destination. Restores are explicit operations that run a
recipe's restore flow from a stored artifact after checksum and identity
checks.

## Tables

- `backup_jobs` — job definition (`recipe`, validated `config`, optional stack,
  `enabled`, `schedule`, `keep_count`, `keep_days`, `backup_before_deploy`, and
  `backup_continue_on_failure`).
- `backup_destinations` — storage targets (`local` or `s3`). The built-in
  `local` row is lazily created the first time destinations, jobs, or runs are
  used; local files always live under `${DATA_DIR}/backups/`. Name is unique.
- `backup_job_destinations` — many-to-many join between jobs and destinations.
  A job with no linked destinations falls back to the built-in `local`
  destination.
- `backup_runs` — one row per run with trigger (`manual`, `schedule`, or
  `pre-deploy`), status, persisted log, error, and timestamps.
- `backup_artifacts` — one row per destination written for a run: destination,
  `key`, byte size, SHA-256 checksum, and the embedded manifest JSON.
- `backup_restores` — restore audit rows with artifact, job, status
  (`running`, `success`, or `error`), persisted log, error, and timestamps.

## Destinations

`local` destinations write under `${DATA_DIR}/backups/`. S3-compatible
destinations are validated with this config shape:

```json
{
  "endpoint": "https://<account>.r2.cloudflarestorage.com",
  "bucket": "laber-backups",
  "region": "auto",
  "accessKeyId": "…",
  "secretAccessKey": "…",
  "sessionToken": "optional",
  "prefix": "laber/backups",
  "pathStyle": true
}
```

`endpoint` and `bucket` are required; `region` defaults to `us-east-1`;
`prefix` is normalized by trimming leading/trailing slashes, collapsing
repeated slashes, and rejecting `.` or `..` segments. `pathStyle` defaults to
`true` (mapped to Bun's virtual-hosted-style option turned off) for MinIO and
most S3-compatible services. All S3 traffic goes through
`apps/server/src/lib/backups/destinations/s3.ts` using native `Bun.S3Client`;
there is no AWS CLI or rclone dependency.

`secretAccessKey` and `sessionToken` are never returned by the API. Wire
responses expose `hasSecret` and `hasSessionToken` instead. Updating a
destination without new secret values preserves the stored ones.

`POST /api/backups/destinations/:id/test` performs a real probe round trip
(write, read back, delete a small object under the prefix) and returns
`{ ok, message }`. Errors from bad endpoints, credentials, or buckets are
reported in `message`.

## Multi-destination runs

A job fans out each run to every linked destination. Each successful
destination gets its own `backup_artifacts` row with that destination's `key`,
byte count, checksum, and manifest. Local archives stay under
`${DATA_DIR}/backups/`; S3 archives are staged locally in `${DATA_DIR}/tmp/`
and removed after upload. Object keys mirror the local layout with the
destination prefix applied:

```text
<prefix>/<job>/<timestamp>-<runId>/<job>-<timestamp>.tar.gz
```

S3 uploads are verified against the expected size and SHA-256 by reading the
object back. If one destination fails, the run status is `error`, the error
and log name the failing destination, successful artifacts stay recorded, and
retention still runs for what succeeded.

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

Archives are staged under `${DATA_DIR}/tmp/`, then written to each
destination. Local archives use
`${DATA_DIR}/backups/<job>/<timestamp>-<runId>/<job>-<timestamp>.tar.gz` using
a partial file and rename. Archive files are `0600` inside `0700` directories;
the sqlite archive contains credentials. Every archive contains `manifest.json`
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

After a run with at least one successful artifact, retention is enforced per
job and independently per destination when `keep_count` and/or `keep_days` are
set. For each destination, the newest `keep_count` runs' artifacts are kept,
and artifacts older than `keep_days` days are removed; when both are set the
stricter limit wins. Artifacts of a currently active run are never deleted.
Pruning removes the stored local file under `${DATA_DIR}/backups/` (confined to
that root, with empty parent directories cleaned up) or the S3 object, together
with its `backup_artifacts` row, and appends a log line with the pruned count
and keys to the run log.

## Restores

`POST /api/backups/artifacts/:id/restore` is explicit only — restores never run
automatically. The body may contain `{ "force": true }` to override drift
between the archive manifest and the current job/stack identity. Before any
container is touched, the server:

1. resolves the source (local file or S3 download into a temporary workdir),
2. verifies the archive byte count and SHA-256 against the artifact row,
3. extracts the archive and reads `manifest.json`,
4. verifies the artifact's job, recipe, and target stack name still match the
   current job and stack,
5. refuses when the target stack's containers are missing, and validates the
   recipe's restore prerequisites.

Concurrent restores, and a restore concurrent with a backup run on the same
stack or artifact, fail with a conflict. Restore attempts are persisted in
`backup_restores` and surfaced in the activity log. The archive and work
directory are cleaned up after the restore.

| Kind              | Restore behavior                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `container-files` | Stops the configured `stop` containers (or the recipe's `container` when `stop` is empty), puts each `files/<path>.tar` back into its container at the original path, then restarts. |
| `exec-export`     | Requires `config.restore` (`argv`, `paths`, optional `user`). Places captured files at `paths`, runs `argv` with the restore user or recipe user, then verifies the exit code.       |
| `volume-archive`  | Verifies the Docker volume exists, stops `stop` containers, streams `volumes/<volume>.tar` back into the volume via a helper container, then restarts in a finally step.             |
| `sqlite`          | Refused through the API; restore manually with the procedure below.                                                                                                                  |

### Restoring the SQLite archive

The `sqlite` archive contains laber's live database, including the owner
password hash, SSH keys, core config values, stack env vars, and stack
secrets. It cannot be restored through the running API. Restore it manually
while laber is stopped:

1. Download or copy the archive and extract it in a private temporary directory.
2. Stop the laber server (and any process using the database).
3. Back up the current `laber.db`, `laber.db-wal`, and `laber.db-shm` files.
4. Copy `db/laber.db` from the extracted archive to `${DATA_DIR}/laber.db`
   with mode `0600`.
5. Remove `${DATA_DIR}/laber.db-wal` and `${DATA_DIR}/laber.db-shm` so SQLite
   does not replay the old WAL over the restored database.
6. Start laber and verify the owner sign-in and stack configuration.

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
jobs deploy as before.
