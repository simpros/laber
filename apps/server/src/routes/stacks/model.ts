import { t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { isValidEnvKey } from "../../libs/env-file";
import { isValidCommitSha } from "../../libs/git";
import { idSchema, stackNameParams } from "../../libs/schemas";
import { isSafeSegment } from "../../libs/stack-secret-files";

export const ByName = { Params: stackNameParams };

export const ByNamePinPut = {
  Body: t.Object(
    {
      commit: t.Nullable(
        t.Refine(
          t.String(),
          (value) => isValidCommitSha(value),
          () => "Commit must be a 40-character hexadecimal SHA"
        )
      ),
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
      hostId: t.Nullable(t.Union([t.Literal("local"), idSchema])),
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
            key: t.Refine(
              t.String(),
              isValidEnvKey,
              () => "Invalid environment variable key"
            ),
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
            name: t.Refine(
              t.String(),
              isSafeSegment,
              () => "Invalid secret name"
            ),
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
