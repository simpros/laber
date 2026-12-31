import { errorMessage, getLogger } from "@laber/logging";
import { interpolateComposeString } from "./compose-interpolation";
import type { ComposeDocument, ComposeService } from "./compose-parse";
import { inspectImage } from "./docker-engine";
import {
  fetchUpstreamDigest,
  formatImageRef,
  parseImageRef,
  type UpstreamDigestResolver,
} from "./registry";
import { inspectRemoteImages } from "./remote-docker";
import type { HostRow } from "./ssh-host";

const logger = getLogger("server", "image-updates");

const CACHE_TTL_MS = 10 * 60_000;
// Covers one whole stack: the host's image state and every registry request.
const BUDGET_MS = 5_000;
// `compose pull` keeps a present image under these policies, so a claim could
// never be resolved. It does replace `:latest` under the last two; that is missed.
const UNRESOLVABLE_PULL_POLICIES = new Set<unknown>([
  "never",
  "build",
  "missing",
  "if_not_present",
]);

export type ServiceImage = { service: string; image: string };

type Comparison = { localDigests: string; newer: boolean };

type ImageCheck = {
  // Host and images the comparisons belong to.
  key: string;
  comparisons: Map<string, Comparison>;
  // Failures count too, so an unreachable registry does not use up the budget
  // on every page load.
  attemptedAt: number;
};

const checks = new Map<string, ImageCheck>();
const pending = new Map<string, { key: string; done: Promise<void> }>();

let resolveUpstreamDigest: UpstreamDigestResolver = fetchUpstreamDigest;

export function setUpstreamDigestResolver(
  next: UpstreamDigestResolver | null
): void {
  resolveUpstreamDigest = next ?? fetchUpstreamDigest;
}

// The YAML parser leaves merge keys in place.
function withMergeKeys(definition: ComposeService): ComposeService {
  const bases = [definition["<<"] ?? []].flat() as ComposeService[];
  // On a conflict the first base wins, and the service's own keys beat all.
  return Object.assign(
    {},
    ...bases.map(withMergeKeys).reverse(),
    definition
  );
}

function resolveImage(
  image: string | undefined,
  env: Readonly<Record<string, string>> | null
): string | null {
  if (env === null && image?.includes("$")) return null;
  try {
    return interpolateComposeString(image ?? "", env ?? {});
  } catch {
    // A required variable has no value.
    return null;
  }
}

function canBePulled(service: ComposeService): boolean {
  const { profiles, pull_policy: policy } = service;
  return (
    // A redeploy leaves out services of an inactive profile.
    profiles === undefined &&
    !UNRESOLVABLE_PULL_POLICIES.has(policy) &&
    !(typeof policy === "string" && policy.includes("$"))
  );
}

// A null env means the variables compose will use are not known.
export function listCheckableImages(
  doc: ComposeDocument,
  options: {
    projectName: string;
    env: Readonly<Record<string, string>> | null;
  }
): ServiceImage[] {
  const images: ServiceImage[] = [];
  // A redeploy pulls none of these, also not for services that only use them.
  const built = new Set<string>();
  for (const [service, raw] of Object.entries(doc.services)) {
    const definition = withMergeKeys(raw);
    const { build, extends: base } = definition;
    // The extended service can bring a build that is not visible here.
    const mayBuild = build !== undefined || base !== undefined;
    let image = resolveImage(definition.image, options.env);
    if (mayBuild) {
      // The built image is unknown, so it could be any image of the stack.
      if (image === null || (!image && base !== undefined)) return [];
      image ||= `${options.projectName}-${service}`;
    }
    const ref = image ? parseImageRef(image) : null;
    if (!ref) continue;
    if (mayBuild) built.add(formatImageRef(ref));
    else if (canBePulled(definition)) {
      images.push({ service, image: formatImageRef(ref) });
    }
  }
  return images.filter(({ image }) => !built.has(image));
}

function digestsOf(image: string, repoDigests: string[]): string[] {
  const name = image.slice(0, image.lastIndexOf(":"));
  return repoDigests.flatMap((entry) => {
    const [repo, digest] = entry.split("@");
    const ref = parseImageRef(repo);
    return ref && digest && `${ref.registry}/${ref.repository}` === name
      ? [digest]
      : [];
  });
}

