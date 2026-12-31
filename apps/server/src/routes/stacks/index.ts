import { Elysia } from "elysia";
import { listStacks, getStackDetail } from "./service";
import { deployStackByName, redeployStackByName } from "./stack-deploy";
import { runStackOp } from "../../libs/compose-actions";
import {
  replaceStackEnv,
  replaceStackSecrets,
  saveComposeContent,
} from "./stack-config";
import { setStackHost } from "../hosts/service";
import { listStackCommits, setStackPin } from "../../libs/stack-pins";
import * as StacksModel from "./model";

export const stackRoutes = new Elysia()
  .get("/api/stacks", async () => {
    return listStacks();
  })
  .get("/api/stacks/:name", async ({ params }) => {
    return getStackDetail(params.name);
  })
  .post("/api/stacks/:name/deploy", async ({ params }) => {
    return deployStackByName(params.name);
  })
  .post("/api/stacks/:name/redeploy", async ({ params }) => {
    return redeployStackByName(params.name);
  })
  .post("/api/stacks/:name/stop", async ({ params }) => {
    return runStackOp(params.name, "stop");
  })
  .post("/api/stacks/:name/restart", async ({ params }) => {
    return runStackOp(params.name, "restart");
  })
  .post("/api/stacks/:name/pull", async ({ params }) => {
    return runStackOp(params.name, "pull");
  })
  .get("/api/stacks/:name/commits", async ({ params }) => {
    return listStackCommits(params.name);
  })
  .put(
    "/api/stacks/:name/pin",
    { body: StacksModel.ByNamePinPut.Body },
    async ({ params, body }) => {
      return setStackPin(params.name, body.commit);
    }
  )
  .put(
    "/api/stacks/:name/host",
    { body: StacksModel.ByNameHostPut.Body },
    async ({ params, body }) => {
      return setStackHost(params.name, body.hostId);
    }
  )
  .put(
    "/api/stacks/:name/compose",
    { body: StacksModel.ByNameComposePut.Body },
    async ({ params, body }) => {
      return saveComposeContent(params.name, body.content);
    }
  )
  .put(
    "/api/stacks/:name/env",
    { body: StacksModel.ByNameEnvPut.Body },
    async ({ params, body }) => {
      return replaceStackEnv(params.name, body.entries);
    }
  )
  .put(
    "/api/stacks/:name/secrets",
    { body: StacksModel.ByNameSecretsPut.Body },
    async ({ params, body }) => {
      return replaceStackSecrets(params.name, body.entries);
    }
  );
