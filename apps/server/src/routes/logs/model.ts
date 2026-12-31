import type { InferOutput } from "valibot";
import { logsQuerySchema } from "../../plugins/log-response";

export const ByNameLogsGet = {
  Query: logsQuerySchema,
};
export type ByNameLogsGet = {
  Query: InferOutput<typeof ByNameLogsGet.Query>;
};
