# laber

Homelab stack manager: an **Elysia API** (`apps/server`) plus a **React SPA**
(`apps/web`), sharing a typed Eden client (`packages/api-client`) and a
**SQLite-only** Drizzle store (`packages/db`).

## Quickstart (dev, zero external services)

Requirements: Bun (pinned by `packageManager` in `package.json`).

```sh
bun install
cp .env.example .env   # then set BETTER_AUTH_SECRET
bun run dev            # api on :3001, web on :5173 (/api proxied to the api)
```

Open the web dev server; on a fresh database you land on `/setup` to create
the first admin, then `/login`.

## Layout

- `apps/server` — Bun + Elysia API. `bun run dev` in the package runs
  `src/index.ts` (migrations + listen on `PORT`, default 3001). One Docker
  image (`apps/server/Dockerfile`): distroless Bun runtime with `git`,
  `ssh`, and Docker CLI + Compose, `packages/db/drizzle` baked in, `/data`
  volume; boots clean from an empty volume.
- `apps/web` — Vite + React 19 SPA (TanStack Router/Query, Tailwind v4).
  `bun run dev` / `bun run build` / `bun run preview` (`:3000`). One Docker
  image (`apps/web/Dockerfile` + `nginx.conf`): static `build/` behind
  nginx, `/api/*` proxied to `http://api:3001`.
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
- `PORT` (api), `LABER_API_URL` (web dev/preview `/api` proxy).

## Stack config archive

When a sync removes a stack, its env vars and secrets are archived in
`stack_config_archive`, keyed by repository and stack relative path, and its
managed secret files are removed. The archive holds plaintext secrets and
expires after 30 days. It is restored automatically only when a stack returns
at the same relative path; renaming a stack directory archives the config
under the old path and does not migrate it to the new path.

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
export BUN_VERSION=$(bun scripts/bun-version.ts)   # image builds take no default
docker compose -f docker-compose.prod.yml up --build
```

- Web on `http://localhost:3000`, API on `http://localhost:3001`
  (also reachable at `/api/*` through the web origin).
- SQLite lives in the `laber_data` volume (`/data/laber.db`); the API runs
  migrations automatically, so an empty volume is the normal first boot.
- The API needs `/var/run/docker.sock` to manage stacks.
- Set `HOST_DATA_DIR` to the host path holding your Traefik dynamic config
  (`<HOST_DATA_DIR>/core/dynamic` is mounted into the core proxy); the default
  is `/data`, which must exist on the Docker host rather than only inside the
  API container.
