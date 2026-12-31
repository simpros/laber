import type { backupDestinations } from "@laber/db";
import { t, Validator } from "elysia";
import { InputError } from "../../../libs/errors";
import { localDestination } from "./local";
import {
  hasS3Secret,
  hasS3SessionToken,
  joinS3Key,
  parseS3Config,
  s3DeleteObject,
  s3DownloadFile,
  s3OpenFile,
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

export type DestinationOpenResult = {
  size: number | null;
  stream: ReadableStream<Uint8Array>;
};

export type DestinationDriver = {
  kind: string;
  parseConfig: (input: unknown) => Record<string, unknown>;
  mergeConfig: (
    existingKind: string,
    existingConfig: Record<string, unknown>,
    incomingConfig: unknown
  ) => Record<string, unknown>;
  sanitizeConfig: (
    config: Record<string, unknown>
  ) => Record<string, unknown>;
  hasSecret: (config: Record<string, unknown>) => boolean;
  hasSessionToken: (config: Record<string, unknown>) => boolean;
  upload: (
    destination: DestinationRow,
    input: DestinationUploadInput
  ) => Promise<void>;
  open: (
    destination: DestinationRow,
    key: string
  ) => Promise<DestinationOpenResult>;
  download: (
    destination: DestinationRow,
    key: string,
    destPath: string
  ) => Promise<void>;
  delete: (destination: DestinationRow, key: string) => Promise<void>;
  test: (
    destination: DestinationRow
  ) => Promise<{ ok: boolean; message: string }>;
  keyFor: (destination: DestinationRow, relativeKey: string) => string;
};

const configObjectValidator = Validator.create(
  t.Record(t.String(), t.Unknown())
);

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return configObjectValidator.Check(value as never);
}

function parseStoredConfig(
  destination: DestinationRow
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(destination.config);
  } catch {
    throw new InputError(
      `Backup destination ${destination.name} has invalid stored config`
    );
  }
  if (!isConfigObject(parsed)) {
    throw new InputError(
      `Backup destination ${destination.name} has invalid stored config`
    );
  }
  return parsed as Record<string, unknown>;
}

const s3Destination: DestinationDriver = {
  kind: "s3",
  parseConfig: (input) => ({ ...parseS3Config(input) }),
  mergeConfig(existingKind, existingConfig, incomingConfig) {
    if (incomingConfig === undefined) {
      if (existingKind !== "s3") {
        throw new InputError(
          "S3 destination config is required when changing destination kind"
        );
      }
      return { ...parseS3Config(existingConfig) };
    }
    if (!isConfigObject(incomingConfig)) {
      throw new InputError("Destination config must be a JSON object");
    }
    const merged: Record<string, unknown> = { ...incomingConfig };
    if (existingKind === "s3") {
      if (
        (merged.secretAccessKey === undefined ||
          merged.secretAccessKey === null ||
          merged.secretAccessKey === "") &&
        typeof existingConfig.secretAccessKey === "string"
      ) {
        merged.secretAccessKey = existingConfig.secretAccessKey;
      }
      if (
        (merged.sessionToken === undefined ||
          merged.sessionToken === null ||
          merged.sessionToken === "") &&
        typeof existingConfig.sessionToken === "string"
      ) {
        merged.sessionToken = existingConfig.sessionToken;
      }
    }
    return { ...parseS3Config(merged) };
  },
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
  async open(destination, key) {
    return s3OpenFile(s3DestinationConfig(destination), key);
  },
  async download(destination, key, destPath) {
    const config = s3DestinationConfig(destination);
    await s3DownloadFile(config, key, destPath);
  },
  async delete(destination, key) {
    const config = s3DestinationConfig(destination);
    await s3DeleteObject(config, key);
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
      mergeConfig(_existingKind, existingConfig, incomingConfig) {
        if (incomingConfig === undefined) {
          return { ...localDestination.parseConfig(existingConfig) };
        }
        if (!isConfigObject(incomingConfig)) {
          throw new InputError("Destination config must be a JSON object");
        }
        return { ...localDestination.parseConfig(incomingConfig) };
      },
      sanitizeConfig: (config) => localDestination.sanitizeConfig(config),
      hasSecret: () => false,
      hasSessionToken: () => false,
      async upload(destination, input) {
        await localDestination.upload({
          key: input.key,
          sourcePath: input.sourcePath,
        });
      },
      async open(_destination, key) {
        return localDestination.open({ key });
      },
      async download(destination, key, destPath) {
        await localDestination.download({ key, destPath });
      },
      async delete(destination, key) {
        await localDestination.delete({ key });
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
    throw new InputError(`Unsupported backup destination kind: ${kind}`);
  }
  return driver;
}

export function parseDestinationConfig(
  kind: string,
  input: unknown
): Record<string, unknown> {
  return getDestinationDriver(kind).parseConfig(input);
}

export function mergeDestinationConfig(
  kind: string,
  existingKind: string,
  existingConfig: Record<string, unknown>,
  incomingConfig: unknown
): Record<string, unknown> {
  return getDestinationDriver(kind).mergeConfig(
    existingKind,
    existingConfig,
    incomingConfig
  );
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

export async function openFromDestination(
  destination: DestinationRow,
  key: string
): Promise<DestinationOpenResult> {
  return getDestinationDriver(destination.kind).open(destination, key);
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

export async function testDestination(
  destination: DestinationRow
): Promise<{ ok: boolean; message: string }> {
  return getDestinationDriver(destination.kind).test(destination);
}
