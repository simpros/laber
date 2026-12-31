import { Elysia, NotFound as ElysiaNotFound } from "elysia";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { resolve, sep } from "node:path";
import { env } from "../env";

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const REVALIDATE_CACHE = "no-cache";
const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_TYPES = new Set([
  "application/javascript",
  "application/json",
  "application/xml",
  "image/svg+xml",
  "text/css",
  "text/html",
  "text/javascript",
  "text/plain",
  "text/xml",
]);

interface StaticFile {
  path: string;
  size: number;
  mtimeMs: number;
}

function statFile(path: string): StaticFile | undefined {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return undefined;
    return { path, size: stats.size, mtimeMs: stats.mtimeMs };
  } catch {
    return undefined;
  }
}

export function resolveWebRoot(
  path: string | undefined
): string | undefined {
  if (!path) return undefined;
  try {
    return statSync(path).isDirectory() ? resolve(path) : undefined;
  } catch {
    return undefined;
  }
}

function resolveInside(
  root: string,
  relative: string
): string | undefined {
  const target = resolve(root, relative);
  if (target !== root && !target.startsWith(root + sep)) return undefined;
  return target;
}

function acceptsGzip(request: Request): boolean {
  const header = request.headers.get("accept-encoding");
  if (!header) return false;

  let gzipQuality: number | undefined;
  let wildcardQuality: number | undefined;
  for (const part of header.split(",")) {
    const [coding, ...params] = part.trim().toLowerCase().split(";");
    if (!coding) continue;
    const qParam = params
      .map((param) => param.trim())
      .find((param) => param.startsWith("q="));
    const quality = qParam === undefined ? 1 : Number(qParam.slice(2));
    if (!Number.isFinite(quality)) continue;
    if (coding === "gzip" || coding === "x-gzip") gzipQuality = quality;
    if (coding === "*") wildcardQuality = quality;
  }
  return (gzipQuality ?? wildcardQuality ?? 0) > 0;
}

function isCompressible(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    COMPRESSIBLE_TYPES.has(mime) ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  );
}

function isNotModified(
  request: Request,
  etag: string,
  mtimeMs: number
): boolean {
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    const stripWeak = (tag: string) => tag.trim().replace(/^W\//, "");
    const target = stripWeak(etag);
    return ifNoneMatch
      .split(",")
      .some((tag) => tag.trim() === "*" || stripWeak(tag) === target);
  }

  const ifModifiedSince = request.headers.get("if-modified-since");
  if (ifModifiedSince === null) return false;
  const since = Date.parse(ifModifiedSince);
  if (Number.isNaN(since)) return false;
  return Math.floor(mtimeMs / 1000) * 1000 <= since;
}

// Returns undefined for paths/requests that must keep the API's default 404.
export function serveSpa(
  root: string | undefined,
  request: Request
): Response | undefined {
  if (!root) return undefined;
  if (request.method !== "GET" && request.method !== "HEAD")
    return undefined;

  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return undefined;
  }
  if (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/health"
  ) {
    return undefined;
  }

  const candidate = resolveInside(root, pathname.replace(/^\/+/, ""));
  if (!candidate) return undefined;

  const assetsRoot = resolve(root, "assets");
  const isAssetRequest =
    candidate !== assetsRoot && candidate.startsWith(assetsRoot + sep);
  const requested = statFile(candidate);
  if (!requested && isAssetRequest) return undefined;
  const file = requested ?? statFile(resolve(root, "index.html"));
  if (!file) return undefined;

  const etag = `W/"${file.size.toString(16)}-${Math.trunc(
    file.mtimeMs
  ).toString(16)}"`;
  const headers = new Headers({
    "cache-control":
      requested && isAssetRequest ? IMMUTABLE_CACHE : REVALIDATE_CACHE,
    etag,
    "last-modified": new Date(file.mtimeMs).toUTCString(),
    vary: "Accept-Encoding",
  });
  if (isNotModified(request, etag, file.mtimeMs)) {
    return new Response(null, { status: 304, headers });
  }

  const bunFile = Bun.file(file.path);
  const contentType = bunFile.type;
  headers.set("content-type", contentType);

  const range = request.headers.has("range");
  const compress =
    !range &&
    file.size >= MIN_COMPRESS_BYTES &&
    acceptsGzip(request) &&
    isCompressible(contentType);
  if (compress) {
    const compressed = gzipSync(readFileSync(file.path));
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String(compressed.length));
    return new Response(request.method === "HEAD" ? null : compressed, {
      status: 200,
      headers,
    });
  }

  if (!range) headers.set("content-length", String(file.size));
  return new Response(request.method === "HEAD" ? null : bunFile, {
    status: 200,
    headers,
  });
}

export function spaFallback(options: { webRoot?: string } = {}) {
  return new Elysia({ name: "spa-fallback" }).onError(
    "global",
    ElysiaNotFound,
    ({ request }) => {
      const root =
        "webRoot" in options
          ? resolveWebRoot(options.webRoot)
          : resolveWebRoot(env.WEB_ROOT);
      return serveSpa(root, request);
    }
  );
}
