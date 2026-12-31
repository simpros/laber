import { t } from "elysia";
import type { UnwrapSchema } from "elysia";

const idParams = t.Object(
  { id: t.String({ pattern: "^[A-Za-z0-9_-]{21}$" }) },
  { additionalProperties: true }
);
const jobName = t.String({
  minLength: 1,
  maxLength: 80,
  pattern: "^(?!\\s*\\.)(?!.*[/\\\\\\u0000-\\u001f\\u007f])(?=.*\\S)",
});
const destinationName = t.String({
  minLength: 1,
  pattern: "\\S",
});
// Use a Number constraint so JSON-body integers are not coerced from numeric
// strings by Elysia's `t.Integer` body coercion.
const keepValue = t.Optional(
  t.Nullable(t.Number({ minimum: 1, multipleOf: 1 }))
);
const configObject = t.Optional(t.Unknown());

export const SchedulePreviewGet = {
  Query: t.Object(
    { expression: t.String({ minLength: 1 }) },
    { additionalProperties: true }
  ),
};
export type SchedulePreviewGet = {
  Query: UnwrapSchema<typeof SchedulePreviewGet.Query>;
};

export const JobsPost = {
  Body: t.Object(
    {
      name: jobName,
      stackId: t.Optional(
        t.Nullable(t.String({ pattern: "^[A-Za-z0-9_-]{21}$" }))
      ),
      destinationIds: t.Optional(
        t.Array(t.String({ pattern: "^[A-Za-z0-9_-]{21}$" }))
      ),
      enabled: t.Optional(t.Boolean({ default: true })),
      schedule: t.Optional(t.Nullable(t.String())),
      recipe: t.String({ minLength: 1 }),
      config: configObject,
      keepCount: keepValue,
      keepDays: keepValue,
      backupBeforeDeploy: t.Optional(t.Boolean({ default: false })),
      backupContinueOnFailure: t.Optional(t.Boolean({ default: false })),
    },
    { additionalProperties: true }
  ),
};
export type JobsPost = {
  Body: UnwrapSchema<typeof JobsPost.Body>;
};

export const JobsByIdPut = {
  Body: t.Object(
    {
      name: t.Optional(jobName),
      stackId: t.Optional(
        t.Nullable(t.String({ pattern: "^[A-Za-z0-9_-]{21}$" }))
      ),
      destinationIds: t.Optional(
        t.Array(t.String({ pattern: "^[A-Za-z0-9_-]{21}$" }))
      ),
      enabled: t.Optional(t.Boolean()),
      schedule: t.Optional(t.Nullable(t.String())),
      recipe: t.Optional(t.String({ minLength: 1 })),
      config: configObject,
      keepCount: keepValue,
      keepDays: keepValue,
      backupBeforeDeploy: t.Optional(t.Boolean()),
      backupContinueOnFailure: t.Optional(t.Boolean()),
    },
    { additionalProperties: true }
  ),
};
export type JobsByIdPut = {
  Body: UnwrapSchema<typeof JobsByIdPut.Body>;
};

export const JobById = { Params: idParams };

export const RunsGet = {
  Query: t.Object(
    {
      jobId: t.Optional(t.String({ pattern: "^[A-Za-z0-9_-]{21}$" })),
    },
    { additionalProperties: true }
  ),
};
export type RunsGet = {
  Query: UnwrapSchema<typeof RunsGet.Query>;
};

export const RunById = { Params: idParams };

export const DestinationsPost = {
  Body: t.Object(
    {
      kind: t.Optional(t.Union([t.Literal("local"), t.Literal("s3")])),
      name: destinationName,
      config: configObject,
    },
    { additionalProperties: true }
  ),
};
export type DestinationsPost = {
  Body: UnwrapSchema<typeof DestinationsPost.Body>;
};

export const DestinationsByIdPut = {
  Body: t.Object(
    {
      kind: t.Optional(t.Union([t.Literal("local"), t.Literal("s3")])),
      name: t.Optional(destinationName),
      config: configObject,
    },
    { additionalProperties: true }
  ),
};
export type DestinationsByIdPut = {
  Body: UnwrapSchema<typeof DestinationsByIdPut.Body>;
};

export const DestinationById = { Params: idParams };

export const ArtifactsByIdRestorePost = {
  Body: t.Optional(
    t.Object(
      { force: t.Optional(t.Boolean()) },
      { additionalProperties: true }
    )
  ),
};
export type ArtifactsByIdRestorePost = {
  Body: UnwrapSchema<typeof ArtifactsByIdRestorePost.Body>;
};

export const ArtifactById = { Params: idParams };

export const RestoresGet = {
  Query: t.Object(
    {
      jobId: t.Optional(t.String({ pattern: "^[A-Za-z0-9_-]{21}$" })),
    },
    { additionalProperties: true }
  ),
};
export type RestoresGet = {
  Query: UnwrapSchema<typeof RestoresGet.Query>;
};

export const RestoreById = { Params: idParams };
