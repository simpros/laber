import {
  CORE_PROXY_TIMEOUT_KEYS,
  type CoreConfigShape,
} from "./core-keys";
import {
  CORE_NETWORK,
  getCoreDynamicDir,
  TRAEFIK_CONTAINER,
  TRAEFIK_SERVICE,
} from "./core-identity";
import { parseExtraNetworks } from "./core-networks";

// Digest pins keep third-party images immutable across core redeploys.
const TRAEFIK_IMAGE = "traefik:v3.8.2";
const CLOUDFLARED_IMAGE =
  "cloudflare/cloudflared:2026.12.2@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4";
const CLOUDFLARE_COMPANION_IMAGE =
  "ghcr.io/tiredofit/docker-traefik-cloudflare-companion:7.4.0@sha256:9aa01b6d0914e6578ea492d1fefa9e86cb33e06fcba69e6f9bf695b38e174b3b";

export type CoreCompose = {
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, { name: string; external: true }>;
  volumes: Record<string, null>;
};

export type CoreComposeResult = {
  compose: CoreCompose;
  envVars: Record<string, string>;
};

export function buildCoreCompose(
  config: CoreConfigShape,
  dynamicDir: string = getCoreDynamicDir()
): CoreComposeResult {
  const acmeEmail = config.acmeEmail ?? `admin@${config.rootDomain}`;
  const logLevel = config.logLevel ?? "INFO";
  const ttl = config.ttl ?? "1";
  // Only the proxy joins the extra networks; the tunnel and companion need only the core network.
  const networks = [
    CORE_NETWORK,
    ...parseExtraNetworks(config.extraNetworks),
  ];

  const proxyEnvironment: Record<string, string> = {
    CF_DNS_API_TOKEN: "${CF_DNS_API_TOKEN}",
  };
  const envVars: Record<string, string> = {
    CF_DNS_API_TOKEN: config.cfDnsApiToken,
  };
  if (config.tunnelToken) {
    envVars.TUNNEL_TOKEN = config.tunnelToken;
  }
  for (const field of CORE_PROXY_TIMEOUT_KEYS) {
    const value = config[field.prop];
    if (!value) continue;
    proxyEnvironment[field.proxyEnv] = `\${${field.key}}`;
    envVars[field.key] = value;
  }

  const services: Record<string, Record<string, unknown>> = {
    [TRAEFIK_SERVICE]: {
      image: TRAEFIK_IMAGE,
      container_name: TRAEFIK_CONTAINER,
      restart: "unless-stopped",
      security_opt: ["no-new-privileges:true"],
      ports: ["80:80", "443:443"],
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
      networks,
    },
  };

  if (config.tunnelToken) {
    services.tunnel = {
      image: CLOUDFLARED_IMAGE,
      container_name: "laber-tunnel",
      restart: "unless-stopped",
      security_opt: ["no-new-privileges:true"],
      command: "tunnel run",
      environment: {
        TUNNEL_TOKEN: "${TUNNEL_TOKEN}",
      },
      networks: [CORE_NETWORK],
    };
  }

  if (config.zoneId) {
    const companionEnvironment: Record<string, string> = {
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
    };
    for (const field of CORE_PROXY_TIMEOUT_KEYS) {
      companionEnvironment[field.key] =
        config[field.prop] ?? field.defaultValue;
    }
    services["cloudflare-companion"] = {
      image: CLOUDFLARE_COMPANION_IMAGE,
      container_name: "laber-cloudflare-companion",
      restart: "unless-stopped",
      security_opt: ["no-new-privileges:true"],
      environment: companionEnvironment,
      // Label watching needs the Docker API; the socket mount grants daemon access despite :ro.
      volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"],
      networks: [CORE_NETWORK],
    };
  }

  return {
    compose: {
      services,
      networks: Object.fromEntries(
        networks.map((name) => [name, { name, external: true }])
      ),
      volumes: {
        acme: null,
        traefik: null,
      },
    },
    envVars,
  };
}
