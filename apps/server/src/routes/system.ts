import { Elysia } from "elysia";
import * as v from "valibot";
import { getVersionStatus } from "../lib/update-check";

const versionQuerySchema = v.object({
  refresh: v.optional(v.literal("1")),
});

export const systemRoutes = new Elysia().get(
  "/api/system/version",
  { query: versionQuerySchema },
  async ({ query }) => {
    return getVersionStatus({ refresh: query.refresh === "1" });
  }
);
