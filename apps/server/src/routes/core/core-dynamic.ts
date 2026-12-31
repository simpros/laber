import type { Stats } from "fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "fs/promises";
import { join } from "path";
import { HTTPError } from "elysia";
import { errorMessage } from "@laber/logging";
import { parse } from "yaml";
import { getCoreDynamicDir } from "../../libs/core-identity";
import {
  ActionFailedError,
  NotFoundError,
  InputError,
} from "../../libs/errors";

export const MAX_DYNAMIC_FILE_BYTES = 256 * 1024;
const MAX_NAME_BYTES = 255;
const DEFAULT_MODE = 0o644;

export type CoreDynamicFile = {
  name: string;
  size: number;
  updatedAt: string;
};

export type CoreDynamicFileContent = CoreDynamicFile & { content: string };

export function nameProblem(name: string): string | null {
  if (name.trim() === "") return "File name is required";
  // The router leaves %2F undecoded, so an encoded separator arrives literally.
  if (/[/\\]|%2f|%5c/i.test(name)) {
    return "File name must not contain path separators";
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return "File name must not contain control characters";
  }
  if (name.startsWith(".")) return "File name must not start with a dot";
  if (name.includes("..")) return 'File name must not contain ".."';
  if (!/\.ya?ml$/.test(name)) return "File name must end in .yml or .yaml";
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) {
    return "File name is too long";
  }
  return null;
}

function assertName(name: string): void {
  const problem = nameProblem(name);
  if (problem) throw new InputError(problem);
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

// The host directory is often root-owned, so filesystem errors must reach the
// operator with their cause instead of a bare 500.
async function withDynamicDir<T>(
  run: (dir: string) => Promise<T>
): Promise<T> {
  const dir = getCoreDynamicDir();
  try {
    await mkdir(dir, { recursive: true });
    return await run(dir);
  } catch (e) {
    if (e instanceof HTTPError) throw e;
    throw new ActionFailedError(
      `Cannot access the dynamic configuration directory "${dir}": ${errorMessage(e)}`
    );
  }
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return null;
    throw e;
  }
}

async function regularFileOrNull(
  dir: string,
  name: string
): Promise<Stats | null> {
  const stats = await lstatOrNull(join(dir, name));
  if (stats && !stats.isFile()) {
    throw new InputError(`"${name}" is not a regular file`);
  }
  return stats;
}

async function requireRegularFile(
  dir: string,
  name: string
): Promise<Stats> {
  const stats = await regularFileOrNull(dir, name);
  if (!stats) throw new NotFoundError(`File "${name}" not found`);
  return stats;
}

function toEntry(name: string, stats: Stats): CoreDynamicFile {
  return {
    name,
    size: stats.size,
    updatedAt: stats.mtime.toISOString(),
  };
}

function assertContent(content: string): void {
  if (Buffer.byteLength(content) > MAX_DYNAMIC_FILE_BYTES) {
    throw new InputError(
      `File content exceeds the ${MAX_DYNAMIC_FILE_BYTES / 1024} KiB limit`
    );
  }
  try {
    parse(content, { logLevel: "error" });
  } catch (e) {
    throw new InputError(`Invalid YAML: ${errorMessage(e).trim()}`);
  }
}

export async function listCoreDynamicFiles(): Promise<CoreDynamicFile[]> {
  return withDynamicDir(async (dir) => {
    const names = (await readdir(dir))
      .filter((name) => nameProblem(name) === null)
      .sort();
    const entries = await Promise.all(
      names.map(async (name) => {
        const stats = await lstatOrNull(join(dir, name));
        return stats?.isFile() ? [toEntry(name, stats)] : [];
      })
    );
    return entries.flat();
  });
}

export async function readCoreDynamicFile(
  name: string
): Promise<CoreDynamicFileContent> {
  assertName(name);
  return withDynamicDir(async (dir) => {
    const stats = await requireRegularFile(dir, name);
    const content = await readFile(join(dir, name), "utf-8");
    return { ...toEntry(name, stats), content };
  });
}

export async function writeCoreDynamicFile(
  name: string,
  content: string
): Promise<CoreDynamicFile> {
  assertName(name);
  assertContent(content);
  return withDynamicDir(async (dir) => {
    const existing = await regularFileOrNull(dir, name);
    const mode = existing ? existing.mode & 0o7777 : DEFAULT_MODE;
    // Traefik only loads .toml/.yml/.yaml, so it ignores the temp file.
    const temp = join(dir, `.laber-${crypto.randomUUID()}.tmp`);
    try {
      await writeFile(temp, content, { flag: "wx", mode: 0o600 });
      // chmod is not subject to the umask, unlike the creation mode.
      await chmod(temp, mode);
      await rename(temp, join(dir, name));
    } catch (e) {
      await rm(temp, { force: true });
      throw e;
    }
    return toEntry(name, await requireRegularFile(dir, name));
  });
}

export async function removeCoreDynamicFile(name: string): Promise<void> {
  assertName(name);
  await withDynamicDir(async (dir) => {
    await requireRegularFile(dir, name);
    await unlink(join(dir, name));
  });
}
