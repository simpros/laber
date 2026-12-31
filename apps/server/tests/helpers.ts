import { app } from "../src/app";

export const BASE_URL = "http://localhost";

export const OWNER_EMAIL = "owner@example.com";
export const OWNER_PASSWORD = "test-password-123";

export function req(path: string, init?: RequestInit): Request {
  return new Request(`${BASE_URL}${path}`, init);
}

export function jsonReq(
  path: string,
  method: string,
  body: unknown,
  cookie?: string
): Request {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  return req(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function sessionCookie(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [];
  return setCookies.map((c) => c.split(";")[0]).join("; ");
}

export async function signUp(
  email?: string
): Promise<{ email: string; cookie: string }> {
  const address = email ?? `test-${crypto.randomUUID()}@example.com`;
  const res = await app.handle(
    jsonReq("/api/auth/sign-up/email", "POST", {
      name: "Test User",
      email: address,
      password: OWNER_PASSWORD,
    })
  );
  if (res.status >= 400) {
    throw new Error(`sign-up failed: ${res.status} ${await res.text()}`);
  }
  const cookie = sessionCookie(res);
  if (!cookie) throw new Error("sign-up did not set a session cookie");
  return { email: address, cookie };
}

// Single-operator model: tests share the one owner account, creating it on
// first use and signing in on later calls.
export async function ownerSession(): Promise<{
  email: string;
  cookie: string;
}> {
  const signUpRes = await app.handle(
    jsonReq("/api/auth/sign-up/email", "POST", {
      name: "Owner",
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    })
  );
  if (signUpRes.status < 400) {
    const cookie = sessionCookie(signUpRes);
    if (!cookie) throw new Error("sign-up did not set a session cookie");
    return { email: OWNER_EMAIL, cookie };
  }
  const signInRes = await app.handle(
    jsonReq("/api/auth/sign-in/email", "POST", {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    })
  );
  if (signInRes.status >= 400) {
    throw new Error(
      `owner sign-in failed: ${signInRes.status} ${await signInRes.text()}`
    );
  }
  const cookie = sessionCookie(signInRes);
  if (!cookie) throw new Error("sign-in did not set a session cookie");
  return { email: OWNER_EMAIL, cookie };
}
