import * as v from "valibot";
import type { InferOutput } from "valibot";

const nullablePositiveInt = v.optional(
  v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1)))
);

export const SchedulePreviewGet = {
  Query: v.object({
    expression: v.string(),
  }),
};
export type SchedulePreviewGet = {
  Query: InferOutput<typeof SchedulePreviewGet.Query>;
};

export const JobsPost = {
  Body: v.object({
    name: v.pipe(v.string(), v.nonEmpty("Backup job name is required")),
    stackId: v.optional(v.nullable(v.string())),
    destinationIds: v.optional(v.array(v.string())),
    enabled: v.optional(v.boolean(), true),
    schedule: v.optional(v.nullable(v.string())),
    recipe: v.pipe(v.string(), v.nonEmpty("Backup recipe is required")),
    config: v.optional(v.unknown()),
    keepCount: nullablePositiveInt,
    keepDays: nullablePositiveInt,
    backupBeforeDeploy: v.optional(v.boolean(), false),
    backupContinueOnFailure: v.optional(v.boolean(), false),
  }),
};
export type JobsPost = {
  Body: InferOutput<typeof JobsPost.Body>;
};

export const JobsByIdPut = {
  Body: v.object({
    name: v.optional(
      v.pipe(v.string(), v.nonEmpty("Backup job name is required"))
    ),
    stackId: v.optional(v.nullable(v.string())),
    destinationIds: v.optional(v.array(v.string())),
    enabled: v.optional(v.boolean()),
    schedule: v.optional(v.nullable(v.string())),
    recipe: v.optional(
      v.pipe(v.string(), v.nonEmpty("Backup recipe is required"))
    ),
    config: v.optional(v.unknown()),
    keepCount: nullablePositiveInt,
    keepDays: nullablePositiveInt,
    backupBeforeDeploy: v.optional(v.boolean()),
    backupContinueOnFailure: v.optional(v.boolean()),
  }),
};
export type JobsByIdPut = {
  Body: InferOutput<typeof JobsByIdPut.Body>;
};

export const RunsGet = {
  Query: v.object({
    jobId: v.optional(v.string()),
  }),
};
export type RunsGet = {
  Query: InferOutput<typeof RunsGet.Query>;
};

export const DestinationsPost = {
  Body: v.object({
    kind: v.optional(v.pipe(v.string(), v.nonEmpty())),
    name: v.pipe(v.string(), v.nonEmpty("Destination name is required")),
    config: v.optional(v.unknown()),
  }),
};
export type DestinationsPost = {
  Body: InferOutput<typeof DestinationsPost.Body>;
};

export const DestinationsByIdPut = {
  Body: v.object({
    kind: v.optional(v.pipe(v.string(), v.nonEmpty())),
    name: v.optional(
      v.pipe(v.string(), v.nonEmpty("Destination name is required"))
    ),
    config: v.optional(v.unknown()),
  }),
};
export type DestinationsByIdPut = {
  Body: InferOutput<typeof DestinationsByIdPut.Body>;
};

export const ArtifactsByIdRestorePost = {
  Body: v.object({
    force: v.optional(v.boolean()),
  }),
};
export type ArtifactsByIdRestorePost = {
  Body: InferOutput<typeof ArtifactsByIdRestorePost.Body>;
};

export const RestoresGet = {
  Query: v.object({
    jobId: v.optional(v.string()),
  }),
};
export type RestoresGet = {
  Query: InferOutput<typeof RestoresGet.Query>;
};
