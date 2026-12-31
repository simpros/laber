import { Elysia, NotFound as ElysiaNotFound } from "elysia";
import { autoHead } from "elysia/auto-head";
import { auth } from "@laber/auth";
import { errorDetails, getLogger } from "@laber/logging";
import { UnauthorizedError } from "./lib/errors";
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

const logger = getLogger("server");

async function requireOwner({ request }: { request: Request }) {
  if (request.method === "OPTIONS") return;
  // Single-operator model: any authenticated session is the owner.
  const user = await getSessionUser(request);
  if (!user) return new UnauthorizedError();
}

function staticRoot(options: { webRoot?: string }): string | undefined {
  return "webRoot" in options
    ? resolveWebRoot(options.webRoot)
    : resolveWebRoot(process.env.WEB_ROOT);
}

export function createApp(options: { webRoot?: string } = {}) {
  const app = new Elysia()
    .use(healthRoutes)
    // Register better-auth before error hooks: rc.11 consumes the request
    // body when a class-specific global error hook covers this route.
    .all("/api/auth/*", ({ request }) => auth.handler(request))
    .onError("global", ({ error, request }) => {
      const status = (error as { status?: unknown }).status;
      if (typeof status === "number" && status < 500) return;
      logger.error("Request failed: {method} {path}: {error}", {
        method: request.method,
        path: new URL(request.url).pathname,
        error: errorDetails(error),
      });
    })
    .onError("global", ElysiaNotFound, ({ request }) => {
      return serveSpa(staticRoot(options), request);
    })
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
