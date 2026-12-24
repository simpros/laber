import type { backupDestinations } from "@laber/db";
import { ValidationError } from "../../errors";
import { localDestination } from "./local";
import {
  hasS3Secret,
  hasS3SessionToken,
  joinS3Key,
  parseS3Config,
  s3DeleteObject,
  s3DownloadFile,
  s3ListKeys,
  s3TestConnection,
  s3UploadFile,
  sanitizeS3Config,
} from "./s3";

export type DestinationRow = typeof backupDestinations.$inferSelect;

export type DestinationUploadInput = {
  sourcePath: string;
  key: string;
  bytes: number;
  sha256: string;
};

export type DestinationDriver = {
  kind: string;
  parseConfig: (input: unknown) => Record<string, unknown>;
  sanitizeConfig: (
    config: Record<string, unknown>
  ) => Record<string, unknown>;
  hasSecret: (config: Record<string, unknown>) => boolean;
  hasSessionToken: (config: Record<string, unknown>) => boolean;
  upload: (
    destination: DestinationRow,
    input: DestinationUploadInput
  ) => Promise<void>;
  download: (
    destination: DestinationRow,
    key: string,
    destPath: string
  ) => Promise<void>;
  delete: (destination: DestinationRow, key: string) => Promise<void>;
  listKeys: (
    destination: DestinationRow,
    jobPath?: string
  ) => Promise<string[]>;
  test: (
    destination: DestinationRow
  ) => Promise<{ ok: boolean; message: string }>;
  keyFor: (destination: DestinationRow, relativeKey: string) => string;
};

function parseStoredConfig(
  destination: DestinationRow
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(destination.config);
  } catch {
    throw new ValidationError(
      `Backup destination ${destination.name} has invalid stored config`
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed)
  ) {
    throw new ValidationError(
      `Backup destination ${destination.name} has invalid stored config`
    );
  }
  return parsed as Record<string, unknown>;
}

const s3Destination: DestinationDriver = {
  kind: "s3",
  parseConfig: (input) => ({ ...parseS3Config(input) }),
  sanitizeConfig: sanitizeS3Config,
  hasSecret: hasS3Secret,
  hasSessionToken: hasS3SessionToken,
  async upload(destination, input) {
    const config = s3DestinationConfig(destination);
    await s3UploadFile(config, input.key, input.sourcePath, {
      bytes: input.bytes,
      sha256: input.sha256,
    });
  },
  async download(destination, key, destPath) {
    const config = s3DestinationConfig(destination);
    await s3DownloadFile(config, key, destPath);
  },
  async delete(destination, key) {
    const config = s3DestinationConfig(destination);
    await s3DeleteObject(config, key);
  },
  async listKeys(destination, jobPath) {
    const config = s3DestinationConfig(destination);
    const prefix =
      jobPath && jobPath !== ""
        ? joinS3Key(config.prefix, jobPath)
        : config.prefix;
    return s3ListKeys(config, prefix);
  },
  async test(destination) {
    return s3TestConnection(s3DestinationConfig(destination));
  },
  keyFor(destination, relativeKey) {
    const config = s3DestinationConfig(destination);
    return joinS3Key(config.prefix, relativeKey);
  },
};

function s3DestinationConfig(destination: DestinationRow) {
  return parseS3Config(parseStoredConfig(destination));
}

const drivers = new Map<string, DestinationDriver>([
  [
    "local",
    {
      kind: "local",
      parseConfig: (input) => ({
        ...localDestination.parseConfig(input),
      }),
      sanitizeConfig: (config) => localDestination.sanitizeConfig(config),
      hasSecret: () => false,
      hasSessionToken: () => false,
      async upload(destination, input) {
        await localDestination.upload(input);
      },
      async download(destination, key, destPath) {
        await localDestination.download({ key, destPath });
      },
      async delete(destination, key) {
        await localDestination.delete({ key });
      },
      async listKeys(destination, jobPath) {
        return localDestination.listKeys({ prefix: jobPath ?? "" });
      },
      async test() {
        return localDestination.test();
      },
      keyFor(destination, relativeKey) {
        return relativeKey;
      },
    },
  ],
  ["s3", s3Destination],
]);

export function getDestinationDriver(kind: string): DestinationDriver {
  const driver = drivers.get(kind);
  if (!driver) {
    throw new ValidationError(
      `Unsupported backup destination kind: ${kind}`
    );
  }
  return driver;
}

export function supportedDestinationKinds(): string[] {
  return Array.from(drivers.keys());
}

export function parseDestinationConfig(
  kind: string,
  input: unknown
): Record<string, unknown> {
  return getDestinationDriver(kind).parseConfig(input);
}

export function sanitizeDestinationConfig(
  kind: string,
  config: Record<string, unknown>
): Record<string, unknown> {
  return getDestinationDriver(kind).sanitizeConfig(config);
}

export function destinationHasSecret(
  kind: string,
  config: Record<string, unknown>
): boolean {
  return getDestinationDriver(kind).hasSecret(config);
}

export function destinationHasSessionToken(
  kind: string,
  config: Record<string, unknown>
): boolean {
  return getDestinationDriver(kind).hasSessionToken(config);
}

export function destinationStoredConfig(
  destination: DestinationRow
): Record<string, unknown> {
  return parseStoredConfig(destination);
}

export function artifactKeyForDestination(
  destination: DestinationRow,
  relativeKey: string
): string {
  return getDestinationDriver(destination.kind).keyFor(
    destination,
    relativeKey
  );
}

export async function uploadToDestination(
  destination: DestinationRow,
  input: DestinationUploadInput
): Promise<void> {
  await getDestinationDriver(destination.kind).upload(destination, input);
}

export async function downloadFromDestination(
  destination: DestinationRow,
  key: string,
  destPath: string
): Promise<void> {
  await getDestinationDriver(destination.kind).download(
    destination,
    key,
    destPath
  );
}

export async function deleteFromDestination(
  destination: DestinationRow,
  key: string
): Promise<void> {
  await getDestinationDriver(destination.kind).delete(destination, key);
}

export async function listDestinationKeys(
  destination: DestinationRow,
  jobPath?: string
): Promise<string[]> {
  return getDestinationDriver(destination.kind).listKeys(
    destination,
    jobPath
  );
}

export async function testDestination(
  destination: DestinationRow
): Promise<{ ok: boolean; message: string }> {
  return getDestinationDriver(destination.kind).test(destination);
}

export const destinationDrivers = { local: "local", s3: "s3" } as const;
