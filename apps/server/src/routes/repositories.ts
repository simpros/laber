import { Elysia } from "elysia";
import * as v from "valibot";
import {
  getRepository,
  listRepositories,
  cloneAndRegisterRepo,
  syncRepository,
  deleteRepository,
} from "../lib/repositories";

const addRepositoryBodySchema = v.object({
  name: v.pipe(v.string(), v.nonEmpty()),
  url: v.pipe(v.string(), v.nonEmpty()),
  branch: v.optional(v.string(), "main"),
  stacksPath: v.optional(v.string(), "stacks"),
  sshPrivateKey: v.optional(v.nullable(v.string()), null),
});

export const repositoryRoutes = new Elysia()
  .get("/api/repositories", async () => {
    return listRepositories();
  })
  .get("/api/repositories/:id", async ({ params }) => {
    return getRepository(params.id);
  })
  .post(
    "/api/repositories",
    { body: addRepositoryBodySchema },
    async ({ body, set }) => {
      const result = await cloneAndRegisterRepo({
        name: body.name,
        url: body.url,
        branch: body.branch,
        stacksPath: body.stacksPath,
        sshPrivateKey: body.sshPrivateKey,
      });

      set.status = 201;
      return result;
    }
  )
  .post("/api/repositories/:id/sync", async ({ params }) => {
    return syncRepository(params.id);
  })
  .delete("/api/repositories/:id", async ({ params }) => {
    return deleteRepository(params.id);
  });
