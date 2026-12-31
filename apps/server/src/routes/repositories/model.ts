import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { idParams } from "../../libs/schemas";

export const Post = {
  Body: t.Object(
    {
      name: t.String({ minLength: 1 }),
      url: t.String({ minLength: 1 }),
      branch: t.Optional(t.String({ default: "main" })),
      stacksPath: t.Optional(t.String({ default: "stacks" })),
      sshPrivateKey: t.Optional(t.Nullable(t.String({ default: null }))),
    },
    { additionalProperties: true }
  ),
};
export type Post = {
  Body: UnwrapSchema<typeof Post.Body>;
};

export const ById = { Params: idParams };
