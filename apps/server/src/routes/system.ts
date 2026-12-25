import { Elysia, status } from "elysia";
import * as v from "valibot";
import {
  getPinMode,
  getUpdateState,
  startUpdate,
  UPDATE_LOG_PATH,
} from "../lib/self-update";
import { getVersionStatus } from "../lib/update-check";

const versionQuerySchema = v.object({
  refresh: v.optional(v.literal("1")),
});

const updateBodySchema = v.object({
  version: v.optional(v.string()),
});

export const systemRoutes = new Elysia()
  .get(
    "/api/system/version",
    { query: versionQuerySchema },
    async ({ query }) => {
      return getVersionStatus({ refresh: query.refresh === "1" });
    }
  )
  .get("/api/system/update", async () => {
    return { update: await getUpdateState(), logPath: UPDATE_LOG_PATH };
  })
  // Separate from the polled update state: it starts a container to read the
  // compose file.
  .get("/api/system/update/pin", async () => {
    return { pinMode: await getPinMode() };
  })
  .post(
    "/api/system/update",
    { body: updateBodySchema },
    async ({ body }) => {
      return status(202, await startUpdate(body.version));
    }
  );
