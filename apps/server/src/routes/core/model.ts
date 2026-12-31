import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { logsQuerySchema } from "../../plugins/log-response";
import { CORE_KEYS } from "./core-keys";

const configValue = t.Optional(t.Nullable(t.String()));

export const ConfigPut = {
  Body: t.Object(
    Object.fromEntries(
      CORE_KEYS.map((entry) => [entry.key, configValue])
    ) as Record<string, typeof configValue>,
    { additionalProperties: false }
  ),
};
export type ConfigPut = {
  Body: UnwrapSchema<typeof ConfigPut.Body>;
};

export const LogsGet = {
  Query: logsQuerySchema,
};
export type LogsGet = {
  Query: UnwrapSchema<typeof LogsGet.Query>;
};

const dynamicName = t.String({
  maxLength: 255,
  pattern:
    "^(?!\\.)(?!.*\\.\\.)(?!.*[/\\\\])(?!.*%2[fF])(?!.*%5[cC])[^\\u0000-\\u001f\\u007f]+\\.ya?ml$",
});

export const DynamicByName = {
  Params: t.Object({ name: dynamicName }, { additionalProperties: true }),
};

export const DynamicByNamePut = {
  Body: t.Object({ content: t.String() }, { additionalProperties: true }),
};
export type DynamicByNamePut = {
  Body: UnwrapSchema<typeof DynamicByNamePut.Body>;
};
