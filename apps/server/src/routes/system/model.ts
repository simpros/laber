import { t } from "elysia";
import type { UnwrapSchema } from "elysia";

export const VersionGet = {
  Query: t.Object(
    { refresh: t.Optional(t.Literal("1")) },
    { additionalProperties: true }
  ),
};
export type VersionGet = {
  Query: UnwrapSchema<typeof VersionGet.Query>;
};

export const UpdatePost = {
  Body: t.Object(
    {
      version: t.Optional(t.String({ pattern: "^\\d+\\.\\d+\\.\\d+$" })),
    },
    { additionalProperties: true }
  ),
};
export type UpdatePost = {
  Body: UnwrapSchema<typeof UpdatePost.Body>;
};
