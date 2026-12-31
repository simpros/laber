import {
  chmodSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { copyFile, stat } from "fs/promises";
import { dirname, resolve } from "path";
import { errorMessage } from "@laber/logging";
import * as v from "valibot";
import { NotFoundError, InputError } from "../../../libs/errors";
import { getBackupsRoot } from "../../../libs/config";
import { isRecord } from "../../../libs/is-record";
import { isWithin } from "../../../libs/path-confinement";
import { assertSafeRelativePath } from "../archive";
import { ensurePrivateDir } from "../fs";

export type LocalDestinationConfig = Record<string, never>;

const configSchema = v.record(v.string(), v.unknown());

function parseLocalConfig(input: unknown): LocalDestinationConfig {
  if (input === undefined || input === null)
    return {} as LocalDestinationConfig;
  if (!isRecord(input)) {
    throw new InputError("Destination config must be a JSON object");
  }
  const result = v.safeParse(configSchema, input);
  if (!result.success) {
    throw new InputError("Invalid local destination config");
  }
  return {} as LocalDestinationConfig;
}

export function localPath(key: string): string {
  const safeKey = assertSafeRelativePath(key, "Backup artifact key");
  const root = getBackupsRoot();
  const target = resolve(root, safeKey);
  if (!isWithin(root, target)) {
    throw new InputError(
      `Backup artifact path escapes the local destination root: ${key}`
    );
  }
  return target;
}

export const localDestination = {
  kind: "local",
  parseConfig: parseLocalConfig,
  sanitizeConfig(
    config: Record<string, unknown>
  ): Record<string, unknown> {
    const safe: Record<string, unknown> = {};
    if (typeof config === "object" && config !== null) {
      for (const [key, value] of Object.entries(config)) {
        if (
          key.toLowerCase().includes("secret") ||
          key.toLowerCase().includes("token") ||
          key.toLowerCase().includes("password")
        ) {
          continue;
        }
        safe[key] = value;
      }
    }
    return safe;
  },
  async upload(options: {
    key: string;
    sourcePath: string;
  }): Promise<void> {
    const target = localPath(options.key);
    const root = getBackupsRoot();
    ensurePrivateDir(root);
    const targetDir = dirname(target);
    if (isWithin(root, targetDir)) ensurePrivateDir(targetDir);
    const partial = `${target}.partial-${crypto.randomUUID()}`;
    try {
      await copyFile(options.sourcePath, partial);
      chmodSync(partial, 0o600);
      renameSync(partial, target);
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
  },
  async open(options: {
    key: string;
  }): Promise<{ size: number; stream: ReadableStream<Uint8Array> }> {
    const source = localPath(options.key);
    let size: number;
    try {
      size = (await stat(source)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new NotFoundError("Backup artifact file not found");
      }
      throw error;
    }
    return { size, stream: Bun.file(source).stream() };
  },
  async download(options: {
    key: string;
    destPath: string;
  }): Promise<void> {
    const source = localPath(options.key);
    const dir = dirname(options.destPath);
    ensurePrivateDir(dir);
    try {
      await copyFile(source, options.destPath);
      chmodSync(options.destPath, 0o600);
    } catch (error) {
      rmSync(options.destPath, { force: true });
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new NotFoundError(
          `Backup artifact file not found: ${options.key}`
        );
      }
      throw error;
    }
  },
  async delete(options: { key: string }): Promise<void> {
    const target = localPath(options.key);
    rmSync(target, { force: true });
    const root = getBackupsRoot();
    let dir = dirname(target);
    while (dir !== root && isWithin(root, dir)) {
      try {
        if (readdirSync(dir).length > 0) break;
        rmdirSync(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  },
  async test(): Promise<{ ok: boolean; message: string }> {
    const root = getBackupsRoot();
    const probe = resolve(root, `.laber-test-${crypto.randomUUID()}`);
    try {
      ensurePrivateDir(root);
      const payload = `laber local test ${new Date().toISOString()}`;
      writeFileSync(probe, payload, { mode: 0o600 });
      const read = await Bun.file(probe).text();
      if (read !== payload) {
        return {
          ok: false,
          message: "Local destination read-back mismatch",
        };
      }
      return { ok: true, message: "Local destination is writable" };
    } catch (error) {
      return {
        ok: false,
        message: `Local destination check failed: ${errorMessage(error)}`,
      };
    } finally {
      rmSync(probe, { force: true });
    }
  },
};
