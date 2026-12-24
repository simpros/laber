import { errorMessage, getLogger } from "@laber/logging";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { hostname } from "os";
import { dirname, isAbsolute, join } from "path";
import { fileURLToPath } from "url";
import * as v from "valibot";
import { parse } from "yaml";
import { spawnDocker } from "./backups/docker-cli";
import { interpolateComposeString } from "./compose-interpolation";
import { DATA_DIR } from "./config";
import { inspectContainer, pullImage } from "./docker-engine";
import { serializeEnvFile } from "./env-file";
import {
  ActionFailedError,
  ConflictError,
  ValidationError,
} from "./errors";
import { isWithin } from "./path-confinement";
import {
  describeRegistryFailure,
  fetchReleaseTags,
  pickLatestRelease,
  RELEASE_TAG,
} from "./update-check";
import {
  rewriteImagePin,
  updateLogPath,
  updateStatePath,
  writeUpdateState,
  type UpdatePlan,
  type UpdateState,
} from "./update-helper";
import { getLaberVersion } from "./version";

const logger = getLogger("server", "self-update");

const IMAGE = "ghcr.io/simpros/laber";
const DOCKER_SOCKET = "/var/run/docker.sock";
const READ_TIMEOUT_MS = 30_000;
const SYSTEM_DIR = join(DATA_DIR, "system");
// Self-update requires DATA_DIR to be the same path on the host.
export const UPDATE_LOG_PATH = updateLogPath(SYSTEM_DIR);
const HELPER_SOURCE = fileURLToPath(
  new URL("./update-helper.ts", import.meta.url).href
);

const stateSchema = v.object({
  from: v.string(),
  to: v.string(),
  startedAt: v.number(),
  finishedAt: v.optional(v.number()),
  status: v.picklist(["pulling", "restarting", "succeeded", "failed"]),
  helper: v.string(),
  error: v.optional(v.string()),
});

const composeSchema = v.looseObject({
  services: v.record(
    v.string(),
    v.looseObject({ image: v.optional(v.string()) })
  ),
});

type Deployment = Pick<
  UpdatePlan,
  "composePath" | "project" | "service"
> & { env: Record<string, string> };

function hostSideError(reason: string): ActionFailedError {
  return new ActionFailedError(
    `laber cannot update itself: ${reason}. Update it on the host instead: change the image tag in laber's compose file and run "docker compose up -d" there.`
  );
}

// --- Target version ---

async function resolveTarget(
  requested: string | undefined,
  current: string
): Promise<string> {
  if (requested !== undefined && !RELEASE_TAG.test(requested)) {
    throw new ValidationError("The version must look like 1.2.3");
  }
  let tags: string[];
  try {
    tags = await fetchReleaseTags();
  } catch (e) {
    throw new ValidationError(
      `Cannot confirm the version is published: ${describeRegistryFailure(e)}`
    );
  }
  const target = requested ?? pickLatestRelease(tags);
  if (!target) throw new ValidationError("No published release found");
  if (!tags.includes(target)) {
    throw new ValidationError(`Version ${target} is not published`);
  }
  let newer: boolean;
  try {
    newer = Bun.semver.order(target, current) > 0;
  } catch {
    throw new ValidationError(
      "The running version is not a release version"
    );
  }
  if (!newer) {
    throw new ValidationError(
      `Version ${target} is not newer than the running ${current}`
    );
  }
  return target;
}

// --- Self-discovery ---

export function collectInterpolationKeys(node: unknown): string[] {
  const keys = new Set<string>();
  const visit = (value: unknown, env: Record<string, string>): void => {
    if (typeof value === "string") {
      interpolateComposeString(value, env, { onRequiredMissing: "empty" });
    } else if (typeof value === "object" && value !== null) {
      for (const child of Object.values(value)) visit(child, env);
    }
  };
  // Set and unset variables take different branches (`:-`, `:+`), and either
  // branch can reference more variables.
  for (const probe of [undefined, "set"]) {
    visit(
      node,
      new Proxy<Record<string, string>>(
        {},
        {
          get: (_target, key) => {
            if (typeof key === "string") keys.add(key);
            return probe;
          },
        }
      )
    );
  }
  return [...keys];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Compose also reads variables that are only named, without a `$`:
// `environment` entries without a value, and secrets or configs with an
// `environment` source.
function collectPassThroughKeys(
  environment: unknown,
  ...sources: unknown[]
): string[] {
  const keys: unknown[] = Array.isArray(environment)
    ? environment.filter((entry) => !String(entry).includes("="))
    : isRecord(environment)
      ? Object.keys(environment).filter((key) => environment[key] === null)
      : [];
  for (const source of sources) {
    if (!isRecord(source)) continue;
    for (const entry of Object.values(source)) {
      if (isRecord(entry) && entry.environment !== undefined) {
        keys.push(entry.environment);
      }
    }
  }
  return keys.map(String);
}

export function deriveInterpolationEnv(
  keys: readonly string[],
  containerEnv: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const derive: Record<string, () => string | undefined> = {
    BETTER_AUTH_SECRET: () => containerEnv.BETTER_AUTH_SECRET,
    ROOT_DOMAIN: () =>
      /^https:\/\/laber\.([a-z0-9.-]+)\/?$/i.exec(
        containerEnv.BETTER_AUTH_BASE_URL ?? ""
      )?.[1],
    LABER_DATA_DIR: () =>
      containerEnv.HOST_DATA_DIR || containerEnv.DATA_DIR,
  };
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = Object.hasOwn(derive, key) ? derive[key]!() : undefined;
    // Even with a default in the file, the owner may have set another value.
    if (!value) {
      throw hostSideError(
        `its compose file uses \${${key}}, whose value cannot be read from the running container`
      );
    }
    if (/[\r\n]/.test(value)) {
      throw hostSideError(`the value of ${key} contains a line break`);
    }
    env[key] = value;
  }
  return env;
}

