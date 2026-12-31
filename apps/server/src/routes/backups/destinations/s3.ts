import { chmodSync, rmSync } from "fs";
import { open } from "fs/promises";
import { errorMessage } from "@laber/logging";
import { t, Validator } from "elysia";
import { InputError } from "../../../libs/errors";
import { isRecord } from "../../../libs/is-record";
import { formatValidationIssue } from "../../../libs/schemas";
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

function isValidEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.hostname !== ""
  );
}

const rawConfigSchema = t.Object({
  endpoint: t.Refine(
    t.String({ format: "uri" }),
    isValidEndpoint,
    () => "S3 endpoint must be an http(s) URL with a host"
  ),
  bucket: t.String({
    minLength: 1,
    pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$",
  }),
  region: t.Optional(t.String({ minLength: 1 })),
  accessKeyId: t.String({ minLength: 1 }),
  secretAccessKey: t.String({ minLength: 1 }),
  prefix: t.Optional(t.String()),
  sessionToken: t.Optional(t.String()),
  pathStyle: t.Optional(t.Boolean()),
});
const rawConfigValidator = Validator.create(rawConfigSchema);

function trimmedString(value: unknown): unknown {
  return typeof value === "string" ? value.trim() : value;
}

function normalizeRawConfig(input: unknown): unknown {
  if (!isRecord(input)) return input;
  return {
    ...input,
    endpoint: trimmedString(input.endpoint),
    bucket: trimmedString(input.bucket),
    region: trimmedString(input.region),
    accessKeyId: trimmedString(input.accessKeyId),
  };
}

export function normalizeS3Prefix(raw: string | undefined): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw new InputError("S3 prefix must be a string");
  }
  if (raw.includes("\\") || raw.includes("\0")) {
    throw new InputError(
      "S3 prefix must not contain backslashes or NUL bytes"
    );
  }
  if (
    Array.from(raw).some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127;
    })
  ) {
    throw new InputError("S3 prefix contains control characters");
  }
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === "") continue;
    if (segment === "." || segment === "..") {
      throw new InputError(
        `S3 prefix contains an invalid path segment: ${JSON.stringify(raw)}`
      );
    }
    segments.push(segment);
  }
  return segments.join("/");
}

export function parseS3Config(input: unknown): S3DestinationConfig {
  const normalized = normalizeRawConfig(input);
  if (!rawConfigValidator.Check(normalized as never)) {
    const issue = rawConfigValidator.Errors(normalized)[0];
    throw new InputError(
      `Invalid S3 destination config: ${formatValidationIssue(issue)}`
    );
  }
  const data = rawConfigValidator.FromSync(normalized as never) as {
    endpoint: string;
    bucket: string;
    region?: string;
    accessKeyId: string;
    secretAccessKey: string;
    prefix?: string;
    sessionToken?: string;
    pathStyle?: boolean;
  };
  return {
    endpoint: data.endpoint.replace(/\/+$/g, ""),
    bucket: data.bucket,
    region: data.region ?? "us-east-1",
    accessKeyId: data.accessKeyId,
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
    throw new InputError("S3 object key must be relative");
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

export async function s3OpenFile(
  config: S3DestinationConfig,
  key: string
): Promise<{ size: number | null; stream: ReadableStream<Uint8Array> }> {
  const safeKey = assertS3Key(key);
  const client = createS3Client(config);
  const file = client.file(safeKey);
  const info = await file.stat();
  return {
    size: typeof info.size === "number" ? info.size : null,
    stream: file.stream(),
  };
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
  const handle = await open(destPath, "w", 0o600);
  let reader:
    { cancel: () => Promise<void>; releaseLock: () => void } | undefined;
  let failed = false;
  try {
    const activeReader = client.file(safeKey).stream().getReader();
    reader = activeReader;
    for (;;) {
      const { done, value } = await activeReader.read();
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
    if (reader) {
      if (failed) {
        try {
          await reader.cancel();
        } catch {
          // The original error is what matters.
        }
      }
      reader.releaseLock();
    }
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
