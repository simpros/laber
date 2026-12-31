import { Elysia } from "elysia";
import {
  createHost,
  deleteHost,
  listHosts,
  testHostById,
  updateHost,
} from "./service";
import * as HostsModel from "./model";

export const hostRoutes = new Elysia()
  .get("/api/hosts", async () => {
    return listHosts();
  })
  .post(
    "/api/hosts",
    { body: HostsModel.Post.Body },
    async ({ body, set }) => {
      const result = await createHost(body);
      set.status = 201;
      return result;
    }
  )
  .put(
    "/api/hosts/:id",
    {
      params: HostsModel.ById.Params,
      body: HostsModel.ByIdPut.Body,
    },
    async ({ params, body }) => {
      return updateHost(params.id, body);
    }
  )
  .delete(
    "/api/hosts/:id",
    { params: HostsModel.ById.Params },
    async ({ params }) => {
      return deleteHost(params.id);
    }
  )
  .post(
    "/api/hosts/:id/test",
    { params: HostsModel.ById.Params },
    async ({ params }) => {
      return testHostById(params.id);
    }
  );
