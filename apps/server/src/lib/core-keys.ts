import { ValidationError } from "./errors";
import {
  assertExtraNetworks,
  formatExtraNetworks,
  parseExtraNetworks,
} from "./core-networks";

type CoreKeyDef = {
  key: string;
  prop: string;
  secret: boolean;
  required: boolean;
  // Validates and canonicalises the stored row; load and save both apply it.
  normalize?: (raw: string) => string;
  proxyEnv?: string;
  defaultValue?: string;
};

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Traefik's Host(...) rule parser and companion domains need a plain hostname;
// lowercase and drop a trailing root dot to keep stored values canonical.
function normalizeRootDomain(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/\.$/, "");
  if (value === "") return "";
  if (
    value.length > 253 ||
    value.split(".").some((label) => !HOSTNAME_LABEL.test(label))
  ) {
    throw new ValidationError("ROOT_DOMAIN must be a valid hostname");
  }
  return value;
}

export const CORE_KEYS = [
  {
    key: "ROOT_DOMAIN",
    prop: "rootDomain",
    secret: false,
    required: true,
    normalize: normalizeRootDomain,
  },
  {
    key: "CF_DNS_API_TOKEN",
    prop: "cfDnsApiToken",
    secret: true,
    required: true,
  },
  { key: "ACME_EMAIL", prop: "acmeEmail", secret: false, required: false },
  { key: "LOG_LEVEL", prop: "logLevel", secret: false, required: false },
  {
    key: "TUNNEL_TOKEN",
    prop: "tunnelToken",
    secret: true,
    required: false,
  },
  { key: "ZONE_ID", prop: "zoneId", secret: true, required: false },
  {
    key: "HTTP_TIMEOUT",
    prop: "httpTimeout",
    secret: false,
    required: false,
    proxyEnv: "CLOUDFLARE_HTTP_TIMEOUT",
    defaultValue: "180",
  },
  {
    key: "POLLING_INTERVAL",
    prop: "pollingInterval",
    secret: false,
    required: false,
    proxyEnv: "CLOUDFLARE_POLLING_INTERVAL",
    defaultValue: "30",
  },
  {
    key: "PROPAGATION_TIMEOUT",
    prop: "propagationTimeout",
    secret: false,
    required: false,
    proxyEnv: "CLOUDFLARE_PROPAGATION_TIMEOUT",
    defaultValue: "300",
  },
  { key: "TTL", prop: "ttl", secret: false, required: false },
  {
    key: "EXTRA_NETWORKS",
    prop: "extraNetworks",
    secret: false,
    required: false,
    normalize: (raw: string) => {
      assertExtraNetworks(raw);
      return formatExtraNetworks(parseExtraNetworks(raw));
    },
  },
] as const satisfies readonly CoreKeyDef[];

export type CoreKey = (typeof CORE_KEYS)[number]["key"];
export type CoreConfigProp = (typeof CORE_KEYS)[number]["prop"];

export type CoreProxyTimeoutKey = Extract<
  (typeof CORE_KEYS)[number],
  { proxyEnv: string }
>;

export const CORE_PROXY_TIMEOUT_KEYS = CORE_KEYS.filter(
  (field): field is CoreProxyTimeoutKey => "proxyEnv" in field
);

// One entry of GET /api/core's config map. The server always serves every
// CORE_KEYS member, so secrecy never needs a client-side fallback.
export type CoreConfigEntry = {
  value: string;
  isSecret: boolean;
  hasValue: boolean;
};

type RequiredProps = Extract<
  (typeof CORE_KEYS)[number],
  { required: true }
>["prop"];
type OptionalProps = Exclude<CoreConfigProp, RequiredProps>;

export type CoreConfigShape = Record<RequiredProps, string> &
  Partial<Record<OptionalProps, string>>;
