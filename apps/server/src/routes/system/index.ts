import { Elysia, status } from "elysia";
import {
  getPinMode,
  getUpdateState,
  startUpdate,
  UPDATE_LOG_PATH,
} from "./service";
import { getVersionStatus } from "./update-check";
import * as SystemModel from "./model";

export const systemRoutes = new Elysia()
  .get(
    "/api/system/version",
    { query: SystemModel.VersionGet.Query },
    async ({ query }) => {
      return getVersionStatus({ refresh: query.refresh !== undefined });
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
    { body: SystemModel.UpdatePost.Body },
    async ({ body }) => {
      return status(202, await startUpdate(body.version));
    }
  );
