import { chmodSync, rmSync } from "fs";
import { open } from "fs/promises";
import { errorMessage } from "@laber/logging";
import * as v from "valibot";
import { ValidationError } from "../../errors";
import { assertSafeRelativePath } from "../archive";

export type S3DestinationConfig = {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
  sessionToken?: string;
  pathStyle: boolean;
};

const rawConfigSchema = v.object({
  endpoint: v.pipe(v.string(), v.nonEmpty("Endpoint is required")),
  bucket: v.pipe(v.string(), v.nonEmpty("Bucket is required")),
  region: v.optional(v.pipe(v.string(), v.nonEmpty("Region is required"))),
  accessKeyId: v.pipe(v.string(), v.nonEmpty("Access key id is required")),
  secretAccessKey: v.pipe(
    v.string(),
    v.nonEmpty("Secret access key is required")
  ),
  prefix: v.optional(v.string()),
  sessionToken: v.optional(v.string()),
  pathStyle: v.optional(v.boolean()),
});

export function normalizeS3Prefix(raw: string | undefined): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw new ValidationError("S3 prefix must be a string");
  }
  if (raw.includes("\\") || raw.includes("\0")) {
    throw new ValidationError(
      "S3 prefix must not contain backslashes or NUL bytes"
    );
  }
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === "") continue;
    if (segment === "." || segment === "..") {
      throw new ValidationError(
        `S3 prefix contains an invalid path segment: ${JSON.stringify(raw)}`
      );
    }
    if (Array.from(segment).some((char) => char.charCodeAt(0) < 32)) {
      throw new ValidationError("S3 prefix contains control characters");
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function validateEndpoint(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ValidationError(
      `Invalid S3 endpoint URL: ${JSON.stringify(raw)}`
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("S3 endpoint must use http or https");
  }
  if (url.hostname === "") {
    throw new ValidationError("S3 endpoint must include a host");
  }
  return trimmed.replace(/\/+$/g, "");
}

export function parseS3Config(input: unknown): S3DestinationConfig {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    throw new ValidationError(
      "S3 destination config must be a JSON object"
    );
  }
  const parsed = v.safeParse(rawConfigSchema, input);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    const message = issue?.message ?? "invalid value";
    throw new ValidationError(`Invalid S3 destination config: ${message}`);
  }
  const data = parsed.output;
  const bucket = data.bucket.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bucket)) {
    throw new ValidationError(
      `Invalid S3 bucket name: ${JSON.stringify(data.bucket)}`
    );
  }
  if (data.accessKeyId.trim() === "") {
    throw new ValidationError("S3 access key id must not be empty");
  }
  if (data.secretAccessKey === "") {
    throw new ValidationError("S3 secret access key must not be empty");
  }
  return {
    endpoint: validateEndpoint(data.endpoint),
    bucket,
    region: (data.region ?? "us-east-1").trim(),
    accessKeyId: data.accessKeyId.trim(),
    secretAccessKey: data.secretAccessKey,
    prefix: normalizeS3Prefix(data.prefix),
    sessionToken:
      data.sessionToken === undefined || data.sessionToken === ""
        ? undefined
        : data.sessionToken,
    pathStyle: data.pathStyle ?? true,
  };
}

export function sanitizeS3Config(
  config: Record<string, unknown>
): Record<string, unknown> {
  let parsed: S3DestinationConfig;
  try {
    parsed = parseS3Config(config);
  } catch {
    return {};
  }
  const safe: Record<string, unknown> = {
    endpoint: parsed.endpoint,
    bucket: parsed.bucket,
    region: parsed.region,
    accessKeyId: parsed.accessKeyId,
    pathStyle: parsed.pathStyle,
  };
  if (parsed.prefix !== "") safe.prefix = parsed.prefix;
  return safe;
}

export function hasS3Secret(config: Record<string, unknown>): boolean {
  return (
    typeof config.secretAccessKey === "string" &&
    config.secretAccessKey !== ""
  );
}

export function hasS3SessionToken(
  config: Record<string, unknown>
): boolean {
  return (
    typeof config.sessionToken === "string" && config.sessionToken !== ""
  );
}

function assertS3Key(key: string): string {
  if (key.startsWith("/")) {
    throw new ValidationError("S3 object key must be relative");
  }
  return assertSafeRelativePath(key, "S3 object key");
}

export function joinS3Key(
  prefix: string | undefined,
  relativeKey: string
): string {
  const safeRelative = assertS3Key(relativeKey);
  const normalizedPrefix = normalizeS3Prefix(prefix);
  return normalizedPrefix === ""
    ? safeRelative
    : `${normalizedPrefix}/${safeRelative}`;
}

