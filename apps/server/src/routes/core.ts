import { Elysia } from "elysia";
import * as v from "valibot";
import {
  getCoreOverview,
  saveCoreConfig,
  deployCore,
  startCore,
} from "../lib/core-stack";
import { runCoreOp } from "../lib/compose-actions";
import {
  listCoreDynamicFiles,
  readCoreDynamicFile,
  removeCoreDynamicFile,
  writeCoreDynamicFile,
} from "../lib/core-dynamic";
import { followCoreLogs, getCoreLogSnapshot } from "../lib/core-logs";
import { logsQuerySchema, respondWithLogs } from "../lib/log-response";
import { CORE_KEYS, type CoreKey } from "../lib/core-keys";

const saveCoreConfigSchema = v.record(
  v.picklist(CORE_KEYS.map((k) => k.key) as [CoreKey, ...CoreKey[]]),
  v.optional(v.nullable(v.string()))
);

const saveDynamicFileSchema = v.object({ content: v.string() });

export const coreRoutes = new Elysia()
  .get("/api/core", async () => {
    return getCoreOverview();
  })
  .put(
    "/api/core/config",
    { body: saveCoreConfigSchema },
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
    { query: logsQuerySchema },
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
  .get("/api/core/dynamic/:name", async ({ params }) => {
    return { file: await readCoreDynamicFile(params.name) };
  })
  .put(
    "/api/core/dynamic/:name",
    { body: saveDynamicFileSchema },
    async ({ params, body }) => {
      return {
        file: await writeCoreDynamicFile(params.name, body.content),
      };
    }
  )
  .delete("/api/core/dynamic/:name", async ({ params }) => {
    await removeCoreDynamicFile(params.name);
    return { success: true };
  });
