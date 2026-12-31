import { t } from "elysia";
import type { UnwrapSchema } from "elysia";

export const STACK_NAME_PATTERN =
  "^(?!\\.{1,2}$)(?!.*%2[fF])(?!.*%5[cC])[^/\\\\\\u0000-\\u001f\\u007f]+$";
const commitPattern = "^[0-9a-fA-F]{40}$";
const secretNamePattern = "^(?!\\.{1,2}$)[^/\\\\]+$";
const envKeyPattern = "^[A-Za-z_][A-Za-z0-9_]*$";

export const ByName = {
  Params: t.Object(
    {
      name: t.String({
        minLength: 1,
        pattern: STACK_NAME_PATTERN,
      }),
    },
    { additionalProperties: true }
  ),
};

export const ByNamePinPut = {
  Body: t.Object(
    {
      commit: t.Nullable(t.String({ pattern: commitPattern })),
    },
    { additionalProperties: true }
  ),
};
export type ByNamePinPut = {
  Body: UnwrapSchema<typeof ByNamePinPut.Body>;
};

export const ByNameHostPut = {
  Body: t.Object(
    {
      hostId: t.Nullable(
        t.Union([
          t.Literal("local"),
          t.String({ pattern: "^[A-Za-z0-9_-]{21}$" }),
        ])
      ),
    },
    { additionalProperties: true }
  ),
};
export type ByNameHostPut = {
  Body: UnwrapSchema<typeof ByNameHostPut.Body>;
};

export const ByNameComposePut = {
  Body: t.Object(
    {
      content: t.String({ minLength: 1 }),
    },
    { additionalProperties: true }
  ),
};
export type ByNameComposePut = {
  Body: UnwrapSchema<typeof ByNameComposePut.Body>;
};

export const ByNameEnvPut = {
  Body: t.Object(
    {
      entries: t.Array(
        t.Object(
          {
            key: t.String({ pattern: envKeyPattern }),
            value: t.Nullable(t.String()),
            isSecret: t.Boolean(),
          },
          { additionalProperties: true }
        )
      ),
    },
    { additionalProperties: true }
  ),
};
export type ByNameEnvPut = {
  Body: UnwrapSchema<typeof ByNameEnvPut.Body>;
};

export const ByNameSecretsPut = {
  Body: t.Object(
    {
      entries: t.Array(
        t.Object(
          {
            name: t.String({ pattern: secretNamePattern }),
            value: t.Nullable(t.String()),
          },
          { additionalProperties: true }
        )
      ),
    },
    { additionalProperties: true }
  ),
};
export type ByNameSecretsPut = {
  Body: UnwrapSchema<typeof ByNameSecretsPut.Body>;
};
