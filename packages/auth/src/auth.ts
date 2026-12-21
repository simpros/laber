import { APIError, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { count, db, schema, user } from "@laber/db";
import { resolveAuthConfig } from "./config";

const { baseURL, secret } = resolveAuthConfig();

async function countUsers(): Promise<number> {
  const [row] = await db.select({ count: count() }).from(user);
  return row.count;
}

export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "sqlite", schema }),
  basePath: "/api/auth",
  baseURL,
  secret,
  emailAndPassword: {
    enabled: true,
  },
  databaseHooks: {
    user: {
      create: {
        // The authoritative gate: disableSignUp is a module-init boolean and
        // cannot allow the first account while blocking later ones.
        before: async () => {
          if ((await countUsers()) > 0) {
            throw APIError.from("FORBIDDEN", {
              message:
                "Sign-up is closed; this instance has a single owner account",
              code: "SIGN_UP_CLOSED",
            });
          }
        },
      },
    },
  },
});

export type Auth = typeof auth;
