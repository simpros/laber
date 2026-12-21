import { APIError, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db, schema } from "@laber/db";

const baseURL =
  process.env.BETTER_AUTH_BASE_URL ?? "http://localhost:5173";
const secret = process.env.BETTER_AUTH_SECRET ?? "dev-secret-change-me";

function countUsers(): number {
  const row = db.$client
    .query("SELECT COUNT(*) AS count FROM user")
    .get() as { count: number };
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
          if (countUsers() > 0) {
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
