import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { dirname, join, relative, resolve } from "path";
import { errorMessage } from "@laber/logging";
import * as v from "valibot";
import { ValidationError } from "../../errors";
import { getBackupsRoot } from "../../config";
import { isWithin } from "../../path-confinement";
import { assertSafeRelativePath } from "../archive";

export type LocalDestinationConfig = Record<string, never>;

const configSchema = v.record(v.string(), v.unknown());

function parseLocalConfig(input: unknown): LocalDestinationConfig {
  if (input === undefined || input === null)
    return {} as LocalDestinationConfig;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError("Destination config must be a JSON object");
  }
  const result = v.safeParse(configSchema, input);
  if (!result.success) {
    throw new ValidationError("Invalid local destination config");
  }
  return {} as LocalDestinationConfig;
}

function localPath(key: string): string {
  const safeKey = assertSafeRelativePath(key, "Backup artifact key");
  const root = getBackupsRoot();
  const target = resolve(root, safeKey);
  if (!isWithin(root, target)) {
    throw new ValidationError(
      `Backup artifact path escapes the local destination root: ${key}`
    );
  }
  return target;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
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
  hasSecret(): boolean {
    return false;
  },
  hasSessionToken(): boolean {
    return false;
  },
  async upload(options: {
    key: string;
    sourcePath: string;
    bytes: number;
  }): Promise<void> {
    const target = localPath(options.key);
    const root = getBackupsRoot();
    ensurePrivateDir(root);
    const targetDir = dirname(target);
    if (isWithin(root, targetDir)) ensurePrivateDir(targetDir);
    const partial = `${target}.partial-${crypto.randomUUID()}`;
    try {
      copyFileSync(options.sourcePath, partial);
      chmodSync(partial, 0o600);
      renameSync(partial, target);
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
    void options.bytes;
  },
  async download(options: {
    key: string;
    destPath: string;
  }): Promise<void> {
    const source = localPath(options.key);
    try {
      statSync(source);
    } catch {
      throw new Error(`Backup artifact not found at ${options.key}`);
    }
    const dir = dirname(options.destPath);
    ensurePrivateDir(dir);
    copyFileSync(source, options.destPath);
    chmodSync(options.destPath, 0o600);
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
  async listKeys(options: { prefix: string }): Promise<string[]> {
    const root = getBackupsRoot();
    const prefix = options.prefix.replace(/^\/+|\/+$/g, "");
    const start = resolve(root, prefix || ".");
    if (!isWithin(root, start)) {
      throw new ValidationError("Destination prefix escapes local root");
    }
    const keys: string[] = [];
    const walk = (dir: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const rel = relative(root, full).split("\\").join("/");
          if (!prefix || rel === prefix || rel.startsWith(`${prefix}/`)) {
            keys.push(rel);
          }
        }
      }
    };
    walk(start);
    return keys;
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
