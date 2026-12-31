import {
  CORE_PROXY_TIMEOUT_KEYS,
  type CoreConfigShape,
} from "./core-keys";
import {
  CORE_NETWORK,
  getCoreDynamicDir,
  TRAEFIK_CONTAINER,
  TRAEFIK_SERVICE,
} from "../../libs/core-identity";
import { parseExtraNetworks } from "./core-networks";

// Digest pins keep third-party images immutable across core redeploys.
const TRAEFIK_IMAGE = "traefik:v3.8.2";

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
  // The proxy joins every configured network.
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
