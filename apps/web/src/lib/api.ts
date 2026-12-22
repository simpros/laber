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
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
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

function toApiError(error: unknown): ApiError {
  if (!isRecord(error)) return new ApiError("Request failed");
  let status: number | undefined;
  if (typeof error.status === "number") status = error.status;
  const value = error.value;
  if (isRecord(value) && typeof value.error === "string") {
    return new ApiError(value.error, status);
  }
  return new ApiError("Request failed", status);
}
