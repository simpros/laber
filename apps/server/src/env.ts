import * as v from "valibot";

const envSchema = v.object({
  NODE_ENV: v.optional(v.string()),
  PATH: v.optional(v.string()),
  PORT: v.optional(
    v.pipe(
      v.string(),
      v.regex(/^\d+$/, "PORT must be a positive integer"),
      v.transform(Number),
      v.integer(),
      v.minValue(1, "PORT must be at least 1"),
      v.maxValue(65535, "PORT must be at most 65535")
    ),
    "3001"
  ),
  WEB_ROOT: v.optional(v.string()),
  DATA_DIR: v.optional(v.string()),
  DATABASE_PATH: v.optional(v.string()),
  HOST_DATA_DIR: v.optional(v.string()),
  SECRET_FILE_ROOTS: v.optional(v.string()),
  DOCKER_CONFIG: v.optional(v.string()),
  LABER_VERSION: v.optional(v.string()),
  BETTER_AUTH_SECRET: v.optional(
    v.pipe(v.string(), v.nonEmpty("BETTER_AUTH_SECRET must not be empty"))
  ),
  BETTER_AUTH_BASE_URL: v.optional(
    v.pipe(v.string(), v.url("BETTER_AUTH_BASE_URL must be a valid URL"))
  ),
});

export type Env = v.InferOutput<typeof envSchema>;

const trackedKeys = Object.keys(envSchema.entries) as Array<
  keyof typeof envSchema.entries
>;

let cachedSnapshot: string | undefined;
let cachedEnv: Env | undefined;

function parseEnv(): Env {
  const snapshot = JSON.stringify(
    trackedKeys.map((key) => process.env[key] ?? null)
  );
  if (cachedEnv && snapshot === cachedSnapshot) return cachedEnv;

  const result = v.safeParse(envSchema, process.env);
  if (!result.success) {
    const details = result.issues
      .map((issue) => {
        const path = issue.path?.map((item) => String(item.key)).join(".");
        return `${path || "env"}: ${issue.message}`;
      })
      .join("; ");
    throw new Error(`Invalid environment: ${details}`);
  }
  cachedSnapshot = snapshot;
  cachedEnv = result.output;
  return result.output;
}

export function getProcessEnv(): NodeJS.ProcessEnv {
  return process.env;
}

export const env: Env = {
  get NODE_ENV() {
    return parseEnv().NODE_ENV;
  },
  get PATH() {
    return parseEnv().PATH;
  },
  get PORT() {
    return parseEnv().PORT;
  },
  get WEB_ROOT() {
    return parseEnv().WEB_ROOT;
  },
  get DATA_DIR() {
    return parseEnv().DATA_DIR;
  },
  get DATABASE_PATH() {
    return parseEnv().DATABASE_PATH;
  },
  get HOST_DATA_DIR() {
    return parseEnv().HOST_DATA_DIR;
  },
  get SECRET_FILE_ROOTS() {
    return parseEnv().SECRET_FILE_ROOTS;
  },
  get DOCKER_CONFIG() {
    return parseEnv().DOCKER_CONFIG;
  },
  get LABER_VERSION() {
    return parseEnv().LABER_VERSION;
  },
  get BETTER_AUTH_SECRET() {
    return parseEnv().BETTER_AUTH_SECRET;
  },
  get BETTER_AUTH_BASE_URL() {
    return parseEnv().BETTER_AUTH_BASE_URL;
  },
};
