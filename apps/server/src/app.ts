import { Elysia } from "elysia";
import { auth } from "@laber/auth";
import { ownerGuard } from "./plugins/auth";
import { autoHeadPlugin } from "./plugins/auto-head";
import { errorLogging } from "./plugins/error";
import { spaFallback } from "./plugins/spa";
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

export function createApp(options: { webRoot?: string } = {}) {
  const app = new Elysia({ normalize: false })
    .use(healthRoutes)
    // Register better-auth before error hooks: rc.11 consumes the request
    // body when a class-specific global error hook covers this route.
    .all("/api/auth/*", ({ request }) => auth.handler(request))
    .use(errorLogging)
    .use(spaFallback(options))
    .use(setupRoutes)
    .guard(ownerGuard, (app) =>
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
    .use(autoHeadPlugin());

  return app;
}

export const app = createApp();

export type App = typeof app;
