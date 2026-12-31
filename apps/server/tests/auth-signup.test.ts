import "./setup";
import { describe, it, expect, beforeAll } from "bun:test";
import { db, user } from "@laber/db";
import { count } from "drizzle-orm";
import { app } from "../src/app";
import { getSessionUser } from "../src/plugins/auth";
import { OWNER_EMAIL, OWNER_PASSWORD, jsonReq, req } from "./helpers";

async function userCount(): Promise<number> {
  const [result] = await db.select({ count: count() }).from(user);
  return result.count;
}

async function signUpRequest(email: string): Promise<Response> {
  return app.handle(
    jsonReq("/api/auth/sign-up/email", "POST", {
      name: "Test User",
      email,
      password: OWNER_PASSWORD,
    })
  );
}

beforeAll(async () => {
  await db.delete(user);
});

describe("single-operator sign-up", () => {
  it("reports needsSetup before the first account exists", async () => {
    expect(await userCount()).toBe(0);
    const res = await app.handle(req("/api/setup/status"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ needsSetup: true });
  });

  it("allows sign-up when there are no users", async () => {
    const res = await signUpRequest(OWNER_EMAIL);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      user: { email: string };
    };
    expect(body.user.email).toBe(OWNER_EMAIL);
    expect(await userCount()).toBe(1);

    const status = await app.handle(req("/api/setup/status"));
    expect(await status.json()).toEqual({ needsSetup: false });
  });

  it("rejects sign-up once a user exists", async () => {
    const res = await signUpRequest(
      `second-${crypto.randomUUID()}@example.com`
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("SIGN_UP_CLOSED");
    expect(await userCount()).toBe(1);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("still lets the owner sign in", async () => {
    const res = await app.handle(
      jsonReq("/api/auth/sign-in/email", "POST", {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      })
    );
    expect(res.status).toBe(200);
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect(cookie).not.toBe("");
    const session = await app.handle(
      req("/api/auth/get-session", { headers: { cookie } })
    );
    expect(session.status).toBe(200);
    const body = (await session.json()) as { user: { email: string } };
    expect(body.user.email).toBe(OWNER_EMAIL);
  });

  it("getSessionUser returns null without a session cookie", async () => {
    expect(await getSessionUser(req("/api/auth/get-session"))).toBeNull();
  });

  it("getSessionUser returns the user for a valid session cookie", async () => {
    const res = await app.handle(
      jsonReq("/api/auth/sign-in/email", "POST", {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      })
    );
    expect(res.status).toBe(200);
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

    const user = await getSessionUser(
      req("/api/auth/get-session", { headers: { cookie } })
    );
    expect(user?.email).toBe(OWNER_EMAIL);
  });
});
