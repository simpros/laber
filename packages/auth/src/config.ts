export type AuthConfig = {
  baseURL: string;
  secret: string;
};

export function resolveAuthConfig(
  env: Record<string, string | undefined> = process.env
): AuthConfig {
  return {
    baseURL: env.BETTER_AUTH_BASE_URL ?? "http://localhost:5173",
    secret: env.BETTER_AUTH_SECRET ?? "dev-secret-change-me",
  };
}
