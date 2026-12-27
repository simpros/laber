# laber

Homelab stack manager: an **Elysia API** (`apps/server`) plus a **React SPA**
(`apps/web`), sharing a typed Eden client (`packages/api-client`) and a
**SQLite-only** Drizzle store (`packages/db`).

## Quickstart (dev, zero external services)

Requirements: Bun (pinned by `packageManager` in `package.json`).

```sh
export KIT_NPM_TOKEN=...   # read token for the private @prosen GitLab npm registry (.npmrc)
bun install
cp .env.example .env   # then set BETTER_AUTH_SECRET
bun run dev            # api on :3001, web on :5173 (/api proxied to the api)
```

`KIT_NPM_TOKEN` is required for `bun install` and image builds because the
server's compile toolchain lives in the private `@prosen` npm registry; CI
reads it from the `KIT_NPM_TOKEN` repository secret.

Open the web dev server; on a fresh database you land on `/setup` to create
the first admin, then `/login`.

## Layout

- `apps/server` — Bun + Elysia API. `bun run dev` in the package runs
  `src/index.ts` (migrations + listen on `PORT`, default 3001). When
  `WEB_ROOT` points at a built SPA directory it serves the static files and
  falls back to `index.html` for non-API GET/HEAD routes.
- `apps/web` — Vite + React 19 SPA (TanStack Router/Query, Tailwind v4).
  `bun run dev` / `bun run build` / `bun run preview` (`:3000`); dev and
  preview proxy `/api` to the API.
- root `Dockerfile` — one combined image (`ghcr.io/simpros/laber`) with the
  API, the built `apps/web/build` served via `WEB_ROOT`, and the distroless
  Bun runtime carrying `git`, `ssh`, and Docker CLI + Compose; `/data`
  volume, one exposed port (`3001`).
- `packages/db` — Drizzle + `bun-sqlite`, migrations in `packages/db/drizzle`.
- `packages/api-client` — typed Eden client over the server's app type.
- `packages/auth`, `packages/ui`, `packages/logging` — shared auth, React
  components, logging.

## Environment

SQLite only. `.env.example` is the full list; when a value is unset,
the default in code applies (`packages/db/src/paths.ts`,
`apps/server/src/index.ts`, `apps/web/vite.config.ts`):

- `DATABASE_PATH` / `DATA_DIR` — SQLite file and data dir.
- `HOST_DATA_DIR` — host Docker path whose `core/dynamic` directory is bind-mounted into Traefik at `/etc/traefik/dynamic` (defaults to `/data`).
- `SECRET_FILE_ROOTS` — colon-separated absolute roots allowed for compose `secrets[].file` paths, in addition to each stack's own directory (defaults to `/opt/stacks`). Relative secret paths must stay inside the stack directory; symlink escapes and lexical `..` escapes are rejected.
- `BETTER_AUTH_SECRET` (required), `BETTER_AUTH_BASE_URL`.
- `PORT` (server, default 3001), `WEB_ROOT` (built SPA directory served by the server; unset or missing serves API only), `LABER_API_URL` (web dev/preview `/api` proxy).

## Stack config archive

When a sync removes a stack, its env vars and secrets are archived in
`stack_config_archive`, keyed by repository and stack relative path, and its
managed secret files are removed. The archive holds plaintext secrets and
expires after 30 days. It is restored automatically only when a stack returns
at the same relative path; renaming a stack directory archives the config
under the old path and does not migrate it to the new path.

## External hosts

A stack runs on the machine laber runs on unless it is assigned to an external
host. Add hosts on the Hosts page, then pick one with "Change host" in the More
menu of a stack that is not running. laber then deploys and controls it over
SSH: no agent runs on the host, and repositories stay cloned in laber. The host needs:

- SSH key authentication for the configured user (IPv4 address or DNS name).
- `docker` and `docker compose` usable by that user without `sudo`.
- A POSIX `sh`, coreutils and `tar` on the user's `PATH`.
- A remote root (default `/opt/laber`) that the user can write to, e.g.
  `sudo install -d -o deploy -g deploy /opt/laber`.
- Any `external: true` network the stack uses: `docker network create <name>`.

Under the remote root, `stacks/<name>` holds the stack's tracked repository
files and `secrets/<stack id>` its secret files. Deploy, redeploy, pull, restart
and stop copy the repository files again; files that laber did not copy, such as
data in relative bind mounts, are left alone. If a deploy fails after compose
starts, laber restores the previous secret files and runs `docker compose down`.

