import { errorMessage, getLogger } from "@laber/logging";
import { t, Validator } from "elysia";
import { getLaberVersion } from "../../libs/version";

const logger = getLogger("server", "update-check");

const TOKEN_URL =
  "https://ghcr.io/token?service=ghcr.io&scope=repository:simpros/laber:pull";
// The registry returns 100 tags per page unless asked for more.
const TAGS_URL = "https://ghcr.io/v2/simpros/laber/tags/list?n=1000";
const TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 10 * 60_000;
export const RELEASE_TAG_PATTERN = "^\\d+\\.\\d+\\.\\d+$";
export const RELEASE_TAG = new RegExp(RELEASE_TAG_PATTERN);

const tokenSchema = t.Object({ token: t.String() });
const tagsSchema = t.Object({ tags: t.Array(t.String()) });
const tokenValidator = Validator.create(tokenSchema);
const tagsValidator = Validator.create(tagsSchema);

type RegistryCheck = {
  latest: string | null;
  checkedAt: number;
  error?: string;
};

export type VersionStatus = RegistryCheck & {
  current: string;
  updateAvailable: boolean;
};

class RegistryError extends Error {}

export function pickLatestRelease(tags: string[]): string | null {
  return (
    tags
      .filter((tag) => RELEASE_TAG.test(tag))
      .sort(Bun.semver.order)
      .at(-1) ?? null
  );
}

async function fetchJson(url: string, init: RequestInit) {
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new RegistryError(`Registry responded with ${res.status}`);
  }
  return res.json() as Promise<unknown>;
}

export async function fetchReleaseTags(): Promise<string[]> {
  // One signal for both requests, so the whole check stays within the limit.
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const tokenRaw: unknown = await fetchJson(TOKEN_URL, { signal });
  if (!tokenValidator.Check(tokenRaw as never)) {
    throw new RegistryError("Registry sent an unexpected response");
  }
  const { token } = tokenValidator.FromSync(tokenRaw as never) as {
    token: string;
  };
  const tagsRaw: unknown = await fetchJson(TAGS_URL, {
    signal,
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!tagsValidator.Check(tagsRaw as never)) {
    throw new RegistryError("Registry sent an unexpected response");
  }
  const { tags } = tagsValidator.FromSync(tagsRaw as never) as {
    tags: string[];
  };
  return tags.filter((tag) => RELEASE_TAG.test(tag));
}

export function describeRegistryFailure(e: unknown): string {
  if (e instanceof RegistryError) return e.message;
  if (e instanceof SyntaxError) {
    return "Registry sent an unexpected response";
  }
  if (e instanceof Error && e.name === "TimeoutError") {
    return "Registry did not respond in time";
  }
  return "Could not reach the registry";
}

async function checkRegistry(): Promise<RegistryCheck> {
  try {
    const latest = pickLatestRelease(await fetchReleaseTags());
    if (!latest) throw new RegistryError("No published release found");
    return { latest, checkedAt: Date.now() };
  } catch (e) {
    logger.warn("Update check failed: {error}", {
      error: errorMessage(e),
    });
    return {
      latest: null,
      checkedAt: Date.now(),
      error: describeRegistryFailure(e),
    };
  }
}

// Failures are cached too, so an offline install does not wait for the
// timeout on every page load.
let cached: RegistryCheck | null = null;
let pending: Promise<RegistryCheck> | null = null;

async function getRegistryCheck(refresh: boolean): Promise<RegistryCheck> {
  if (!refresh && cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
    return cached;
  }
  pending ??= checkRegistry().finally(() => {
    pending = null;
  });
  cached = await pending;
  return cached;
}

export async function getVersionStatus(
  options: { refresh?: boolean } = {}
): Promise<VersionStatus> {
  const current = getLaberVersion();
  const check = await getRegistryCheck(options.refresh ?? false);
  if (!check.latest) return { ...check, current, updateAvailable: false };
  try {
    return {
      ...check,
      current,
      updateAvailable: Bun.semver.order(check.latest, current) > 0,
    };
  } catch {
    // LABER_VERSION can hold any string, which semver ordering rejects.
    return {
      ...check,
      current,
      updateAvailable: false,
      error: "The running version is not a release version",
    };
  }
}