export function createS3Client(config: S3DestinationConfig): Bun.S3Client {
  return new Bun.S3Client({
    endpoint: config.endpoint,
    bucket: config.bucket,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
    ...(config.pathStyle === false ? { virtualHostedStyle: true } : {}),
  });
}

function scrub(message: string, config: S3DestinationConfig): string {
  let safe = message;
  if (config.secretAccessKey) {
    safe = safe.split(config.secretAccessKey).join("***");
  }
  if (config.sessionToken) {
    safe = safe.split(config.sessionToken).join("***");
  }
  return safe;
}

async function hashS3File(
  client: Bun.S3Client,
  key: string
): Promise<{ bytes: number; sha256: string }> {
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  const reader = client.file(key).stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const chunk =
          value instanceof Uint8Array
            ? value
            : new Uint8Array(value as ArrayBufferLike);
        hasher.update(chunk);
        bytes += chunk.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { bytes, sha256: hasher.digest("hex") };
}

export async function s3UploadFile(
  config: S3DestinationConfig,
  key: string,
  sourcePath: string,
  expected: { bytes: number; sha256: string }
): Promise<void> {
  const safeKey = assertS3Key(key);
  const client = createS3Client(config);
  await client.write(safeKey, Bun.file(sourcePath));
  const stat = await client.stat(safeKey);
  if (typeof stat.size === "number" && stat.size !== expected.bytes) {
    throw new Error(
      `S3 upload size mismatch for ${safeKey}: expected ${expected.bytes}, got ${stat.size}`
    );
  }
  const readBack = await hashS3File(client, safeKey);
  if (
    readBack.bytes !== expected.bytes ||
    readBack.sha256 !== expected.sha256
  ) {
    throw new Error(
      `S3 upload checksum mismatch for ${safeKey}: expected ${expected.sha256}, got ${readBack.sha256}`
    );
  }
}

export async function s3DownloadFile(
  config: S3DestinationConfig,
  key: string,
  destPath: string
): Promise<void> {
  const safeKey = assertS3Key(key);
  const client = createS3Client(config);
  const reader = client.file(safeKey).stream().getReader();
  const handle = await open(destPath, "w", 0o600);
  let failed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const chunk =
          value instanceof Uint8Array
            ? value
            : new Uint8Array(value as ArrayBufferLike);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(
            chunk,
            offset,
            chunk.byteLength - offset
          );
          offset += bytesWritten;
        }
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    reader.releaseLock();
    await handle.close();
    if (failed) rmSync(destPath, { force: true });
    else chmodSync(destPath, 0o600);
  }
}

export async function s3DeleteObject(
  config: S3DestinationConfig,
  key: string
): Promise<void> {
  const safeKey = assertS3Key(key);
  const client = createS3Client(config);
  await client.delete(safeKey);
}

export async function s3ListKeys(
  config: S3DestinationConfig,
  prefix: string
): Promise<string[]> {
  const client = createS3Client(config);
  const normalized = prefix === "" ? "" : normalizeS3Prefix(prefix);
  const searchPrefix =
    normalized !== ""
      ? normalized.endsWith("/")
        ? normalized
        : `${normalized}/`
      : "";
  const keys: string[] = [];
  let continuationToken: string | undefined;
  for (;;) {
    const response = await client.list({
      prefix: searchPrefix,
      ...(continuationToken ? { continuationToken } : {}),
    });
    for (const item of response.contents ?? []) {
      if (item.key) keys.push(item.key);
    }
    if (
      response.isTruncated &&
      response.nextContinuationToken &&
      response.nextContinuationToken !== continuationToken
    ) {
      continuationToken = response.nextContinuationToken;
      continue;
    }
    break;
  }
  return keys;
}

export async function s3TestConnection(
  config: S3DestinationConfig
): Promise<{ ok: boolean; message: string }> {
  const client = createS3Client(config);
  const probeKey = joinS3Key(
    config.prefix,
    `.laber-test-${crypto.randomUUID()}`
  );
  const payload = `laber connection test ${new Date().toISOString()}`;
  let wroteProbe = false;
  try {
    await client.write(probeKey, payload);
    wroteProbe = true;
    const read = await client.file(probeKey).text();
    if (read !== payload) {
      return {
        ok: false,
        message: "S3 connection test failed: probe read-back mismatch",
      };
    }
    return {
      ok: true,
      message: `Connected to bucket ${config.bucket}`,
    };
  } catch (error) {
    return {
      ok: false,
      message: `S3 connection failed: ${scrub(errorMessage(error), config)}`,
    };
  } finally {
    if (wroteProbe) {
      try {
        await client.delete(probeKey);
      } catch {
        // Probe cleanup is best-effort.
      }
    }
  }
}

export function parseS3ConfigForUse(
  config: Record<string, unknown>
): S3DestinationConfig {
  return parseS3Config(config);
}
