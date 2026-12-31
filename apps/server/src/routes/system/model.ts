import * as v from "valibot";
import type { InferOutput } from "valibot";

export const VersionGet = {
  Query: v.object({
    refresh: v.optional(v.literal("1")),
  }),
};
export type VersionGet = {
  Query: InferOutput<typeof VersionGet.Query>;
};

export const UpdatePost = {
  Body: v.object({
    version: v.optional(v.string()),
  }),
};
export type UpdatePost = {
  Body: InferOutput<typeof UpdatePost.Body>;
};
