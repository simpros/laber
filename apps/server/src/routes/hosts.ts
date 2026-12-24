import { Elysia } from "elysia";
import * as v from "valibot";
import {
  createHost,
  deleteHost,
  listHosts,
  testHostById,
  updateHost,
} from "../lib/hosts";

const createHostSchema = v.object({
  name: v.string(),
  sshHost: v.string(),
  sshPort: v.optional(v.number(), 22),
  sshUser: v.string(),
  sshPrivateKey: v.optional(v.nullable(v.string()), null),
  remoteRoot: v.optional(v.string(), "/opt/laber"),
});

const updateHostSchema = v.object({
  name: v.optional(v.string()),
  sshHost: v.optional(v.string()),
  sshPort: v.optional(v.number()),
  sshUser: v.optional(v.string()),
  sshPrivateKey: v.optional(v.nullable(v.string())),
  remoteRoot: v.optional(v.string()),
});

export const hostRoutes = new Elysia()
  .get("/api/hosts", async () => {
    return listHosts();
  })
  .post(
    "/api/hosts",
    { body: createHostSchema },
    async ({ body, set }) => {
      const result = await createHost(body);
      set.status = 201;
      return result;
    }
  )
  .put(
    "/api/hosts/:id",
    { body: updateHostSchema },
    async ({ params, body }) => {
      return updateHost(params.id, body);
    }
  )
  .delete("/api/hosts/:id", async ({ params }) => {
    return deleteHost(params.id);
  })
  .post("/api/hosts/:id/test", async ({ params }) => {
    return testHostById(params.id);
  });
