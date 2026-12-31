import * as v from "valibot";
import type { InferOutput } from "valibot";

export const Post = {
  Body: v.object({
    name: v.string(),
    sshHost: v.string(),
    sshPort: v.optional(v.number(), 22),
    sshUser: v.string(),
    sshPrivateKey: v.optional(v.nullable(v.string()), null),
    remoteRoot: v.optional(v.string(), "/opt/laber"),
  }),
};
export type Post = {
  Body: InferOutput<typeof Post.Body>;
};

export const ByIdPut = {
  Body: v.object({
    name: v.optional(v.string()),
    sshHost: v.optional(v.string()),
    sshPort: v.optional(v.number()),
    sshUser: v.optional(v.string()),
    sshPrivateKey: v.optional(v.nullable(v.string())),
    remoteRoot: v.optional(v.string()),
  }),
};
export type ByIdPut = {
  Body: InferOutput<typeof ByIdPut.Body>;
};
