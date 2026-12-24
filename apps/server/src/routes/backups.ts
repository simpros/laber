import { Elysia } from "elysia";
import * as v from "valibot";
import {
  createBackupDestination,
  createBackupJob,
  deleteBackupDestination,
  deleteBackupJob,
  getBackupJob,
  getBackupRestore,
  getBackupRun,
  listBackupDestinations,
  listBackupJobs,
  listBackupRestores,
  listBackupRuns,
  readBackupArtifact,
  startBackupRestore,
  startBackupRun,
  testBackupDestination,
  updateBackupDestination,
  updateBackupJob,
  type BackupJobInput,
} from "../lib/backups/service";
import { ValidationError } from "../lib/errors";
import { listRecipes } from "../lib/backups/recipes";
import { previewCronSchedule } from "../lib/backups/scheduler";

const nullablePositiveInt = v.optional(
  v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1)))
);

const createJobSchema = v.object({
  name: v.pipe(v.string(), v.nonEmpty("Backup job name is required")),
  stackId: v.optional(v.nullable(v.string())),
  destinationIds: v.optional(v.array(v.string())),
  destinationId: v.optional(v.nullable(v.string())),
  enabled: v.optional(v.boolean(), true),
  schedule: v.optional(v.nullable(v.string())),
  recipe: v.pipe(v.string(), v.nonEmpty("Backup recipe is required")),
  config: v.optional(v.unknown()),
  keepCount: nullablePositiveInt,
  keepDays: nullablePositiveInt,
  backupBeforeDeploy: v.optional(v.boolean(), false),
  backupContinueOnFailure: v.optional(v.boolean(), false),
});

const updateJobSchema = v.object({
  name: v.optional(
    v.pipe(v.string(), v.nonEmpty("Backup job name is required"))
  ),
  stackId: v.optional(v.nullable(v.string())),
  destinationIds: v.optional(v.array(v.string())),
  destinationId: v.optional(v.nullable(v.string())),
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
});

const createDestinationSchema = v.object({
  kind: v.optional(v.pipe(v.string(), v.nonEmpty())),
  name: v.pipe(v.string(), v.nonEmpty("Destination name is required")),
  config: v.optional(v.unknown()),
});

const updateDestinationSchema = v.object({
  kind: v.optional(v.pipe(v.string(), v.nonEmpty())),
  name: v.optional(
    v.pipe(v.string(), v.nonEmpty("Destination name is required"))
  ),
  config: v.optional(v.unknown()),
});

const runsQuerySchema = v.object({
  jobId: v.optional(v.string()),
});

const restoreBodySchema = v.object({
  force: v.optional(v.boolean()),
});

const schedulePreviewQuerySchema = v.object({
  expression: v.string(),
});

function contentDisposition(filename: string): string {
  const fallback = filename
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export const backupRoutes = new Elysia()
  .get("/api/backups/recipes", () => {
    return { recipes: listRecipes() };
  })
  .get(
    "/api/backups/schedule/preview",
    { query: schedulePreviewQuerySchema },
    ({ query }) => previewCronSchedule(query.expression)
  )
  .get("/api/backups/jobs", async () => {
    return listBackupJobs();
  })
  .get("/api/backups/jobs/:id", async ({ params }) => {
    return { job: await getBackupJob(params.id) };
  })
  .post(
    "/api/backups/jobs",
    { body: createJobSchema },
    async ({ body, set }) => {
      const result = await createBackupJob(body as BackupJobInput);
      set.status = 201;
      return result;
    }
  )
  .put(
    "/api/backups/jobs/:id",
    { body: updateJobSchema },
    async ({ params, body }) => {
      return updateBackupJob(params.id, body as BackupJobInput);
    }
  )
  .delete("/api/backups/jobs/:id", async ({ params }) => {
    return deleteBackupJob(params.id);
  })
  .post("/api/backups/jobs/:id/run", async ({ params, set }) => {
    const result = await startBackupRun(params.id);
    set.status = 201;
    return result;
  })
  .get(
    "/api/backups/runs",
    { query: runsQuerySchema },
    async ({ query }) => {
      return listBackupRuns(query.jobId);
    }
  )
  .get("/api/backups/runs/:id", async ({ params }) => {
    return { run: await getBackupRun(params.id) };
  })
  .get("/api/backups/destinations", async () => {
    return listBackupDestinations();
  })
  .post(
    "/api/backups/destinations",
    { body: createDestinationSchema },
    async ({ body, set }) => {
      const result = await createBackupDestination(body);
      set.status = 201;
      return result;
    }
  )
  .put(
    "/api/backups/destinations/:id",
    { body: updateDestinationSchema },
    async ({ params, body }) => {
      return updateBackupDestination(params.id, body);
    }
  )
  .delete("/api/backups/destinations/:id", async ({ params }) => {
    return deleteBackupDestination(params.id);
  })
  .post("/api/backups/destinations/:id/test", async ({ params }) => {
    return testBackupDestination(params.id);
  })
  .post(
    "/api/backups/artifacts/:id/restore",
    async ({ params, body, set }) => {
      const parsed = v.safeParse(restoreBodySchema, body ?? {});
      if (!parsed.success) {
        throw new ValidationError("Invalid restore request body");
      }
      const result = await startBackupRestore(params.id, {
        force: parsed.output.force === true,
      });
      set.status = 201;
      return result;
    }
  )
  .get(
    "/api/backups/restores",
    { query: runsQuerySchema },
    async ({ query }) => {
      return listBackupRestores(query.jobId);
    }
  )
  .get("/api/backups/restores/:id", async ({ params }) => {
    return { restore: await getBackupRestore(params.id) };
  })
  .get("/api/backups/artifacts/:id/download", async ({ params }) => {
    const { file, filename, size } = await readBackupArtifact(params.id);
    return new Response(file.stream(), {
      status: 200,
      headers: {
        "content-type": "application/gzip",
        "content-length": String(size),
        "content-disposition": contentDisposition(filename),
      },
    });
  });
