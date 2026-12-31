# AGENTS.md

laber: Bun + Turborepo TypeScript monorepo. Elysia API (`apps/server`, Eden client in `packages/api-client`), React SPA (`apps/web`: Vite, TanStack, Tailwind, `@laber/ui`), SQLite via Drizzle (`packages/db`), better-auth (`packages/auth`). See `README.md` for layout.

## Commands (repo root)

- `bun run dev` / `build` / `check` / `lint` / `test` / `test:e2e` / `format`
- Server tests need a ~60s timeout.
- Single package: `bun run --filter <pkg> <task>`.

## Done means

`lint`, `check`, `test`, `build` green; `test:e2e` for web or API changes; `bun run verify:toolchain` if Bun versions were touched. SQLite only: no Postgres services, deps or docs.

## Conventions

- Account model: single-operator. The first account created from an empty DB is the owner; better-auth's `user.create.before` hook rejects every later sign-up, so sign-up is permanently closed after setup. There are no roles or invites — every authenticated session is the owner, and `requireOwner` in `apps/server/src/app.ts` guards all API routes outside `/api/auth` and `/api/setup`.
- UI prototypes and mock rounds read the vendored `frontend-design` skill (`.agents/skills/frontend-design/SKILL.md`): state a deliberate visual direction (typography, colour roles, layout, atmosphere) before building; its banned generic defaults are binding, the repo's tokens still supply the palette and component facts.
- API errors: RFC 9457 problem documents (`application/problem+json`) from Elysia `HTTPError.id()` classes in `apps/server/src/lib/errors.ts`; clients read `detail`/`code` and top-level extension members.
- Code style and comments: `docs/code-style.md`.
- ADRs in `docs/adr/` only for decisions that are hard to understand and hard to revert (e.g. SQLite-only, single core-key table). Never for style or tooling.
- Issues: GitHub `simpros/laber` via `gh` (`docs/agents/issue-tracker.md`).
- PRs: use the `visual-pr` skill for every PR body, overriding its explicit-invoke-only default. Save the body to `.humanlayer/tasks/<slug>/pr-description.md`, then `gh pr edit <n> --body-file <path>`.
