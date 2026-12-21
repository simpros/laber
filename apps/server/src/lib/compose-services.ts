import type { ComposeDocument, ComposeService } from "./compose-parse";


export type ServiceInfo = {
  name: string;
  image: string;
  containerName?: string;
  ports: Array<{ host?: number; container: number }>;
  envVars: string[];
  traefikRoute?: {
    host: string;
    subdomain: string;
    port: number;
    routerName: string;
  };
};

// Compose treats `$$` as an escaped literal `$`, so consume `$$` pairs before
// matching an interpolation like `$VAR`, `${VAR}`, or `$$$VAR`.
const envVarPattern = /(?<!\$)(?:\$\$)*\$\{?([A-Z_][A-Z0-9_]*)}?/g;

function collectEnvVarNames(value: unknown, names: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(envVarPattern)) {
      names.add(match[1]);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectEnvVarNames(item, names);
    return;
  }
  if (typeof value === "object" && value !== null) {
    // Compose only interpolates values, never mapping keys.
    for (const item of Object.values(value)) {
      collectEnvVarNames(item, names);
    }
  }
}

export function extractEnvVarNames(
  env: ComposeService["environment"]
): string[] {
  if (env === undefined) return [];
  const names = new Set<string>();
  collectEnvVarNames(env, names);
  return [...names];
}

export function extractServiceEnvVarNames(svc: ComposeService): string[] {
  const names = new Set<string>();
  collectEnvVarNames(svc, names);
  return [...names];
}

function parsePorts(
  ports: ComposeService["ports"]
): Array<{ host?: number; container: number }> {
  if (!ports) return [];
  const out: Array<{ host?: number; container: number }> = [];
  for (const entry of ports) {
    if (typeof entry === "object") {
      const target = Number(entry.target);
      if (!Number.isFinite(target)) continue;
      const published =
        entry.published === undefined ? NaN : Number(entry.published);
      out.push(
        Number.isFinite(published) && published !== 0
          ? { host: published, container: target }
          : { container: target }
      );
      continue;
    }
    const parts = entry.toString().split(":");
    if (parts.length >= 2) {
      const container = parseInt(parts[1].split("/")[0], 10);
      if (!Number.isFinite(container)) continue;
      out.push({
        host: parseInt(parts[0], 10) || undefined,
        container,
      });
    } else {
      const container = parseInt(parts[0].split("/")[0], 10);
      if (!Number.isFinite(container)) continue;
      out.push({ container });
    }
  }
  return out;
}

function normalizeLabels(
  labels: ComposeService["labels"]
): Record<string, string> {
  if (!labels) return {};
  if (Array.isArray(labels)) {
    const result: Record<string, string> = {};
    for (const l of labels) {
      if (typeof l !== "string") continue;
      const idx = l.indexOf("=");
      if (idx !== -1) {
        result[l.slice(0, idx)] = l.slice(idx + 1);
      }
    }
    return result;
  }
  {
    const result: Record<string, string> = {};
    for (const [k, value] of Object.entries(labels)) {
      if (typeof value === "string") result[k] = value;
    }
    return result;
  }
}

function extractTraefikFromLabels(
  labels: Record<string, string>
): ServiceInfo["traefikRoute"] | undefined {
  const ruleKey = Object.keys(labels).find(
    (k) => k.match(/^traefik\.http\.routers\..+\.rule$/) !== null
  );
  if (!ruleKey) return undefined;

  const routerName = ruleKey.split(".")[3];
  const rule = labels[ruleKey];

  const hostMatch = rule.match(/Host\(`([^`]+)`\)/);
  const host = hostMatch?.[1] ?? "";
  const subdomain = host.split(".")[0] ?? "";

  const portKey = Object.keys(labels).find(
    (k) =>
      k.match(
        /^traefik\.http\.services\..+\.loadbalancer\.server\.port$/
      ) !== null
  );
  const port = portKey ? parseInt(labels[portKey], 10) : 0;

  return { host, subdomain, port, routerName };
}

export function extractServices(doc: ComposeDocument): ServiceInfo[] {
  return Object.entries(doc.services).map(([name, svc]) => {
    const labels = normalizeLabels(svc.labels);
    return {
      name,
      image: svc.image ?? "",
      containerName: svc.container_name,
      ports: parsePorts(svc.ports),
      envVars: extractServiceEnvVarNames(svc),
      traefikRoute: extractTraefikFromLabels(labels),
    };
  });
}

export function extractAllEnvVarNames(doc: ComposeDocument): string[] {
  const names = new Set<string>();
  collectEnvVarNames(doc, names);
  return [...names];
}

export function extractNetworkName(doc: ComposeDocument): string | undefined {
  if (!doc.networks) return undefined;

  const { default: defaultNet, ...rest } = doc.networks;
  const ordered = [
    ...(defaultNet ? [defaultNet] : []),
    ...Object.values(rest),
  ];
  for (const net of ordered) {
    if (
      net.external === true &&
      typeof net.name === "string" &&
      net.name !== ""
    ) {
      return net.name;
    }
  }

  return undefined;
}
