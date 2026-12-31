import * as v from "valibot";
import type { InferOutput } from "valibot";

export const Post = {
  Body: v.object({
    name: v.pipe(v.string(), v.nonEmpty()),
    url: v.pipe(v.string(), v.nonEmpty()),
    branch: v.optional(v.string(), "main"),
    stacksPath: v.optional(v.string(), "stacks"),
    sshPrivateKey: v.optional(v.nullable(v.string()), null),
  }),
};
export type Post = {
  Body: InferOutput<typeof Post.Body>;
};
