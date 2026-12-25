import { Elysia } from "elysia";
import * as v from "valibot";
import { listStacks, getStackDetail } from "../lib/stacks";
import {
  deployStackByName,
  redeployStackByName,
} from "../lib/stack-deploy";
import { runStackOp } from "../lib/compose-actions";
import {
  replaceStackEnv,
  replaceStackSecrets,
  saveComposeContent,
} from "../lib/stack-config";
import { setStackHost } from "../lib/hosts";
import { listStackCommits, setStackPin } from "../lib/stack-pins";

const saveEnvBodySchema = v.object({
  entries: v.array(
    v.object({
      key: v.string(),
      value: v.nullable(v.string()),
      isSecret: v.boolean(),
    })
  ),
});

const saveSecretsBodySchema = v.object({
  entries: v.array(
    v.object({
      name: v.string(),
      value: v.nullable(v.string()),
    })
  ),
});

const saveComposeBodySchema = v.object({
  content: v.pipe(
    v.string(),
    v.nonEmpty("Compose content must not be empty")
  ),
});

const pinBodySchema = v.object({
  commit: v.nullable(v.string()),
});

const hostBodySchema = v.object({
  hostId: v.nullable(v.string()),
});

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
    { body: pinBodySchema },
    async ({ params, body }) => {
      return setStackPin(params.name, body.commit);
    }
  )
  .put(
    "/api/stacks/:name/host",
    { body: hostBodySchema },
    async ({ params, body }) => {
      return setStackHost(params.name, body.hostId);
    }
  )
  .put(
    "/api/stacks/:name/compose",
    { body: saveComposeBodySchema },
    async ({ params, body }) => {
      return saveComposeContent(params.name, body.content);
    }
  )
  .put(
    "/api/stacks/:name/env",
    { body: saveEnvBodySchema },
    async ({ params, body }) => {
      return replaceStackEnv(params.name, body.entries);
    }
  )
  .put(
    "/api/stacks/:name/secrets",
    { body: saveSecretsBodySchema },
    async ({ params, body }) => {
      return replaceStackSecrets(params.name, body.entries);
    }
  );
