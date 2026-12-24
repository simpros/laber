import {
  Elysia,
  NotFound as ElysiaNotFound,
  ParseError as ElysiaParseError,
  ValidationError as ElysiaValidationError,
  status,
} from "elysia";
import { autoHead } from "elysia/auto-head";
import { auth } from "@laber/auth";
import { DomainError, type DomainErrorKind } from "./lib/errors";
import { getSessionUser } from "./lib/auth";
import { resolveWebRoot, serveSpa } from "./lib/spa";
import { dashboardRoutes } from "./routes/dashboard";
import { healthRoutes } from "./routes/health";
import { setupRoutes } from "./routes/setup";
import { stackRoutes } from "./routes/stacks";
import { coreRoutes } from "./routes/core";
import { repositoryRoutes } from "./routes/repositories";
import { activityRoutes } from "./routes/activity";
import { hostRoutes } from "./routes/hosts";
import { logRoutes } from "./routes/logs";
import { backupRoutes } from "./routes/backups";
import { systemRoutes } from "./routes/system";

async function requireOwner({ request }: { request: Request }) {
  if (request.method === "OPTIONS") return;
  // Single-operator model: any authenticated session is the owner.
  const user = await getSessionUser(request);
  if (!user) return status(401, { error: "Unauthorized" });
}

function staticRoot(options: { webRoot?: string }): string | undefined {
  return "webRoot" in options
    ? resolveWebRoot(options.webRoot)
    : resolveWebRoot(process.env.WEB_ROOT);
}

export function createApp(options: { webRoot?: string } = {}) {
  const app = new Elysia()
    .use(healthRoutes)
    .onError("global", ({ error, request, set }): unknown => {
      if (error instanceof DomainError) {
        const statusByKind: Record<DomainErrorKind, number> = {
          not_found: 404,
          conflict: 409,
          validation: 400,
          action_failed: 500,
        };
        set.status = statusByKind[error.kind];
        return { error: error.message };
      }
      if (
        error instanceof ElysiaValidationError ||
        error instanceof ElysiaParseError
      ) {
        set.status = 400;
        return { error: "Invalid request" };
      }
      if (error instanceof ElysiaNotFound) {
        const spa = serveSpa(staticRoot(options), request);
        if (spa) return spa;
        return new Response("NOT_FOUND", {
          status: 404,
          headers: { "content-type": "text/plain;charset=utf-8" },
        });
      }
    })
    .all("/api/auth/*", ({ request }) => auth.handler(request))
    .use(setupRoutes)
    .guard({ beforeHandle: requireOwner }, (app) =>
      app
        .use(dashboardRoutes)
        .use(stackRoutes)
        .use(coreRoutes)
        .use(repositoryRoutes)
        .use(activityRoutes)
        .use(logRoutes)
        .use(hostRoutes)
        .use(backupRoutes)
        .use(systemRoutes)
    )
    .use(autoHead());

  return app;
}

export const app = createApp();

export type App = typeof app;
