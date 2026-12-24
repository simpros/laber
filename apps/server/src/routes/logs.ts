import { Elysia } from "elysia";
import { logsQuerySchema, respondWithLogs } from "../lib/log-response";
import { getStackLogSnapshot, followStackLogs } from "../lib/stack-logs";

export const logRoutes = new Elysia().get(
  "/api/stacks/:name/logs",
  { query: logsQuerySchema },
  async ({ params, query, request }) => {
    return respondWithLogs({
      request,
      query,
      snapshot: (tail) => getStackLogSnapshot(params.name, tail),
      follow: (tail) => followStackLogs(params.name, tail),
    });
  }
);
