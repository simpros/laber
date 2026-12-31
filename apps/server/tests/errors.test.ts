import "./setup";
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { ownerSession, req, jsonReq } from "./helpers";
import { dockerStub, resetDockerStub } from "./docker-stub";

let cookie = "";

beforeAll(async () => {
  ({ cookie } = await ownerSession());
});

afterEach(() => {
  resetDockerStub();
});

describe("problem documents", () => {
  it("renders a domain error as an RFC 9457 problem document", async () => {
    const res = await app.handle(
      req("/api/stacks/no-such-stack", { headers: { cookie } })
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await res.json()).toEqual({
      type: "NOT_FOUND",
      code: "NOT_FOUND",
      title: "Not Found",
      status: 404,
      detail: "Stack not found",
    });
  });

  it("renders conflict and validation domain errors", async () => {
    const created = await app.handle(
      jsonReq(
        "/api/backups/destinations",
        "POST",
        { name: "problem-conflict", kind: "local" },
        cookie
      )
    );
    expect(created.status).toBe(201);
    const { destination } = (await created.json()) as {
      destination: { id: string };
    };
    try {
      const conflict = await app.handle(
        jsonReq(
          "/api/backups/destinations",
          "POST",
          { name: "problem-conflict", kind: "local" },
          cookie
        )
      );
      expect(conflict.status).toBe(409);
      expect(conflict.headers.get("content-type")).toBe(
        "application/problem+json"
      );
      expect(await conflict.json()).toMatchObject({
        type: "CONFLICT",
        code: "CONFLICT",
        title: "Conflict",
        status: 409,
        detail: expect.any(String),
      });
    } finally {
      await app.handle(
        req(`/api/backups/destinations/${destination.id}`, {
          method: "DELETE",
          headers: { cookie },
        })
      );
    }

    const validation = await app.handle(
      jsonReq(
        "/api/core/config",
        "PUT",
        { EXTRA_NETWORKS: "auth net" },
        cookie
      )
    );
    expect(validation.status).toBe(400);
    expect(validation.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await validation.json()).toMatchObject({
      type: "VALIDATION",
      code: "VALIDATION",
      title: "Bad Request",
      status: 400,
      detail: expect.stringContaining("Invalid network name"),
    });
  });

  it("renders action failures as a problem document", async () => {
    const hostDir = mkdtempSync(join(tmpdir(), "laber-error-"));
    const previous = process.env.HOST_DATA_DIR;
    process.env.HOST_DATA_DIR = hostDir;
    writeFileSync(join(hostDir, "core"), "");
    try {
      const res = await app.handle(
        req("/api/core/dynamic", { headers: { cookie } })
      );
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toBe(
        "application/problem+json"
      );
      expect(await res.json()).toMatchObject({
        type: "ACTION_FAILED",
        code: "ACTION_FAILED",
        title: "Internal Server Error",
        status: 500,
        detail: expect.stringContaining("core"),
      });
    } finally {
      if (previous === undefined) delete process.env.HOST_DATA_DIR;
      else process.env.HOST_DATA_DIR = previous;
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("renders built-in validation and parse problem documents with extension members", async () => {
    const validation = await app.handle(
      req("/api/system/version?refresh=yes", { headers: { cookie } })
    );
    expect(validation.status).toBe(422);
    expect(validation.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    const validationBody = (await validation.json()) as Record<
      string,
      unknown
    >;
    expect(validationBody).toMatchObject({
      type: "validation",
      code: "validation",
      title: "Validation Error",
      status: 422,
    });
    expect(Array.isArray(validationBody.errors)).toBe(true);
    expect(
      (validationBody.errors as Array<Record<string, unknown>>)[0]
    ).toMatchObject({
      message: expect.any(String),
    });

    const parse = await app.handle(
      req("/api/system/update", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: "{",
      })
    );
    expect(parse.status).toBe(400);
    expect(parse.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await parse.json()).toMatchObject({
      type: "parse",
      code: "parse",
      title: "Bad Request",
      status: 400,
    });
  });

  it("renders duplicate query parameters as a problem document", async () => {
    const res = await app.handle(
      req("/api/stacks/demo/logs?tail=1&tail=2", { headers: { cookie } })
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await res.json()).toEqual({
      type: "INVALID_REQUEST",
      code: "INVALID_REQUEST",
      title: "Bad Request",
      status: 400,
      detail: "Invalid request",
    });
  });

  it("renders an unhandled throw as the default 500 problem document", async () => {
    dockerStub.listContainers = async () => {
      throw new Error("docker exploded");
    };
    const res = await app.handle(
      req("/api/core/logs", { headers: { cookie } })
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe(
      "application/problem+json"
    );
    expect(await res.json()).toMatchObject({
      type: "internal-server-error",
      code: "internal-server-error",
      title: "Internal Server Error",
      status: 500,
      detail: "docker exploded",
    });
  });

  it("hides unhandled detail in production", async () => {
    dockerStub.listContainers = async () => {
      throw new Error("secret internals");
    };
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res = await app.handle(
        req("/api/core/logs", { headers: { cookie } })
      );
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toBe(
        "application/problem+json"
      );
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        type: "internal-server-error",
        code: "internal-server-error",
        title: "Internal Server Error",
        status: 500,
      });
      expect(body).not.toHaveProperty("detail");
      expect(JSON.stringify(body)).not.toContain("secret internals");
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });
});
