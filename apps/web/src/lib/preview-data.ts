import type {
  StackCommitWire,
  HostWire,
  LocalHostWire,
  RepositoryWire,
  StackStatus,
  StackWire,
} from "@laber/api-client";
import type { useStackDetail } from "./queries/stacks";

const sizes = { empty: 0, one: 1, worst: 4, many: 1284 };

// Install only on the Eden client. Auth, setup and the activity stream stay live.
export function previewFetcher(mode: string | null) {
  if (!mode || !Object.hasOwn(sizes, mode)) return undefined;
  const count = sizes[mode as keyof typeof sizes];
  const createdAt = "2025-12-31T23:30:00-08:00";
  const timestamps = { createdAt, updatedAt: createdAt };
  const repo: RepositoryWire = {
    ...timestamps,
    id: "lab",
    name: "Northwind Infrastrukturverwaltung und Benachrichtigungseinstellungen",
    url: "https://git.example.org/infrastructure/northwind-industries-holdings/production-service-configuration.git",
    branch: "release/europe-central-disaster-recovery",
    stacksPath: "clusters/production/eu-central/stacks",
    hasSshKey: false,
    lastSyncedAt: createdAt,
    headCommit: "8d10e77".padEnd(40, "0"),
    originCommit: "e41b6d3".padEnd(40, "0"),
    behindOrigin: 1284,
    checkedAt: createdAt,
  };
  const commits = Array.from({ length: 30 }, (_, i): StackCommitWire => {
    const sha = (0xa100000 + i * 4099).toString(16).padEnd(40, "0");
    return {
      sha,
      shortSha: sha.slice(0, 7),
      subject:
        i === 0
          ? "migrate the recorder from sqlite to postgres and drop host networking"
          : i === 1
            ? ""
            : `change ${30 - i}`,
      date: createdAt,
      compose: true,
    };
  });
  const deployedState = {
    deployedCommit: commits[20].sha,
    deployedShortSha: commits[20].shortSha,
    deployedAt: createdAt,
  };
  const pendingState = {
    ...deployedState,
    pendingCommits: commits.slice(0, 20),
    composeChanged: true,
    envChanged: ["OIDC_NOTIFICATION_SERVICE_REDIRECT_URIS"],
    secretsChanged: ["openid_connect_notification_service_client_secret"],
  };
  const service = "benachrichtigungseinstellungenverwaltung";
  const image = `registry.example.org/platform/${service}@sha256:${"c174af59".repeat(8)}`;
  const names = [service, "x", "東京", "archive-🦊"];
  const statuses: StackStatus[] = [
    "discovered",
    "deployed",
    "stopped",
    "error",
  ];
  const localHost: LocalHostWire = {
    id: "local",
    name: "Local",
    isLocal: true,
  };
  const remoteHosts = ["nas", `${service}-europe-central`].map(
    (name, i): HostWire => ({
      ...timestamps,
      id: `northwind-host-${i}`,
      name,
      isLocal: false,
      sshHost: `${name}.infrastructure.example.org`,
      sshPort: 22 + i * 65000,
      sshUser: "deploy",
      remoteRoot: "/opt/laber",
      hasPrivateKey: i === 0,
      stackCount: Math.floor((count + 1 - i) / 3),
    })
  );
  const stacks = Array.from({ length: count }, (_, i) => {
    const name = names[i] ?? `edge-station-${i}`;
    const host = i % 3 === 0 ? null : remoteHosts[(i % 3) - 1];
    const stack: StackWire = {
      ...timestamps,
      id: `northwind-station-${i}`,
      repositoryId: repo.id,
      name,
      relativePath: `${repo.stacksPath}/${name}`,
      composeFile: "docker-compose.yaml",
      networkName: null,
      pinnedCommit: i % 8 === 5 ? commits[20].sha : null,
      presentInMain: true,
      hostId: host?.id ?? null,
      hostName: host?.name ?? localHost.name,
      hostIsLocal: host === null,
      state: {
        deployedCommit: null,
        deployedShortSha: null,
        deployedAt: null,
        targetCommit: commits[0].sha,
        targetShortSha: commits[0].shortSha,
        pendingCommits: [],
        targetBehindBy: 0,
        composeChanged: false,
        envChanged: [],
        secretsChanged: [],
        newerImages: [],
        behindMain: i % 8 === 5 ? 20 : null,
        incomingCommits: [],
        ...(i % 4 !== 0 && (i < 4 ? pendingState : deployedState)),
      },
      status: statuses[i % statuses.length],
    };
    return {
      ...stack,
      repoName: repo.name,
      repoUrl: repo.url,
      envVarCount: 1,
    };
  });
  const logs = stacks.slice(0, 4).map((stack, i) => ({
    id: String(i),
    stackId: stack.id,
    isCore: false,
    action: "redeploy",
    status: "error" as const,
    createdAt,
    output: `Pulling ${image}\nRegistry unavailable`,
  }));
  const key = "OIDC_NOTIFICATION_SERVICE_REDIRECT_URIS";
  const secret = "openid_connect_notification_service_client_secret";
  async function load(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input, init);
    if (request.method !== "GET") {
      return Response.json(
        {
          type: "FORBIDDEN",
          code: "FORBIDDEN",
          title: "Forbidden",
          status: 403,
          detail: "Preview data is read-only",
        },
        { status: 403 }
      );
    }
    const path = new URL(request.url).pathname;
    if (path === "/api/stacks") return Response.json(stacks);
    if (path === "/api/hosts") {
      return Response.json({
        hosts: count ? [localHost, ...remoteHosts] : [localHost],
      });
    }
    if (path === "/api/repositories") {
      return Response.json({ repositories: count ? [repo] : [], stacks });
    }
    if (path === "/api/dashboard") {
      return Response.json({
        stats: {
          totalStacks: count,
          deployedStacks: stacks.filter((s) => s.status === "deployed")
            .length,
          repositories: count ? 1 : 0,
        },
        coreConfigured: false,
        coreServices: [],
        recentLogs: logs,
      });
    }
    if (path.startsWith("/api/stacks/") && path.endsWith("/commits")) {
      return Response.json({ commits });
    }
    if (!path.startsWith("/api/stacks/")) return fetch(request);
    const target = stacks.find(
      (s) => `/api/stacks/${s.name}` === decodeURI(path)
    );
    if (!target)
      return Response.json(
        {
          type: "NOT_FOUND",
          code: "NOT_FOUND",
          title: "Not Found",
          status: 404,
          detail: "Stack not found",
        },
        { status: 404 }
      );
    return Response.json({
      stack: target,
      pin: null,
      detectedEnvVars: [key, "NOTIFICATION_SERVICE_ADMINISTRATOR_EMAIL"],
      envVars: [
        {
          ...timestamps,
          id: "redirect",
          stackId: target.id,
          key,
          value:
            "https://auth.example.org/realms/northwind/notifications/callback\nhttps://backup.example.org/callback",
          hasValue: true,
          isSecret: false,
        },
      ],
      secrets: [
        {
          name: secret,
          filePath: `secrets/${secret}.txt`,
          services: [service],
          hasValue: true,
        },
      ],
      logs: logs.filter((log) => log.stackId === target.id),
      services: [{ name: service, image, ports: [], envVars: [key] }],
      containers:
        target.status === "deployed"
          ? [
              {
                name: service,
                image,
                id: target.id,
                state: "running",
                status: "Up 3 weeks (healthy)",
                createdAt,
                labels: {},
                networks: [],
                ports: [{ host: 65535, container: 8080, protocol: "tcp" }],
              },
            ]
          : [],
      composeDiff: target.state.composeChanged
        ? `diff --git a/docker-compose.yaml b/docker-compose.yaml\n--- a/docker-compose.yaml\n+++ b/docker-compose.yaml\n@@ -1,3 +1,3 @@\n services:\n   ${service}:\n-    image: ${service}:1\n+    image: ${image}\n`
        : null,
      composeRaw: `services:\n  ${service}:\n    image: ${image}\n    environment:\n      - ${key}\n`,
    } satisfies NonNullable<ReturnType<typeof useStackDetail>["data"]>);
  }
  return Object.assign(load, { preconnect: fetch.preconnect });
}
