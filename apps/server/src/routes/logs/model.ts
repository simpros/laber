import type { UnwrapSchema } from "elysia";
import { logsQuerySchema } from "../../plugins/log-response";
import { stackNameParams } from "../../libs/schemas";

export const ByName = { Params: stackNameParams };

export const ByNameLogsGet = {
  Query: logsQuerySchema,
};
export type ByNameLogsGet = {
  Query: UnwrapSchema<typeof ByNameLogsGet.Query>;
};
