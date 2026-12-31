import { readFile } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { t, Validator } from "elysia";
import { env } from "../env";

export type ImageRef = {
  registry: string;
  repository: string;
  tag: string;
};

export type UpstreamDigestResolver = (
  ref: ImageRef,
  signal: AbortSignal
) => Promise<string>;

const DOCKER_HUB = "docker.io";
const REGISTRY = /^[A-Za-z0-9.-]+(?::\d+)?$/;
const REPOSITORY = /^[a-z0-9]+(?:(?:[._/]|__|-+)[a-z0-9]+)*$/;
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// Index types first: `docker pull` records the digest of the index, not of the
// platform manifest inside it.
const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const tokenSchema = t.Object({
  token: t.Optional(t.String()),
  access_token: t.Optional(t.String()),
});
const tokenValidator = Validator.create(tokenSchema);
const dockerConfigSchema = t.Object({
  auths: t.Optional(
    t.Record(t.String(), t.Object({ auth: t.Optional(t.String()) }))
  ),
});
const dockerConfigValidator = Validator.create(dockerConfigSchema);

function canonicalRegistry(host: string): string {
  return host === "index.docker.io" ? DOCKER_HUB : host;
}

// Null for a malformed or digest-pinned reference.
export function parseImageRef(image: string): ImageRef | null {
  if (image.includes("@")) return null;
  const slash = image.indexOf("/");
  const first = image.slice(0, Math.max(slash, 0));
  const hasRegistry = /[.:]/.test(first) || first === "localhost";
  const registry = hasRegistry ? canonicalRegistry(first) : DOCKER_HUB;
  const [name, tag = "latest", ...rest] = (
    hasRegistry ? image.slice(slash + 1) : image
  ).split(":");
  const repository =
    registry === DOCKER_HUB && !name.includes("/")
      ? `library/${name}`
      : name;
  if (
    rest.length > 0 ||
    !REGISTRY.test(registry) ||
    !REPOSITORY.test(repository) ||
    !TAG.test(tag)
  ) {
    return null;
  }
  return { registry, repository, tag };
}

export function formatImageRef(ref: ImageRef): string {
  return `${ref.registry}/${ref.repository}:${ref.tag}`;
}

// Credential helpers are not run; their registries are asked anonymously.
async function readBasicAuth(registry: string): Promise<string | null> {
  const dir = env.DOCKER_CONFIG || join(homedir(), ".docker");
  try {
    const raw: unknown = JSON.parse(
      await readFile(join(dir, "config.json"), "utf-8")
    );
    if (!dockerConfigValidator.Check(raw as never)) {
      throw new Error("Invalid Docker config");
    }
    const parsed = dockerConfigValidator.FromSync(raw as never) as {
      auths?: Record<string, { auth?: string }>;
    };
    const { auths = {} } = parsed;
    for (const [key, { auth }] of Object.entries(auths)) {
      const host = key.replace(/^https?:\/\//, "").split("/")[0];
      if (auth && canonicalRegistry(host) === registry) {
        return `Basic ${auth}`;
      }
    }
  } catch {
    // No usable config means anonymous access.
  }
  return null;
}

async function authorize(
  challenge: string,
  ref: ImageRef,
  signal: AbortSignal
): Promise<string> {
  const basic = await readBasicAuth(ref.registry);
  if (/^basic\b/i.test(challenge) && basic) return basic;
  const params = new Map(
    [...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]])
  );
  const realm = params.get("realm");
  if (!/^bearer\b/i.test(challenge) || !realm?.startsWith("https://")) {
    throw new Error("Registry requires unsupported authentication");
  }
  const url = new URL(realm);
  const service = params.get("service");
  if (service) url.searchParams.set("service", service);
  url.searchParams.set("scope", `repository:${ref.repository}:pull`);
  const res = await fetch(url.href, {
    signal,
    redirect: "error",
    headers: basic ? { Authorization: basic } : {},
  });
  if (!res.ok) {
    throw new Error(`Registry token request failed with ${res.status}`);
  }
  const rawBody: unknown = await res.json();
  if (!tokenValidator.Check(rawBody as never)) {
    throw new Error("Registry sent an unexpected token response");
  }
  const body = tokenValidator.FromSync(rawBody as never) as {
    token?: string;
    access_token?: string;
  };
  const token = body.token ?? body.access_token;
  if (!token) throw new Error("Registry sent no token");
  return `Bearer ${token}`;
}

// Throws whenever the digest is not certain.
export const fetchUpstreamDigest: UpstreamDigestResolver = async (
  ref,
  signal
) => {
  const host =
    ref.registry === DOCKER_HUB ? "registry-1.docker.io" : ref.registry;
  // HEAD, because Docker Hub counts a manifest GET against the pull limit.
  const head = (authorization?: string) =>
    fetch(`https://${host}/v2/${ref.repository}/manifests/${ref.tag}`, {
      method: "HEAD",
      signal,
      // Credentials must not follow a redirect to another host.
      redirect: authorization ? "error" : "follow",
      headers: {
        Accept: MANIFEST_TYPES,
        ...(authorization && { Authorization: authorization }),
      },
    });
  let res = await head();
  const challenge = res.headers.get("www-authenticate");
  if (res.status === 401 && challenge) {
    res = await head(await authorize(challenge, ref, signal));
  }
  if (!res.ok) throw new Error(`Registry responded with ${res.status}`);
  const digest = res.headers.get("docker-content-digest") ?? "";
  if (!DIGEST.test(digest)) throw new Error("Registry sent no digest");
  return digest;
};