Traefik routing and backups do not cover external hosts; reach those stacks
through their published ports. The host key is stored on first connection in
`<DATA_DIR>/ssh/known_hosts`; remove its line there after reinstalling a host.

## Verification

```sh
bun run lint
bun run verify:toolchain
bun run check
bun run test
bun run build
bun run test:e2e   # temp SQLite DB in apps/web/tests/.data, no external services
```

## Prod (Docker)

```sh
export BETTER_AUTH_SECRET=...   # required
docker compose -f docker-compose.prod.yml up -d
```

- One container (`laber`) serving both the SPA and `/api/*` on
  `http://localhost:3001`.
- SQLite lives in the `laber_data` volume (`/data/laber.db`); the server runs
  migrations automatically, so an empty volume is the normal first boot.
- The server needs `/var/run/docker.sock` to manage stacks.
- The System page asks `ghcr.io` for the latest published version, without
  credentials. If the registry is unreachable, only that check fails.
- For each stack, laber asks the registries of its images whether a tag has a
  newer digest than the image on the stack's host, at most every 10 minutes per
  stack. It uses the `auth` entries of its Docker `config.json`
  (`DOCKER_CONFIG`, default `~/.docker`), not credential helpers. Images it
  cannot check are not reported.
- The System page can also install that version: laber pulls the image, then a
  detached `laber-update-<version>-<timestamp>` container rewrites the version
  pin and runs `docker compose up -d --no-deps` for the service. This needs a
  single compose file with one of the pins below, `DATA_DIR` bind-mounted from
  the same host path, and no variables other than `ROOT_DOMAIN`,
  `BETTER_AUTH_SECRET`, `LABER_DATA_DIR` and, for the env pin, `LABER_VERSION`,
  including variables passed through by name without a value.
  The laber service must not use `env_file`.
  Other setups, including `docker-compose.prod.yml` with its `latest` tag and
  named volume, are updated on the host.
  The log is in `<DATA_DIR>/system/update.log`.
  - **Env pin (recommended):** the compose file stays static and only the
    `LABER_VERSION=` line of the env file changes:

    ```yaml
    image: ghcr.io/simpros/laber:${LABER_VERSION:?LABER_VERSION is required}
    ```

    ```sh
    # laber/environment.env contains LABER_VERSION=<version>
    docker compose -f laber/docker-compose.yaml --env-file laber/environment.env up -d
    ```

    Pass exactly one `--env-file`, in the compose file's directory or below it,
    with one `LABER_VERSION=<version>` line that matches the running version.
    Renovate no longer manages the laber version in this form. When you switch
    from a literal pin, add `--force-recreate` once: Compose does not update
    the env file path it recorded on a container that is otherwise unchanged.

  - **Literal pin:** with `image: ghcr.io/simpros/laber:<version>`, the update
    edits the compose file itself. If the file is tracked in git, that leaves an
    uncommitted change for you to commit.
- Set `HOST_DATA_DIR` to the host path holding your Traefik dynamic config
  (`<HOST_DATA_DIR>/core/dynamic` is mounted into the core proxy); the default
  is `/data`, which must exist on the Docker host rather than only inside the
  container.
- `docker-compose.prod.yml` also mounts `<HOST_DATA_DIR>/core/dynamic` into
  laber at the same path, so the Traefik page can manage its `.yml`/`.yaml`
  files. laber runs as uid 1001 and needs write access to that directory:
  `sudo install -d -o 1001 -g 1001 /data/core/dynamic`.
  If Traefik was never deployed from an existing `laber_data` volume, Docker
  creates `core` in that volume as root; `chown 1001:1001` it once.
- Build the combined image locally with
  `KIT_NPM_TOKEN=... sh scripts/build-image.sh -t laber:local` (it derives
  `BUN_VERSION` from the `packageManager` pin and passes the token to the build).

## Publishing an image

Images are published to `ghcr.io/simpros/laber` from tags named
`laber@<semver>`:

```sh
# Bump both apps/server/package.json and apps/web/package.json to the same version, commit, then:
git tag laber@0.1.0
git push origin laber@0.1.0
```

The tag version must equal the `version` in both `apps/server/package.json`
and `apps/web/package.json`, and the tag commit must be reachable from `main`.
The workflow pushes `ghcr.io/simpros/laber:<version>`, plus `:latest` for the
highest tag.

One-time manual step: set the published package visibility to public in the
GitHub package settings
(`https://github.com/users/simpros/packages/container/laber/settings` → Change
visibility → Public). CI cannot change package visibility with
`GITHUB_TOKEN`, and the homelab pulls the image without registry credentials.
