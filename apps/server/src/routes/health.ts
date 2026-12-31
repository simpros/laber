import { Elysia, problem } from "elysia";
import { count } from "drizzle-orm";
import { db, user } from "@laber/db";
import { errorDetails, getLogger } from "@laber/logging";

const logger = getLogger("server");

export const healthRoutes = new Elysia().get("/health", async () => {
  try {
    await db.select({ count: count() }).from(user);
  } catch (err) {
    logger.error("Health check failed: {error}", {
      error: errorDetails(err),
    });
    return problem(503, {
      type: "SERVICE_UNAVAILABLE",
      code: "SERVICE_UNAVAILABLE",
      detail: "Database unavailable",
    });
  }
  return { status: "ok" as const };
});
