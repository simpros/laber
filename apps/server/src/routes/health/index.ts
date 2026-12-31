import { Elysia, problem } from "elysia";
import { isDatabaseAvailable } from "./service";

export const healthRoutes = new Elysia().get("/health", async () => {
  if (!(await isDatabaseAvailable())) {
    return problem(503, {
      type: "SERVICE_UNAVAILABLE",
      code: "SERVICE_UNAVAILABLE",
      detail: "Database unavailable",
    });
  }
  return { status: "ok" as const };
});
