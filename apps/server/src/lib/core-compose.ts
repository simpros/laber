import type { CoreConfigShape } from "./core-keys";
import {
  CORE_NETWORK,
  getCoreDynamicDir,
  TRAEFIK_CONTAINER,
  TRAEFIK_SERVICE,
} from "./core-identity";
import { parseExtraNetworks } from "./core-networks";

export type CoreCompose = {
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, { name: string; external: true }>;
  volumes: Record<string, null>;
};

export function buildCoreCompose(
  config: CoreConfigShape,
  dynamicDir: string = getCoreDynamicDir()
): CoreCompose {
  const acmeEmail = config.acmeEmail ?? `admin@${config.rootDomain}`;
  const logLevel = config.logLevel ?? "INFO";
  const httpTimeout = config.httpTimeout ?? "180";
  const pollingInterval = config.pollingInterval ?? "30";
  const propagationTimeout = config.propagationTimeout ?? "300";
  const ttl = config.ttl ?? "1";
  // Only the proxy joins the extra networks; the tunnel and companion need only the core network.
  const networks = [
    CORE_NETWORK,
    ...parseExtraNetworks(config.extraNetworks),
  ];

  const proxyEnvironment: Record<string, string> = {
    CF_DNS_API_TOKEN: "${CF_DNS_API_TOKEN}",
  };
  if (config.httpTimeout) {
    proxyEnvironment.CLOUDFLARE_HTTP_TIMEOUT = "${HTTP_TIMEOUT}";
  }
  if (config.pollingInterval) {
    proxyEnvironment.CLOUDFLARE_POLLING_INTERVAL = "${POLLING_INTERVAL}";
  }
  if (config.propagationTimeout) {
    proxyEnvironment.CLOUDFLARE_PROPAGATION_TIMEOUT =
      "${PROPAGATION_TIMEOUT}";
  }

  const services: Record<string, Record<string, unknown>> = {
    [TRAEFIK_SERVICE]: {
      image: "traefik:v3.8.2",
      container_name: TRAEFIK_CONTAINER,
      restart: "unless-stopped",
      security_opt: ["no-new-privileges:true"],
      ports: ["80:80", "443:443", "8080:8080"],
      environment: proxyEnvironment,
      volumes: [
        "/var/run/docker.sock:/var/run/docker.sock:ro",
        `${dynamicDir}:/etc/traefik/dynamic`,
        "acme:/etc/traefik/acme",
        "traefik:/config",
      ],
      command: [
        `--log.level=${logLevel}`,
        "--log.format=json",
        "--api.insecure=true",
        "--api.dashboard=true",
        "--providers.docker=true",
        "--providers.docker.exposedbydefault=false",
        `--providers.docker.network=${CORE_NETWORK}`,
        "--providers.file.directory=/etc/traefik/dynamic",
        "--providers.file.watch=true",
        "--entrypoints.web.address=:80",
        "--entrypoints.web.http.redirections.entryPoint.to=websecure",
        "--entrypoints.web.http.redirections.entryPoint.scheme=https",
        "--entrypoints.websecure.address=:443",
        "--entrypoints.websecure.http.tls=true",
        "--entrypoints.websecure.http.tls.certresolver=letsencrypt",
        "--certificatesresolvers.letsencrypt.acme.dnschallenge=true",
        "--certificatesresolvers.letsencrypt.acme.dnschallenge.provider=cloudflare",
        "--certificatesresolvers.letsencrypt.acme.dnschallenge.resolvers=8.8.8.8:53",
        `--certificatesresolvers.letsencrypt.acme.email=${acmeEmail}`,
        "--certificatesresolvers.letsencrypt.acme.storage=/etc/traefik/acme/letsencrypt.json",
        "--certificatesresolvers.letsencrypt.acme.dnschallenge.delaybeforecheck=300",
        "--serversTransport.insecureSkipVerify=true",
      ],
      labels: [
        "traefik.enable=true",
        "traefik.http.routers.api.rule=Host(`traefik.${ROOT_DOMAIN}`)",
        "traefik.http.routers.api.service=api@internal",
        "traefik.http.routers.api.entrypoints=websecure",
        "traefik.http.routers.api.tls.certresolver=letsencrypt",
        "traefik.http.services.api.loadbalancer.server.port=8080",
      ],
      networks,
    },
  };

  if (config.tunnelToken) {
    services.tunnel = {
      image: "cloudflare/cloudflared:latest",
      container_name: "laber-tunnel",
      restart: "unless-stopped",
      command: "tunnel run",
      environment: {
        TUNNEL_TOKEN: "${TUNNEL_TOKEN}",
      },
      networks: [CORE_NETWORK],
    };
  }

  if (config.zoneId) {
    services["cloudflare-companion"] = {
      image:
        "ghcr.io/tiredofit/docker-traefik-cloudflare-companion:latest",
      container_name: "laber-cloudflare-companion",
      restart: "unless-stopped",
      environment: {
        CF_TOKEN: "${CF_DNS_API_TOKEN}",
        TARGET_DOMAIN: config.rootDomain,
        DOMAIN1: config.rootDomain,
        DOMAIN1_ZONE_ID: config.zoneId,
        DOMAIN1_PROXIED: "true",
        TRAEFIK_FILTER_LABEL: "proxy-public",
        DOCKER_HOST: "unix:///var/run/docker.sock",
        REFRESH_ENTRIES: "true",
        LOG_TYPE: "CONSOLE",
        CF_DNS_API_TOKEN: "${CF_DNS_API_TOKEN}",
        DNS_TTL: ttl,
        HTTP_TIMEOUT: httpTimeout,
        POLLING_INTERVAL: pollingInterval,
        PROPAGATION_TIMEOUT: propagationTimeout,
      },
      volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"],
      networks: [CORE_NETWORK],
    };
  }

  return {
    services,
    networks: Object.fromEntries(
      networks.map((name) => [name, { name, external: true }])
    ),
    volumes: {
      acme: null,
      traefik: null,
    },
  };
}
