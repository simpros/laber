import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { logsQuerySchema } from "../../plugins/log-response";

export const ByName = {
  Params: t.Object(
    {
      name: t.String({
        minLength: 1,
        pattern:
          "^(?!\\.{1,2}$)(?!.*%2[fF])(?!.*%5[cC])[^/\\\\\\u0000-\\u001f\\u007f]+$",
      }),
    },
    { additionalProperties: true }
  ),
};

export const ByNameLogsGet = {
  Query: logsQuerySchema,
};
export type ByNameLogsGet = {
  Query: UnwrapSchema<typeof ByNameLogsGet.Query>;
};
