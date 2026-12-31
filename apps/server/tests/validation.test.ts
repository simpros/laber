import "./setup";
import { beforeAll, describe, expect, it } from "bun:test";
import { app } from "../src/app";
import { jsonReq, ownerSession, req } from "./helpers";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

const validId = "A".repeat(21);

async function expectValidation(res: Response) {
  expect(res.status).toBe(422);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  const body = (await res.json()) as {
    type: string;
    code: string;
    status: number;
    errors?: unknown[];
  };
  expect(body).toMatchObject({
    type: "validation",
    code: "validation",
    status: 422,
  });
  expect(Array.isArray(body.errors)).toBe(true);
}

describe("request validation", () => {
  it("rejects malformed path identifiers with validation problem documents", async () => {
    const cases: Array<[string, string, unknown?]> = [
      ["GET", "/api/backups/jobs/bad"],
      ["PUT", "/api/backups/jobs/bad", {}],
      ["DELETE", "/api/backups/jobs/bad"],
      ["POST", "/api/backups/jobs/bad/run"],
      ["GET", "/api/backups/runs/bad"],
      ["PUT", "/api/backups/destinations/bad", {}],
      ["DELETE", "/api/backups/destinations/bad"],
      ["POST", "/api/backups/destinations/bad/test"],
      ["POST", "/api/backups/artifacts/bad/restore", {}],
      ["GET", "/api/backups/artifacts/bad/download"],
      ["GET", "/api/backups/restores/bad"],
      ["PUT", "/api/hosts/bad", {}],
      ["DELETE", "/api/hosts/bad"],
      ["POST", "/api/hosts/bad/test"],
      ["GET", "/api/repositories/bad"],
      ["POST", "/api/repositories/bad/sync"],
      ["DELETE", "/api/repositories/bad"],
      ["POST", "/api/stacks/bad%2Fname/deploy"],
      ["GET", "/api/core/dynamic/bad.txt"],
      ["PUT", "/api/core/dynamic/bad.txt", { content: "http: {}\n" }],
    ];
    for (const [method, path, body] of cases) {
      const res = await app.handle(
        method === "GET"
          ? req(path, { method, headers: { cookie } })
          : jsonReq(path, method, body ?? {}, cookie)
      );
      await expectValidation(res);
    }
  });

  it("returns domain 404s for well-formed unknown identifiers", async () => {
    const cases: Array<[string, string, string]> = [
      ["GET", `/api/backups/jobs/${validId}`, "Backup job not found"],
      ["GET", `/api/repositories/${validId}`, "Repository not found"],
    ];
    for (const [method, path, detail] of cases) {
      const res = await app.handle(
        req(path, { method, headers: { cookie } })
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({
        type: "NOT_FOUND",
        code: "NOT_FOUND",
        detail,
      });
    }
  });

  it("validates backup query and body fields", async () => {
    for (const path of [
      "/api/backups/schedule/preview",
      "/api/backups/schedule/preview?expression=",
      "/api/backups/runs?jobId=bad",
      "/api/backups/restores?jobId=bad",
    ]) {
      await expectValidation(
        await app.handle(req(path, { headers: { cookie } }))
      );
    }
    const preview = await app.handle(
      req(
        `/api/backups/schedule/preview?expression=${encodeURIComponent("0 3 * * *")}`,
        { headers: { cookie } }
      )
    );
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      expression: "0 3 * * *",
      valid: true,
      error: null,
    });

    const invalidBodies: unknown[] = [
      {},
      { name: "", recipe: "sqlite" },
      { name: "x", recipe: "sqlite", keepCount: 0 },
      { name: "x", recipe: "sqlite", keepCount: 1.5 },
      { name: "x", recipe: "sqlite", keepCount: "2" },
      { name: "x", recipe: "sqlite", stackId: "bad" },
      { name: "x", recipe: "sqlite", destinationIds: ["bad"] },
      { name: "x", recipe: "sqlite", enabled: "yes" },
    ];
    for (const body of invalidBodies) {
      await expectValidation(
        await app.handle(
          jsonReq("/api/backups/jobs", "POST", body, cookie)
        )
      );
    }
    await expectValidation(
      await app.handle(
        jsonReq(
          "/api/backups/destinations",
          "POST",
          { name: "x", kind: "nope" },
          cookie
        )
      )
    );
    await expectValidation(
      await app.handle(
        jsonReq(
          "/api/backups/artifacts/AAAAAAAAAAAAAAAAAAAAA/restore",
          "POST",
          { force: "yes" },
          cookie
        )
      )
    );
  });

  it("rejects container paths with backslashes or NULs after newlines", async () => {
    for (const paths of [["/a\n/b\\c"], ["/a\n/b\0c"]]) {
      const res = await app.handle(
        jsonReq(
          "/api/backups/jobs",
          "POST",
          {
            name: "bad-path",
            recipe: "container-files",
            config: { container: "c", paths },
          },
          cookie
        )
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "VALIDATION" });
    }
  });

  it("validates core config, dynamic file bodies and log queries", async () => {
    await expectValidation(
      await app.handle(
        jsonReq("/api/core/config", "PUT", { NOPE: "x" }, cookie)
      )
    );
    await expectValidation(
      await app.handle(
        jsonReq("/api/core/config", "PUT", { ROOT_DOMAIN: 1 }, cookie)
      )
    );
    await expectValidation(
      await app.handle(
        jsonReq("/api/core/dynamic/a.yml", "PUT", {}, cookie)
      )
    );
    for (const path of [
      "/api/core/logs?tail=abc",
      "/api/core/logs?tail=1.5",
      "/api/core/logs?follow=yes",
      "/api/stacks/demo/logs?tail=abc",
      "/api/stacks/demo/logs?follow=yes",
    ]) {
      await expectValidation(
        await app.handle(req(path, { headers: { cookie } }))
      );
    }
  });

  it("validates host, repository, stack and system bodies", async () => {
    const hostBodies: unknown[] = [
      {},
      { sshHost: "box.lan", sshUser: "deploy" },
      { name: " ", sshHost: "box.lan", sshUser: "deploy" },
      { name: "box", sshHost: "a b", sshUser: "deploy" },
      { name: "box", sshHost: "box.lan", sshUser: "bad;user" },
      { name: "box", sshHost: "box.lan", sshUser: "deploy", sshPort: 0 },
      {
        name: "box",
        sshHost: "box.lan",
        sshUser: "deploy",
        sshPort: 70000,
      },
      {
        name: "box",
        sshHost: "box.lan",
        sshUser: "deploy",
        sshPort: "2222",
      },
      {
        name: "box",
        sshHost: "box.lan",
        sshUser: "deploy",
        remoteRoot: "relative",
      },
      {
        name: "box",
        sshHost: "box.lan",
        sshUser: "deploy",
        remoteRoot: "/a/../b",
      },
    ];
    for (const body of hostBodies) {
      await expectValidation(
        await app.handle(jsonReq("/api/hosts", "POST", body, cookie))
      );
    }

    for (const body of [{}, { name: "", url: "" }, { name: "x" }]) {
      await expectValidation(
        await app.handle(
          jsonReq("/api/repositories", "POST", body, cookie)
        )
      );
    }

    const stackCases: Array<[string, unknown]> = [
      ["/api/stacks/demo/pin", { commit: "main" }],
      ["/api/stacks/demo/pin", { commit: "a".repeat(12) }],
      ["/api/stacks/demo/pin", {}],
      ["/api/stacks/demo/host", { hostId: "bad" }],
      ["/api/stacks/demo/host", {}],
      ["/api/stacks/demo/compose", { content: "" }],
      ["/api/stacks/demo/compose", {}],
      ["/api/stacks/demo/env", { entries: "nope" }],
      [
        "/api/stacks/demo/env",
        { entries: [{ key: "BAD\nKEY", value: "v", isSecret: false }] },
      ],
      [
        "/api/stacks/demo/secrets",
        { entries: [{ name: "../bad", value: "v" }] },
      ],
    ];
    for (const [path, body] of stackCases) {
      await expectValidation(
        await app.handle(jsonReq(path, "PUT", body, cookie))
      );
    }

    await expectValidation(
      await app.handle(
        req("/api/system/version?refresh=yes", { headers: { cookie } })
      )
    );
    await expectValidation(
      await app.handle(
        jsonReq(
          "/api/system/update",
          "POST",
          { version: "latest" },
          cookie
        )
      )
    );
  });

  it("keeps success shapes for representative read endpoints", async () => {
    const recipes = await app.handle(
      req("/api/backups/recipes", { headers: { cookie } })
    );
    expect(recipes.status).toBe(200);
    expect(await recipes.json()).toEqual({
      recipes: expect.any(Array),
    });

    const hosts = await app.handle(
      req("/api/hosts", { headers: { cookie } })
    );
    expect(hosts.status).toBe(200);
    expect(await hosts.json()).toEqual({ hosts: expect.any(Array) });

    const repositories = await app.handle(
      req("/api/repositories", { headers: { cookie } })
    );
    expect(repositories.status).toBe(200);
    expect(await repositories.json()).toEqual({
      repositories: expect.any(Array),
      stacks: expect.any(Array),
    });

    const stacks = await app.handle(
      req("/api/stacks", { headers: { cookie } })
    );
    expect(stacks.status).toBe(200);
    expect(await stacks.json()).toEqual(expect.any(Array));

    const core = await app.handle(
      req("/api/core", { headers: { cookie } })
    );
    expect(core.status).toBe(200);
    expect(await core.json()).toMatchObject({
      config: expect.any(Object),
      coreServices: expect.any(Array),
      isConfigured: expect.any(Boolean),
      hasComposeFile: expect.any(Boolean),
    });
  });
});