function parseContainerEnv(entries: string[]): Record<string, string> {
  return Object.fromEntries(
    entries.map((entry) => {
      const separator = entry.indexOf("=");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    })
  );
}

const bindMount = (path: string, readonly = false) => [
  // Unlike -v, --mount fails on a missing host path instead of creating it.
  "--mount",
  `type=bind,src=${path},dst=${path}${readonly ? ",readonly" : ""}`,
];

// The compose directory is not mounted into laber, so a throwaway container
// from the image already running reads the file.
async function readHostFile(path: string, image: string): Promise<string> {
  let result: Awaited<ReturnType<typeof spawnDocker>>;
  try {
    result = await spawnDocker(
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "0:0",
        ...bindMount(dirname(path), true),
        "--entrypoint",
        "bun",
        image,
        "-e",
        "process.stdout.write(await Bun.file(process.argv[1]).text())",
        path,
      ],
      AbortSignal.timeout(READ_TIMEOUT_MS)
    );
  } catch (e) {
    throw hostSideError(`${path} could not be read (${errorMessage(e)})`);
  }
  if (result.exitCode !== 0) {
    throw hostSideError(
      `${path} could not be read (${result.stderr.trim() || `exit code ${result.exitCode}`})`
    );
  }
  return result.stdout;
}

function analyzeCompose(content: string, path: string, service: string) {
  let document: unknown;
  try {
    // Compose applies `<<` merges, which can add variables or `extends`.
    document = parse(content, { merge: true });
  } catch (e) {
    throw hostSideError(`${path} is not valid YAML (${errorMessage(e)})`);
  }
  const result = v.safeParse(composeSchema, document);
  if (!result.success) {
    throw hostSideError(`${path} is not a valid compose file`);
  }
  const { services, networks, volumes, configs, secrets, include } =
    result.output;
  const definition = Object.hasOwn(services, service)
    ? services[service]
    : undefined;
  if (!definition) {
    throw hostSideError(`${path} has no service "${service}"`);
  }
  if (include !== undefined || definition.extends !== undefined) {
    throw hostSideError(`${path} pulls in other compose files`);
  }
  // Entries in these files can take their values from variables too.
  if (definition.env_file !== undefined) {
    throw hostSideError(`service "${service}" in ${path} uses env_file`);
  }
  const { image } = definition;
  if (
    !image?.startsWith(`${IMAGE}:`) ||
    !RELEASE_TAG.test(image.slice(IMAGE.length + 1))
  ) {
    throw hostSideError(
      `service "${service}" in ${path} is not pinned to ${IMAGE}:<version>`
    );
  }
  return [
    ...collectInterpolationKeys([
      definition,
      networks,
      volumes,
      configs,
      secrets,
    ]),
    ...collectPassThroughKeys(definition.environment, configs, secrets),
  ];
}

async function discoverDeployment(target: string): Promise<Deployment> {
  let info: Awaited<ReturnType<typeof inspectContainer>>;
  try {
    // Docker sets the hostname to the container id unless told otherwise.
    info = await inspectContainer(hostname());
  } catch (e) {
    throw hostSideError(
      `its own container was not found (${errorMessage(e)})`
    );
  }
  const labels = info.Config.Labels ?? {};
  const project = labels["com.docker.compose.project"];
  const service = labels["com.docker.compose.service"];
  const composePath = labels["com.docker.compose.project.config_files"];
  if (!project || !service || !composePath) {
    throw hostSideError("it was not started by docker compose");
  }
  if (composePath.includes(",")) {
    throw hostSideError("it was started from more than one compose file");
  }
  if (!isAbsolute(composePath)) {
    throw hostSideError(
      `the compose file path ${composePath} is relative`
    );
  }
  // Docker resolves the helper's bind sources on the host.
  const sharesDataDir = info.Mounts.some(
    (mount) =>
      mount.Type === "bind" &&
      mount.Source === mount.Destination &&
      (mount.Destination === DATA_DIR ||
        isWithin(mount.Destination, DATA_DIR))
  );
  if (!sharesDataDir) {
    throw hostSideError(
      `${DATA_DIR} is not mounted from the same path on the host`
    );
  }
  const content = await readHostFile(composePath, info.Image);
  const keys = analyzeCompose(content, composePath, service);
  try {
    rewriteImagePin(content, service, target);
  } catch (e) {
    throw hostSideError(errorMessage(e));
  }
  return {
    composePath,
    project,
    service,
    env: deriveInterpolationEnv(
      keys,
      parseContainerEnv(info.Config.Env ?? [])
    ),
  };
}

