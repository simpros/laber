import { auth } from "@laber/auth";
import { UnauthorizedError } from "../libs/errors";

// Null means no session; a throw propagates as 500, so an auth outage never reads as logged out.
export async function getSessionUser(request: Request) {
  const result = await auth.api.getSession({
    headers: request.headers,
  });
  return result?.user ?? null;
}

export async function requireOwner({ request }: { request: Request }) {
  if (request.method === "OPTIONS") return;
  // Single-operator model: any authenticated session is the owner.
  const user = await getSessionUser(request);
  if (!user) return new UnauthorizedError();
}

export const ownerGuard = { beforeHandle: requireOwner };
