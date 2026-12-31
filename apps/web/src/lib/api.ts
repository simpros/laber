import { createApiClient, type ApiClient } from "@laber/api-client";
import { previewFetcher } from "./preview-data";
import { isRecord } from "./utils";

let cached: ApiClient | null = null;

export function getApiClient(baseUrl?: string): ApiClient {
  if (baseUrl) {
    return createApiClient(baseUrl);
  }
  if (!cached) {
    // Empty base breaks Eden URL joining, so use an absolute origin.
    const origin =
      typeof window !== "undefined" ? window.location.origin : "";
    if (import.meta.env.DEV && origin) {
      const mode = new URLSearchParams(window.location.search).get("data");
      cached = createApiClient(origin, { fetcher: previewFetcher(mode) });
    } else {
      cached = createApiClient(origin);
    }
  }
  return cached;
}

export const api = getApiClient();

export class ApiError extends Error {
  status?: number;
  code?: string;
  extensions: Record<string, unknown>;

  constructor(
    message: string,
    status?: number,
    code?: string,
    extensions: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.extensions = extensions;
  }
}

export function unwrap<T>(res: { data: T | null; error: unknown }): T {
  if (res.error !== null && res.error !== undefined) {
    throw toApiError(res.error);
  }
  if (res.data === null || res.data === undefined) {
    throw new ApiError("Request failed");
  }
  return res.data;
}

const PROBLEM_KEYS = new Set([
  "type",
  "code",
  "title",
  "status",
  "detail",
  "instance",
]);

function toApiError(error: unknown): ApiError {
  if (!isRecord(error)) return new ApiError("Request failed");
  const status =
    typeof error.status === "number" ? error.status : undefined;
  const value = error.value;
  if (!isRecord(value)) return new ApiError("Request failed", status);

  const detail =
    typeof value.detail === "string" ? value.detail : undefined;
  const title = typeof value.title === "string" ? value.title : undefined;
  const code = typeof value.code === "string" ? value.code : undefined;
  const message =
    detail ??
    title ??
    (status === undefined
      ? "Request failed"
      : `Request failed (${status})`);
  const extensions: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    if (!PROBLEM_KEYS.has(key)) extensions[key] = member;
  }
  return new ApiError(message, status, code, extensions);
}
