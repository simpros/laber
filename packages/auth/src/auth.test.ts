import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it, expect, beforeAll } from "bun:test";

const dir = mkdtempSync(join(tmpdir(), "laber-auth-test-"));
process.env.DATA_DIR = join(dir, "data");
process.env.DATABASE_PATH = join(dir, "data", "laber.db");

const TEST_SECRET =
  "auth-test-secret-0123456789abcdef-auth-test-secret-0123456789abcdef";
const TEST_BASE_URL = "http://localhost:3001";
process.env.BETTER_AUTH_SECRET = TEST_SECRET;
process.env.BETTER_AUTH_BASE_URL = TEST_BASE_URL;

const { db, runMigrations } = await import("@laber/db");
const { auth } = await import("./auth");

runMigrations();

const OWNER_EMAIL = "owner@example.test";
const OWNER_PASSWORD = "test-password-123";

function userCount(): number {
  const row = db.$client
    .query("SELECT COUNT(*) AS count FROM user")
    .get() as { count: number };
  return row.count;
}

function signUp(email: string): Promise<Response> {
  return auth.handler(
    new Request(`${TEST_BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: TEST_BASE_URL,
      },
      body: JSON.stringify({
        name: "Test User",
        email,
        password: OWNER_PASSWORD,
      }),
    })
  );
}

beforeAll(() => {
  db.$client.run("DELETE FROM user");
});

describe("auth config wiring", () => {
  it("uses the env secret and base URL instead of dev fallbacks", () => {
    expect(auth.options.secret).toBe(TEST_SECRET);
    expect(auth.options.baseURL).toBe(TEST_BASE_URL);
  });
});

describe("single-operator sign-up policy", () => {
  it("allows sign-up when there are no users", async () => {
    expect(userCount()).toBe(0);

    const res = await signUp(OWNER_EMAIL);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { email: string } };
    expect(body.user.email).toBe(OWNER_EMAIL);
    expect(userCount()).toBe(1);
  }, 60000);

  it("rejects sign-up once a user exists", async () => {
    expect(userCount()).toBe(1);

    const res = await signUp("second@example.test");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("SIGN_UP_CLOSED");
    expect(userCount()).toBe(1);
    expect(res.headers.getSetCookie()).toEqual([]);
  }, 60000);
});
