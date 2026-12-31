import { t, Validator } from "elysia";

const envSchema = t.Object({
  NODE_ENV: t.Optional(t.String()),
  PATH: t.Optional(t.String()),
  PORT: t.Optional(t.String({ pattern: "^\\d+$" })),
  WEB_ROOT: t.Optional(t.String()),
  DATA_DIR: t.Optional(t.String()),
  DATABASE_PATH: t.Optional(t.String()),
  HOST_DATA_DIR: t.Optional(t.String()),
  SECRET_FILE_ROOTS: t.Optional(t.String()),
  DOCKER_CONFIG: t.Optional(t.String()),
  LABER_VERSION: t.Optional(t.String()),
  BETTER_AUTH_SECRET: t.Optional(t.String({ minLength: 1 })),
  BETTER_AUTH_BASE_URL: t.Optional(t.String({ format: "uri" })),
});

export type Env = {
  NODE_ENV?: string;
  PATH?: string;
  PORT: number;
  WEB_ROOT?: string;
  DATA_DIR?: string;
  DATABASE_PATH?: string;
  HOST_DATA_DIR?: string;
  SECRET_FILE_ROOTS?: string;
  DOCKER_CONFIG?: string;
  LABER_VERSION?: string;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_BASE_URL?: string;
};

const envValidator = Validator.create(envSchema);
const trackedKeys = Object.keys(envSchema.properties) as Array<
  keyof typeof envSchema.properties
>;

let cachedSnapshot: string | undefined;
let cachedEnv: Env | undefined;

function parseEnv(): Env {
  const snapshot = JSON.stringify(
    trackedKeys.map((key) => process.env[key] ?? null)
  );
  if (cachedEnv && snapshot === cachedSnapshot) return cachedEnv;

  if (!envValidator.Check(process.env)) {
    const details = envValidator
      .Errors(process.env)
      .map((issue) => {
        const path = issue.instancePath.replace(/^\//, "");
        return `${path || "env"}: ${issue.message}`;
      })
      .join("; ");
    throw new Error(`Invalid environment: ${details}`);
  }
  const raw = envValidator.FromSync(process.env) as {
    [key: string]: unknown;
  };
  const port = Number(raw.PORT ?? "3001");
  if (port < 1 || port > 65535) {
    throw new Error(
      `Invalid environment: PORT: PORT must be between 1 and 65535`
    );
  }
  const parsed: Env = {
    NODE_ENV: raw.NODE_ENV as string | undefined,
    PATH: raw.PATH as string | undefined,
    PORT: port,
    WEB_ROOT: raw.WEB_ROOT as string | undefined,
    DATA_DIR: raw.DATA_DIR as string | undefined,
    DATABASE_PATH: raw.DATABASE_PATH as string | undefined,
    HOST_DATA_DIR: raw.HOST_DATA_DIR as string | undefined,
    SECRET_FILE_ROOTS: raw.SECRET_FILE_ROOTS as string | undefined,
    DOCKER_CONFIG: raw.DOCKER_CONFIG as string | undefined,
    LABER_VERSION: raw.LABER_VERSION as string | undefined,
    BETTER_AUTH_SECRET: raw.BETTER_AUTH_SECRET as string | undefined,
    BETTER_AUTH_BASE_URL: raw.BETTER_AUTH_BASE_URL as string | undefined,
  };
  cachedSnapshot = snapshot;
  cachedEnv = parsed;
  return parsed;
}

export function getProcessEnv(): NodeJS.ProcessEnv {
  return process.env;
}

export const env = {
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
} satisfies Record<keyof Env, unknown>;
