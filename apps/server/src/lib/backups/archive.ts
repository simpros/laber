import { posix } from "path";
import { ValidationError } from "../errors";

export type BackupFile = { name: string; bytes: Uint8Array };

export function assertSafeRelativePath(
  raw: string,
  label: string
): string {
  if (
    typeof raw !== "string" ||
    raw === "" ||
    raw.includes("\\") ||
    raw.includes("\0") ||
    raw.startsWith("/")
  ) {
    throw new ValidationError(`${label} must be a relative path`);
  }
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new ValidationError(
        `${label} contains an invalid path segment: "${raw}"`
      );
    }
  }
  return segments.join("/");
}

export function assertContainerPath(raw: string, label: string): string {
  if (!raw.startsWith("/")) {
    throw new ValidationError(
      `${label} must be an absolute container path`
    );
  }
  if (raw === "/" || raw.includes("\0") || raw.includes("\\")) {
    throw new ValidationError(`${label} is not a valid container path`);
  }
  const segments = raw.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new ValidationError(
        `${label} contains an invalid path segment: "${raw}"`
      );
    }
  }
  return `/${segments.join("/")}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export async function buildGzipArchive(
  files: Record<string, string | Uint8Array>
): Promise<Uint8Array> {
  const archive = new Bun.Archive(files, { compress: "gzip" });
  return new Uint8Array(await archive.bytes());
}

export async function readArchiveFiles(
  bytes: Uint8Array
): Promise<Map<string, Uint8Array>> {
  const archive = new Bun.Archive(bytes);
  const entries = await archive.files();
  const out = new Map<string, Uint8Array>();
  for (const [rawName, blob] of entries) {
    const name = rawName.replace(/^\.\//, "").replace(/^\/+/, "");
    if (name === "" || name === "." || name.endsWith("/")) continue;
    const safe = assertSafeRelativePath(name, "Archive entry");
    out.set(safe, new Uint8Array(await blob.arrayBuffer()));
  }
  return out;
}

function stripArchiveName(rawName: string): string {
  return rawName.replace(/^\.\//, "").replace(/^\/+/, "");
}

export async function filesFromContainerArchive(options: {
  containerPath: string;
  tarBytes: Uint8Array;
  prefix?: string;
}): Promise<BackupFile[]> {
  const containerPath = assertContainerPath(
    options.containerPath,
    "Container path"
  );
  const prefix = options.prefix ?? "files";
  const pathNoLead = containerPath.slice(1);
  const base = posix.basename(containerPath);
  const entries = await readArchiveFiles(options.tarBytes);
  const files: BackupFile[] = [];
  for (const [rawName, bytes] of entries) {
    const entry = stripArchiveName(rawName);
    let relative: string;
    if (entry === base) {
      relative = pathNoLead;
    } else if (entry.startsWith(`${base}/`)) {
      const inner = entry.slice(base.length + 1);
      relative = inner ? `${pathNoLead}/${inner}` : pathNoLead;
    } else {
      relative = `${pathNoLead}/${entry}`;
    }
    const name = assertSafeRelativePath(
      `${prefix}/${relative}`,
      "Collected file path"
    );
    files.push({ name, bytes });
  }
  return files;
}

export async function filesFromVolumeArchive(options: {
  volume: string;
  tarBytes: Uint8Array;
}): Promise<BackupFile[]> {
  const entries = await readArchiveFiles(options.tarBytes);
  const files: BackupFile[] = [];
  for (const [rawName, bytes] of entries) {
    const entry = stripArchiveName(rawName);
    if (entry === "" || entry === ".") continue;
    const name = assertSafeRelativePath(
      `volumes/${options.volume}/${entry}`,
      "Collected volume path"
    );
    files.push({ name, bytes });
  }
  return files;
}
