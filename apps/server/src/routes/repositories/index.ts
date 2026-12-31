import { Elysia } from "elysia";
import {
  getRepository,
  listRepositories,
  cloneAndRegisterRepo,
  syncRepository,
  deleteRepository,
} from "./service";
import * as RepositoriesModel from "./model";

export const repositoryRoutes = new Elysia()
  .get("/api/repositories", async () => {
    return listRepositories();
  })
  .get(
    "/api/repositories/:id",
    { params: RepositoriesModel.ById.Params },
    async ({ params }) => {
      return getRepository(params.id);
    }
  )
  .post(
    "/api/repositories",
    { body: RepositoriesModel.Post.Body },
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
  .post(
    "/api/repositories/:id/sync",
    { params: RepositoriesModel.ById.Params },
    async ({ params }) => {
      return syncRepository(params.id);
    }
  )
  .delete(
    "/api/repositories/:id",
    { params: RepositoriesModel.ById.Params },
    async ({ params }) => {
      return deleteRepository(params.id);
    }
  );
