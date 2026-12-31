import { relative } from "path";
import {
  db,
  stacks,
  stackEnvVars,
  stackSecrets,
  repositories,
  deploymentLogs,
  hosts,
} from "@laber/db";
import { eq, desc, count } from "drizzle-orm";
import { listHostContainersSoft } from "../../libs/host-containers";
import { loadCompose } from "../../libs/compose-parse";
import {
  extractServices,
  envVarNamesIn,
} from "../../libs/compose-services";
import { getStackAndRepo } from "../../libs/stack-context";
import { getPinInfo } from "../../libs/stack-pins";
import {
  interpolateComposeString,
  resolveStackInterpolationEnv,
} from "../../libs/compose-interpolation";
import { diffCompose, loadStackWires } from "../../libs/stack-state";
import { toWireLog, toWireEnvVar } from "../../libs/wire";

export async function listStacks() {
  const [allStacks, envCounts] = await Promise.all([
    db
      .select({
        stack: stacks,
        host: hosts,
        repoName: repositories.name,
        repoUrl: repositories.url,
      })
      .from(stacks)
      .leftJoin(repositories, eq(stacks.repositoryId, repositories.id))
      .leftJoin(hosts, eq(stacks.hostId, hosts.id)),
    db
      .select({ stackId: stackEnvVars.stackId, count: count() })
      .from(stackEnvVars)
      .groupBy(stackEnvVars.stackId),
  ]);
  const countByStackId = new Map(
    envCounts.map((r) => [r.stackId, r.count])
  );

  const wires = await loadStackWires(allStacks, { refreshRemote: true });
  return allStacks.map(({ stack, repoName, repoUrl }, index) => ({
    ...wires[index].wire,
    repoName,
    repoUrl,
    envVarCount: countByStackId.get(stack.id) ?? 0,
  }));
}

function loadComposeForDetail(composePath: string, repoDir: string) {
  const loaded = loadCompose(composePath, {
    missing: "empty",
    rootDir: repoDir,
  });
  if (!loaded.doc) {
    return {
      raw: "",
      services: [] as ReturnType<typeof extractServices>,
      detectedEnvVars: [] as string[],
      detectedSecrets: [] as typeof loaded.secrets,
    };
  }
  const { raw, doc, secrets: detectedSecrets } = loaded;
  return {
    raw,
    services: extractServices(doc),
    detectedEnvVars: envVarNamesIn(doc),
    detectedSecrets: detectedSecrets.map((d) => ({
      ...d,
      filePath: relative(repoDir, d.filePath),
    })),
  };
}

function resolveRouteHost(
  host: string,
  env: Readonly<Record<string, string>>
): string {
  return interpolateComposeString(host, env, {
    onRequiredMissing: "empty",
  });
}

export async function getStackDetail(name: string) {
  const { stack, repo, host, composePath, repoDir } =
    await getStackAndRepo(name);
  const pin = await getPinInfo(stack, repo);

  const [envVars, secrets, logs, containers, [loaded]] = await Promise.all(
    [
      db
        .select()
        .from(stackEnvVars)
        .where(eq(stackEnvVars.stackId, stack.id)),
      db
        .select()
        .from(stackSecrets)
        .where(eq(stackSecrets.stackId, stack.id)),
      db
        .select()
        .from(deploymentLogs)
        .where(eq(deploymentLogs.stackId, stack.id))
        .orderBy(desc(deploymentLogs.createdAt))
        .limit(20),
      listHostContainersSoft(host, stack.name),
      loadStackWires([{ stack, host }], { refreshRemote: true }),
    ]
  );

  const {
    raw: composeRaw,
    services: extractedServices,
    detectedEnvVars,
    detectedSecrets,
  } = loadComposeForDetail(composePath, repoDir);
  const interpolationEnv = await resolveStackInterpolationEnv(
    stack,
    envVars
  );
  const services = extractedServices.map((svc) =>
    svc.traefikRoute
      ? {
          ...svc,
          traefikRoute: {
            ...svc.traefikRoute,
            host: resolveRouteHost(
              svc.traefikRoute.host,
              interpolationEnv
            ),
          },
        }
      : svc
  );

  const secretsByName = new Map(secrets.map((s) => [s.name, s]));

  return {
    stack: loaded.wire,
    pin,
    envVars: envVars.map((ev) =>
      toWireEnvVar(ev, { maskValue: ev.isSecret })
    ),
    secrets: detectedSecrets.map((ds) => ({
      name: ds.name,
      filePath: ds.filePath,
      services: ds.services,
      hasValue: (secretsByName.get(ds.name)?.value ?? "") !== "",
    })),
    logs: logs.map(toWireLog),
    containers,
    services,
    detectedEnvVars,
    composeRaw,
    composeDiff: loaded.compose
      ? await diffCompose(stack.composeFile, loaded.compose)
      : null,
  };
}
