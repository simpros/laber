import { readFileSync } from "fs";
import { sql } from "drizzle-orm";
import { parse, stringify } from "yaml";
import { InputError } from "../../libs/errors";
import { db, coreConfig } from "@laber/db";
import { listContainersSoft } from "../../libs/docker-engine";
import { runComposeCommand } from "../../libs/compose-cli";
import {
  ensureNetworks,
  runLoggedDeploy,
  withEnvFile,
} from "../../libs/deploy";
import { runLoggedAction } from "../../libs/logged-action";
import { type ConfigValue } from "../../libs/config";
import {
  CORE_PROJECT,
  getCoreComposePath,
  hasCoreComposeFile,
  requireCoreComposePath,
} from "../../libs/core-identity";
import { buildCoreCompose, type CoreCompose } from "./core-compose";
import {
  CORE_KEYS,
  type CoreConfigEntry,
  type CoreConfigShape,
  type CoreKey,
} from "./core-keys";

export type CoreConfig = CoreConfigShape;

type CoreServiceStatus = {
  name: string;
  status: string;
  state: string;
  image: string;
};

export async function loadCoreConfig(): Promise<CoreConfig> {
  const rows = await db.select().from(coreConfig);
  const configMap = new Map(rows.map((r) => [r.key, r.value]));

  const missing = CORE_KEYS.filter(
    (k) => k.required && !configMap.get(k.key)
  ).map((k) => k.key);
  if (missing.length > 0) {
    throw new InputError(
      `${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} required`
    );
  }

  const required = (key: "ROOT_DOMAIN" | "CF_DNS_API_TOKEN"): string => {
    const value = configMap.get(key);
    if (!value) throw new InputError(`${key} is required`);
    const field = CORE_KEYS.find((k) => k.key === key)!;
    return "normalize" in field ? field.normalize(value) : value;
  };
  const config: CoreConfig = {
    rootDomain: required("ROOT_DOMAIN"),
    cfDnsApiToken: required("CF_DNS_API_TOKEN"),
  };
  for (const field of CORE_KEYS) {
    if (field.required) continue;
    const stored = configMap.get(field.key);
    if (stored === undefined || stored === "") continue;
    const value = "normalize" in field ? field.normalize(stored) : stored;
    config[field.prop] = value;
  }

  return config;
}

export async function safeCoreStatus(): Promise<CoreServiceStatus[]> {
  const containers = await listContainersSoft(CORE_PROJECT);
  return containers.map(toCoreServiceStatus);
}

function toCoreServiceStatus(c: {
  name: string;
  status: string;
  state: string;
  image: string;
}): CoreServiceStatus {
  return {
    name: c.name,
    status: c.status,
    state: c.state,
    image: c.image,
  };
}

export function isCoreConfiguredRows(
  rows: Array<{ key: string; value: string }>
): boolean {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  return CORE_KEYS.filter((k) => k.required).every(
    (k) => (byKey.get(k.key) ?? "") !== ""
  );
}

export async function getCoreSnapshot() {
  const [rows, services] = await Promise.all([
    db.select().from(coreConfig),
    safeCoreStatus(),
  ]);
  return {
    configured: isCoreConfiguredRows(rows),
    services,
    rows,
  };
}

export async function getCoreOverview() {
  const snapshot = await getCoreSnapshot();
  const storedByKey = new Map(snapshot.rows.map((c) => [c.key, c]));
  // Total by construction: the loop assigns every CORE_KEYS member, so a
  // lookup on the served map cannot miss.
  const configMap = {} as Record<CoreKey, CoreConfigEntry>;
  for (const keyDef of CORE_KEYS) {
    const stored = storedByKey.get(keyDef.key);
    configMap[keyDef.key] = {
      value: stored && !keyDef.secret ? stored.value : "",
      isSecret: keyDef.secret,
      hasValue: (stored?.value ?? "") !== "",
    };
  }

  return {
    config: configMap,
    coreServices: snapshot.services,
    isConfigured: snapshot.configured,
    hasComposeFile: hasCoreComposeFile(),
  };
}

export async function saveCoreConfig(
  input: Record<string, ConfigValue | undefined>
) {
  const rows = CORE_KEYS.flatMap((keyDef) => {
    const value = input[keyDef.key];
    if (value === undefined || value === null) return [];
    const stored = "normalize" in keyDef ? keyDef.normalize(value) : value;
    return [{ key: keyDef.key, value: stored, isSecret: keyDef.secret }];
  });

  if (rows.length > 0) {
    await db
      .insert(coreConfig)
      .values(rows)
      .onConflictDoUpdate({
        target: coreConfig.key,
        set: {
          value: sql`excluded.value`,
          isSecret: sql`excluded.is_secret`,
          updatedAt: new Date(),
        },
      });
  }

  return { success: true, message: "Configuration saved" };
}

export async function deployCore() {
  const config = await loadCoreConfig();
  const composePath = getCoreComposePath();
  const { compose, envVars } = buildCoreCompose(config);

  return runLoggedDeploy({
    title: "Deploying Traefik",
    action: "deploy",
    identity: { kind: "core" },
    failureMessage: "Deploying Traefik failed",
    prepare: () => ({
      deploy: {
        composePath,
        composeBytes: stringify(compose),
        commitLive: true,
        envVars,
        projectName: CORE_PROJECT,
        networks: Object.keys(compose.networks),
      },
    }),
  });
}

// The saved config may have changed since the deploy, so the file decides.
function deployedNetworks(composePath: string): string[] {
  const compose = parse(
    readFileSync(composePath, "utf-8")
  ) as Partial<CoreCompose> | null;
  return Object.keys(compose?.networks ?? {});
}

// Stop removes the containers, so this needs `up`, not `compose start`. The
// compose file on disk keeps ${VAR} placeholders; their values are passed here.
export async function startCore() {
  const { envVars } = buildCoreCompose(await loadCoreConfig());
  const composePath = requireCoreComposePath();

  return runLoggedAction({
    title: "Starting Traefik",
    action: "start",
    identity: { kind: "core" },
    failureMessage: "Starting Traefik failed",
    run: async (onOutput) => {
      await ensureNetworks(deployedNetworks(composePath), onOutput);
      return withEnvFile(envVars, (envArgs) =>
        runComposeCommand(
          composePath,
          [...envArgs, "up", "-d"],
          CORE_PROJECT,
          onOutput
        )
      );
    },
  });
}