// Images the host does not hold, or holds without a digest, are left out.
async function readLocalDigests(
  host: HostRow | null,
  images: string[]
): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  const add = (image: string, repoDigests: string[]) => {
    const digests = digestsOf(image, repoDigests);
    if (digests.length > 0) found.set(image, digests);
  };
  if (host) {
    for (const info of await inspectRemoteImages(
      host,
      images,
      BUDGET_MS
    )) {
      for (const tag of info.repoTags) {
        const ref = parseImageRef(tag);
        const image = ref && formatImageRef(ref);
        if (image && images.includes(image)) add(image, info.repoDigests);
      }
    }
    return found;
  }
  await Promise.all(
    images.map(async (image) => {
      try {
        add(image, (await inspectImage(image)).repoDigests);
      } catch {
        // Absent image or unreachable daemon: nothing to compare.
      }
    })
  );
  return found;
}

async function compareImages(
  host: HostRow | null,
  images: string[],
  previous: Map<string, Comparison> | undefined
): Promise<Map<string, Comparison>> {
  const comparisons = new Map<string, Comparison>();
  const controller = new AbortController();
  const { signal } = controller;
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  // The race below may already be over when the timer fires.
  expired.catch(() => {});
  const timer = setTimeout(
    () => controller.abort(new Error("Image check timed out")),
    BUDGET_MS
  );
  try {
    const local = await Promise.race([
      readLocalDigests(host, images),
      expired,
    ]);
    await Promise.all(
      [...local].map(async ([image, digests]) => {
        const localDigests = digests.sort().join();
        try {
          const upstream = await Promise.race([
            resolveUpstreamDigest(parseImageRef(image)!, signal),
            expired,
          ]);
          comparisons.set(image, {
            localDigests,
            newer: !digests.includes(upstream),
          });
        } catch (e) {
          logger.warn("Could not check {image} for updates: {error}", {
            image,
            error: errorMessage(e),
          });
          // A known answer outlives a registry failure only while the host
          // still holds the image it was given for.
          const known = previous?.get(image);
          if (known?.localDigests === localDigests) {
            comparisons.set(image, known);
          }
        }
      })
    );
  } catch (e) {
    logger.warn("Could not read images of host {host}: {error}", {
      host: host?.name ?? "local",
      error: errorMessage(e),
    });
  } finally {
    clearTimeout(timer);
  }
  return comparisons;
}

async function refreshIfStale(
  stackId: string,
  host: HostRow | null,
  images: ServiceImage[],
  key: string
): Promise<void> {
  const last = checks.get(stackId);
  const current = last?.key === key ? last : undefined;
  if (current && Date.now() - current.attemptedAt < CACHE_TTL_MS) return;

  let run = pending.get(stackId);
  if (run?.key !== key) {
    const started = {
      key,
      done: compareImages(
        host,
        [...new Set(images.map(({ image }) => image))],
        current?.comparisons
      ).then((comparisons) => {
        // Superseded or forgotten while it ran.
        if (pending.get(stackId) !== started) return;
        pending.delete(stackId);
        checks.set(stackId, { key, comparisons, attemptedAt: Date.now() });
      }),
    };
    run = started;
    pending.set(stackId, run);
  }
  await run.done;
}

// Call after anything that may have pulled images for the stack.
export function forgetImageCheck(stackId: string): void {
  checks.delete(stackId);
  pending.delete(stackId);
}

export async function getNewerImages(
  target: {
    stackId: string;
    host: HostRow | null;
    images: ServiceImage[];
  },
  options: { refresh: boolean }
): Promise<string[]> {
  const { stackId, host, images } = target;
  if (images.length === 0) return [];
  const key = JSON.stringify([host?.id ?? null, images]);
  if (options.refresh) await refreshIfStale(stackId, host, images, key);
  const check = checks.get(stackId);
  if (check?.key !== key) return [];
  return images
    .filter(({ image }) => check.comparisons.get(image)?.newer)
    .map(({ service }) => service);
}
