import { Elysia } from "elysia";
import {
  getCoreOverview,
  saveCoreConfig,
  deployCore,
  startCore,
} from "./service";
import { runCoreOp } from "../../libs/compose-actions";
import {
  listCoreDynamicFiles,
  readCoreDynamicFile,
  removeCoreDynamicFile,
  writeCoreDynamicFile,
} from "./core-dynamic";
import { followCoreLogs, getCoreLogSnapshot } from "./core-logs";
import { respondWithLogs } from "../../plugins/log-response";
import * as CoreModel from "./model";

export const coreRoutes = new Elysia()
  .get("/api/core", async () => {
    return getCoreOverview();
  })
  .put(
    "/api/core/config",
    { body: CoreModel.ConfigPut.Body },
    async ({ body }) => {
      return saveCoreConfig(body);
    }
  )
  .post("/api/core/deploy", async () => {
    return deployCore();
  })
  .post("/api/core/start", async () => {
    return startCore();
  })
  .post("/api/core/stop", async () => {
    return runCoreOp("stop");
  })
  .post("/api/core/restart", async () => {
    return runCoreOp("restart");
  })
  .post("/api/core/pull", async () => {
    return runCoreOp("pull");
  })
  .get(
    "/api/core/logs",
    { query: CoreModel.LogsGet.Query },
    async ({ query, request }) => {
      return respondWithLogs({
        request,
        query,
        snapshot: getCoreLogSnapshot,
        follow: followCoreLogs,
      });
    }
  )
  .get("/api/core/dynamic", async () => {
    return { files: await listCoreDynamicFiles() };
  })
  .get(
    "/api/core/dynamic/:name",
    { params: CoreModel.DynamicByName.Params },
    async ({ params }) => {
      return { file: await readCoreDynamicFile(params.name) };
    }
  )
  .put(
    "/api/core/dynamic/:name",
    {
      params: CoreModel.DynamicByName.Params,
      body: CoreModel.DynamicByNamePut.Body,
    },
    async ({ params, body }) => {
      return {
        file: await writeCoreDynamicFile(params.name, body.content),
      };
    }
  )
  .delete(
    "/api/core/dynamic/:name",
    { params: CoreModel.DynamicByName.Params },
    async ({ params }) => {
      await removeCoreDynamicFile(params.name);
      return { success: true };
    }
  );