// --- State ---

function readState(): UpdateState | null {
  try {
    return v.parse(
      stateSchema,
      JSON.parse(readFileSync(updateStatePath(SYSTEM_DIR), "utf-8"))
    );
  } catch {
    return null;
  }
}

const isInFlight = (state: UpdateState | null) =>
  state?.status === "pulling" || state?.status === "restarting";

async function isHelperRunning(name: string): Promise<boolean> {
  try {
    return (await inspectContainer(name)).State.Running;
  } catch (e) {
    // Only a missing container proves the helper is gone.
    return (e as { statusCode?: unknown }).statusCode !== 404;
  }
}

// A crash or host reboot leaves an unfinished state behind; without this
// check it would block every later update.
async function resolveState(): Promise<UpdateState | null> {
  const state = readState();
  if (!state || !isInFlight(state)) return state;
  if (
    state.status === "restarting" &&
    (await isHelperRunning(state.helper))
  ) {
    return state;
  }
  // The helper may have finished between the read and the check.
  const latest = readState();
  if (!latest || !isInFlight(latest)) return latest;
  return {
    ...latest,
    status: "failed",
    error: "The update was interrupted before it finished",
  };
}

let starting = false;

export async function getUpdateState(): Promise<UpdateState | null> {
  // While this process works on an update, the file is current.
  return starting ? readState() : resolveState();
}

// --- Update ---

async function launchHelper(
  state: UpdateState,
  { env, ...deployment }: Deployment
): Promise<void> {
  const envFile = join(SYSTEM_DIR, `update-${state.to}.env`);
  const script = join(SYSTEM_DIR, "update-helper.ts");
  const plan: UpdatePlan = {
    ...deployment,
    to: state.to,
    envFile,
    systemDir: SYSTEM_DIR,
  };
  try {
    writeFileSync(envFile, `${serializeEnvFile(env)}\n`, { mode: 0o600 });
    chmodSync(envFile, 0o600);
    copyFileSync(HELPER_SOURCE, script);
    const { exitCode, stderr } = await spawnDocker([
      "run",
      "-d",
      "--rm",
      "--name",
      state.helper,
      "--user",
      "0:0",
      ...bindMount(DOCKER_SOCKET),
      ...bindMount(dirname(deployment.composePath)),
      ...bindMount(DATA_DIR),
      "--entrypoint",
      "bun",
      `${IMAGE}:${state.to}`,
      script,
      JSON.stringify(plan),
    ]);
    if (exitCode !== 0) {
      throw new Error(stderr.trim() || `exit code ${exitCode}`);
    }
  } catch (e) {
    rmSync(envFile, { force: true });
    throw new ActionFailedError(
      `Could not start the update helper: ${errorMessage(e)}`
    );
  }
}

async function performUpdate(requested: string | undefined) {
  if (isInFlight(await resolveState())) {
    throw new ConflictError("An update is already in progress");
  }
  const from = getLaberVersion();
  const to = await resolveTarget(requested, from);
  const deployment = await discoverDeployment(to);

  const startedAt = Date.now();
  const state: UpdateState = {
    from,
    to,
    startedAt,
    status: "pulling",
    helper: `laber-update-${to}-${startedAt}`,
  };
  mkdirSync(SYSTEM_DIR, { recursive: true });
  writeUpdateState(SYSTEM_DIR, state);
  try {
    try {
      await pullImage(`${IMAGE}:${to}`);
    } catch (e) {
      throw new ActionFailedError(
        `Could not pull ${IMAGE}:${to}: ${errorMessage(e)}`
      );
    }
    // Written before the launch: from then on only the helper writes it.
    writeUpdateState(SYSTEM_DIR, { ...state, status: "restarting" });
    await launchHelper(state, deployment);
  } catch (e) {
    writeUpdateState(SYSTEM_DIR, {
      ...state,
      status: "failed",
      finishedAt: Date.now(),
      error: errorMessage(e),
    });
    throw e;
  }
  logger.info("Updating laber from {from} to {to}", { from, to });
  return { from, to };
}

export async function startUpdate(
  requested?: string
): Promise<{ from: string; to: string }> {
  // Claimed before the first await, so concurrent requests cannot both pass.
  if (starting) {
    throw new ConflictError("An update is already in progress");
  }
  starting = true;
  try {
    return await performUpdate(requested);
  } catch (e) {
    logger.warn("Update did not start: {error}", {
      error: errorMessage(e),
    });
    throw e;
  } finally {
    starting = false;
  }
}
