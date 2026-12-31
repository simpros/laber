import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { RELEASE_TAG_PATTERN } from "./update-check";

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
      version: t.Optional(t.String({ pattern: RELEASE_TAG_PATTERN })),
    },
    { additionalProperties: true }
  ),
};
export type UpdatePost = {
  Body: UnwrapSchema<typeof UpdatePost.Body>;
};
