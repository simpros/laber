import { Elysia } from "elysia";
import { respondWithLogs } from "../../plugins/log-response";
import { getStackLogSnapshot, followStackLogs } from "./service";
import * as LogsModel from "./model";

export const logRoutes = new Elysia().get(
  "/api/stacks/:name/logs",
  {
    params: LogsModel.ByName.Params,
    query: LogsModel.ByNameLogsGet.Query,
  },
  async ({ params, query, request }) => {
    return respondWithLogs({
      request,
      query,
      snapshot: (tail) => getStackLogSnapshot(params.name, tail),
      follow: (tail) => followStackLogs(params.name, tail),
    });
  }
);
