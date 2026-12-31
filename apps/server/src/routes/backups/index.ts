import { Elysia } from "elysia";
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
} from "./service";
import { listRecipes } from "./recipes";
import { previewCronSchedule } from "./scheduler";
import * as BackupsModel from "./model";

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
    { query: BackupsModel.SchedulePreviewGet.Query },
    ({ query }) => previewCronSchedule(query.expression)
  )
  .get("/api/backups/jobs", async () => {
    return listBackupJobs();
  })
  .get(
    "/api/backups/jobs/:id",
    { params: BackupsModel.JobById.Params },
    async ({ params }) => {
      return { job: await getBackupJob(params.id) };
    }
  )
  .post(
    "/api/backups/jobs",
    { body: BackupsModel.JobsPost.Body },
    async ({ body, set }) => {
      const result = await createBackupJob(body);
      set.status = 201;
      return result;
    }
  )
  .put(
    "/api/backups/jobs/:id",
    {
      params: BackupsModel.JobById.Params,
      body: BackupsModel.JobsByIdPut.Body,
    },
    async ({ params, body }) => {
      return updateBackupJob(params.id, body);
    }
  )
  .delete(
    "/api/backups/jobs/:id",
    { params: BackupsModel.JobById.Params },
    async ({ params }) => {
      return deleteBackupJob(params.id);
    }
  )
  .post(
    "/api/backups/jobs/:id/run",
    { params: BackupsModel.JobById.Params },
    async ({ params, set }) => {
      const result = await startBackupRun(params.id);
      set.status = 201;
      return result;
    }
  )
  .get(
    "/api/backups/runs",
    { query: BackupsModel.RunsGet.Query },
    async ({ query }) => {
      return listBackupRuns(query.jobId);
    }
  )
  .get(
    "/api/backups/runs/:id",
    { params: BackupsModel.RunById.Params },
    async ({ params }) => {
      return { run: await getBackupRun(params.id) };
    }
  )
  .get("/api/backups/destinations", async () => {
    return listBackupDestinations();
  })
  .post(
    "/api/backups/destinations",
    { body: BackupsModel.DestinationsPost.Body },
    async ({ body, set }) => {
      const result = await createBackupDestination(body);
      set.status = 201;
      return result;
    }
  )
  .put(
    "/api/backups/destinations/:id",
    {
      params: BackupsModel.DestinationById.Params,
      body: BackupsModel.DestinationsByIdPut.Body,
    },
    async ({ params, body }) => {
      return updateBackupDestination(params.id, body);
    }
  )
  .delete(
    "/api/backups/destinations/:id",
    { params: BackupsModel.DestinationById.Params },
    async ({ params }) => {
      return deleteBackupDestination(params.id);
    }
  )
  .post(
    "/api/backups/destinations/:id/test",
    { params: BackupsModel.DestinationById.Params },
    async ({ params }) => {
      return testBackupDestination(params.id);
    }
  )
  .post(
    "/api/backups/artifacts/:id/restore",
    {
      params: BackupsModel.ArtifactById.Params,
      body: BackupsModel.ArtifactsByIdRestorePost.Body,
    },
    async ({ params, body, set }) => {
      const result = await startBackupRestore(params.id, {
        force: body?.force === true,
      });
      set.status = 201;
      return result;
    }
  )
  .get(
    "/api/backups/restores",
    { query: BackupsModel.RestoresGet.Query },
    async ({ query }) => {
      return listBackupRestores(query.jobId);
    }
  )
  .get(
    "/api/backups/restores/:id",
    { params: BackupsModel.RestoreById.Params },
    async ({ params }) => {
      return { restore: await getBackupRestore(params.id) };
    }
  )
  .get(
    "/api/backups/artifacts/:id/download",
    { params: BackupsModel.ArtifactById.Params },
    async ({ params }) => {
      const { stream, filename, size } = await readBackupArtifact(
        params.id
      );
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/gzip",
          "content-length": String(size),
          "content-disposition": contentDisposition(filename),
        },
      });
    }
  );
