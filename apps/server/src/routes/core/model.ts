import * as v from "valibot";
import type { InferOutput } from "valibot";
import { logsQuerySchema } from "../../plugins/log-response";
import { CORE_KEYS, type CoreKey } from "./core-keys";

export const ConfigPut = {
  Body: v.record(
    v.picklist(CORE_KEYS.map((k) => k.key) as [CoreKey, ...CoreKey[]]),
    v.optional(v.nullable(v.string()))
  ),
};
export type ConfigPut = {
  Body: InferOutput<typeof ConfigPut.Body>;
};

export const LogsGet = {
  Query: logsQuerySchema,
};
export type LogsGet = {
  Query: InferOutput<typeof LogsGet.Query>;
};

export const DynamicByNamePut = {
  Body: v.object({ content: v.string() }),
};
export type DynamicByNamePut = {
  Body: InferOutput<typeof DynamicByNamePut.Body>;
};
