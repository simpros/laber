import { statSync } from "node:fs";
import { resolve, sep } from "node:path";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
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

function headResponse(response: Response): Response {
  if (response.body) void response.body.cancel();
  return new Response(null, {
    status: response.status,
    headers: response.headers,
  });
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

  const filePath = isFile(candidate)
    ? candidate
    : resolve(root, "index.html");
  if (!isFile(filePath)) return undefined;

  const response = new Response(Bun.file(filePath));
  return request.method === "HEAD" ? headResponse(response) : response;
}
