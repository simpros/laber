import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "fs";
import { open } from "fs/promises";
import { dirname, resolve } from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import { createGzip, gunzipSync } from "zlib";
import { ValidationError } from "../errors";
import { isWithin } from "../path-confinement";

export type BackupFile =
  | { name: string; bytes: Uint8Array; path?: undefined }
  | { name: string; path: string; bytes?: undefined };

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

export async function fingerprintBackupFile(
  file: BackupFile
): Promise<{ bytes: number; sha256: string }> {
  if (file.bytes !== undefined) {
    return {
      bytes: file.bytes.length,
      sha256: await sha256Hex(file.bytes),
    };
  }
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file.path)) {
    const bytesChunk =
      chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    hasher.update(bytesChunk);
    bytes += bytesChunk.length;
  }
  return { bytes, sha256: hasher.digest("hex") };
}

export type ArchiveEntryInput = {
  name: string;
  bytes?: Uint8Array;
  path?: string;
};

const TAR_BLOCK_SIZE = 512;
const textEncoder = new TextEncoder();

function roundUpTarSize(size: number): number {
  return Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
}

function writeOctal(
  buffer: Uint8Array,
  offset: number,
  length: number,
  value: number
): void {
  const max = 8 ** (length - 1) - 1;
  if (value <= max) {
    const text = value.toString(8).padStart(length - 1, "0");
    for (let i = 0; i < length - 1; i++) {
      buffer[offset + i] = text.charCodeAt(i);
    }
    buffer[offset + length - 1] = 0;
    return;
  }
  // GNU base-256 encoding for large sizes (> 8 GiB in a 12-byte field).
  let remaining = BigInt(value);
  buffer[offset] = 0x80;
  for (let i = length - 1; i >= 1; i--) {
    buffer[offset + i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

function buildTarHeader(options: {
  nameBytes: Uint8Array;
  size: number;
  typeflag: string;
  mode?: number;
}): Uint8Array {
  const header = new Uint8Array(TAR_BLOCK_SIZE);
  const nameLength = Math.min(options.nameBytes.length, 100);
  header.set(options.nameBytes.subarray(0, nameLength), 0);
  writeOctal(header, 100, 8, options.mode ?? 0o600);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, options.size);
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(32, 148, 156);
  header[156] = options.typeflag.charCodeAt(0);
  const magic = textEncoder.encode("ustar");
  header.set(magic, 257);
  header[262] = 0;
  header[263] = "0".charCodeAt(0);
  header[264] = "0".charCodeAt(0);
  header.set(textEncoder.encode("root"), 265);
  header.set(textEncoder.encode("root"), 297);
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) checksum += header[i];
  const checksumText = checksum.toString(8).padStart(6, "0");
  for (let i = 0; i < 6; i++) {
    header[148 + i] = checksumText.charCodeAt(i);
  }
  header[154] = 0;
  header[155] = 32;
  return header;
}

async function* tarChunks(
  entries: ArchiveEntryInput[],
  signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
  const zeroBlock = new Uint8Array(TAR_BLOCK_SIZE);
  for (const entry of entries) {
    if (signal?.aborted) throw new Error("Backup aborted");
    const size =
      entry.bytes !== undefined
        ? entry.bytes.length
        : statSync(entry.path!).size;
    const nameBytes = textEncoder.encode(entry.name);
    if (nameBytes.length > 100) {
      const longName = new Uint8Array(nameBytes.length + 1);
      longName.set(nameBytes, 0);
      yield buildTarHeader({
        nameBytes: textEncoder.encode("././@LongLink"),
        size: longName.length,
        typeflag: "L",
        mode: 0o600,
      });
      yield longName;
      const longPad = roundUpTarSize(longName.length) - longName.length;
      if (longPad > 0) yield new Uint8Array(longPad);
    }
    yield buildTarHeader({
      nameBytes,
      size,
      typeflag: "0",
      mode: 0o600,
    });
    if (entry.bytes !== undefined) {
      if (entry.bytes.length > 0) yield entry.bytes;
    } else {
      for await (const chunk of createReadStream(entry.path!)) {
        if (signal?.aborted) throw new Error("Backup aborted");
        const data =
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        yield data;
      }
    }
    const pad = roundUpTarSize(size) - size;
    if (pad > 0) yield new Uint8Array(pad);
  }
  yield zeroBlock;
  yield zeroBlock;
}

export async function writeGzipArchiveToFile(options: {
  entries: ArchiveEntryInput[];
  targetPath: string;
  signal?: AbortSignal;
}): Promise<{ bytes: number; sha256: string }> {
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  const counter = new Transform({
    transform(
      chunk: Buffer,
      _encoding: BufferEncoding,
      callback: (error?: Error | null, data?: Buffer) => void
    ) {
      hasher.update(chunk);
      bytes += chunk.byteLength;
      callback(null, chunk);
    },
  });
  const source = Readable.from(tarChunks(options.entries, options.signal));
  const gzip = createGzip();
  const sink = createWriteStream(options.targetPath, { mode: 0o600 });
  if (options.signal) {
    await pipeline(source, gzip, counter, sink, {
      signal: options.signal,
    });
  } else {
    await pipeline(source, gzip, counter, sink);
  }
  chmodSync(options.targetPath, 0o600);
  return { bytes, sha256: hasher.digest("hex") };
}

function parseTarString(
  header: Uint8Array,
  offset: number,
  length: number
): string {
  let end = offset + length;
  for (let i = offset; i < end; i++) {
    if (header[i] === 0) {
      end = i;
      break;
    }
  }
  return new TextDecoder().decode(header.subarray(offset, end));
}

function parseTarNumber(
  header: Uint8Array,
  offset: number,
  length: number
): number {
  if ((header[offset] & 0x80) !== 0) {
    let value = 0;
    for (let i = 1; i < length; i++) {
      value = value * 256 + header[offset + i];
    }
    return value;
  }
  const raw = parseTarString(header, offset, length).trim();
  if (raw === "") return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePaxSize(data: Uint8Array): number | null {
  const text = new TextDecoder().decode(data);
  let cursor = 0;
  while (cursor < text.length) {
    const space = text.indexOf(" ", cursor);
    if (space === -1) break;
    const recordLength = Number.parseInt(text.slice(cursor, space), 10);
    if (!Number.isFinite(recordLength) || recordLength <= 0) break;
    const record = text.slice(space + 1, cursor + recordLength);
    const trimmed = record.endsWith("\n") ? record.slice(0, -1) : record;
    const equals = trimmed.indexOf("=");
    if (equals !== -1) {
      const key = trimmed.slice(0, equals);
      const value = trimmed.slice(equals + 1);
      if (key === "size") {
        const size = Number.parseInt(value, 10);
        if (Number.isFinite(size)) return size;
      }
    }
    cursor += recordLength;
  }
  return null;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

async function scanTar(
  read: (offset: number, length: number) => Promise<Uint8Array>,
  totalSize: number
): Promise<{ entries: number }> {
  let offset = 0;
  let entries = 0;
  let paxSize: number | null = null;
  while (offset + TAR_BLOCK_SIZE <= totalSize) {
    const header = await read(offset, TAR_BLOCK_SIZE);
    if (header.length < TAR_BLOCK_SIZE || isZeroBlock(header)) break;
    const rawSize = parseTarNumber(header, 124, 12);
    const typeByte = header[156];
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const dataOffset = offset + TAR_BLOCK_SIZE;
    const dataSize = rawSize;

    if (type === "x") {
      if (dataSize > 0 && dataSize <= 1024 * 1024) {
        paxSize = parsePaxSize(await read(dataOffset, dataSize));
      }
      offset = dataOffset + roundUpTarSize(dataSize);
      continue;
    }
    if (type === "g" || type === "L" || type === "K") {
      offset = dataOffset + roundUpTarSize(dataSize);
      continue;
    }

    const size = paxSize ?? rawSize;
    paxSize = null;
    const nameField = parseTarString(header, 0, 100);
    const prefix =
      parseTarString(header, 257, 5) === "ustar"
        ? parseTarString(header, 345, 155)
        : "";
    const name = prefix ? `${prefix}/${nameField}` : nameField;
    const normalized = name.replace(/^(\.\/)+/, "").replace(/^\/+/, "");
    // Directories (including the captured root itself) are not captured files:
    // an empty output directory from Docker is a tar containing only a
    // directory entry, which must not count as captured output.
    if (type !== "5" && normalized !== "" && normalized !== ".")
      entries += 1;
    const nextOffset = dataOffset + roundUpTarSize(size);
    offset = nextOffset > offset ? nextOffset : offset + TAR_BLOCK_SIZE;
  }
  return { entries };
}

function scanTarBytes(bytes: Uint8Array): Promise<{ entries: number }> {
  return scanTar(
    async (offset, length) => bytes.subarray(offset, offset + length),
    bytes.length
  );
}

export async function inspectTarBytes(
  bytes: Uint8Array
): Promise<{ entries: number }> {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return scanTarBytes(new Uint8Array(gunzipSync(bytes)));
  }
  return scanTarBytes(bytes);
}

export async function inspectTarFile(
  path: string
): Promise<{ entries: number }> {
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (stat.size >= 2) {
      const magic = Buffer.alloc(2);
      await handle.read(magic, 0, 2, 0);
      if (magic[0] === 0x1f && magic[1] === 0x8b) {
        const compressed = await Bun.file(path).arrayBuffer();
        return await inspectTarBytes(new Uint8Array(compressed));
      }
    }
    return await scanTar(async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
    }, stat.size);
  } finally {
    await handle.close();
  }
}

export function containerArchiveEntryName(
  containerPath: string,
  prefix = "files"
): string {
  const pathNoLead = assertContainerPath(
    containerPath,
    "Container path"
  ).slice(1);
  return assertSafeRelativePath(
    `${prefix}/${pathNoLead}.tar`,
    "Collected file path"
  );
}

export function volumeArchiveEntryName(volume: string): string {
  return assertSafeRelativePath(
    `volumes/${volume}.tar`,
    "Collected volume path"
  );
}

// Legacy byte-oriented helpers kept for callers/tests that already have the
// raw tar in memory. They store the tar opaquely so metadata is never lost.
export async function filesFromContainerArchive(options: {
  containerPath: string;
  tarBytes: Uint8Array;
  prefix?: string;
}): Promise<BackupFile[]> {
  const containerPath = assertContainerPath(
    options.containerPath,
    "Container path"
  );
  const inspected = await inspectTarBytes(options.tarBytes);
  if (inspected.entries === 0) return [];
  return [
    {
      name: containerArchiveEntryName(
        containerPath,
        options.prefix ?? "files"
      ),
      bytes: options.tarBytes,
    },
  ];
}

export async function filesFromVolumeArchive(options: {
  volume: string;
  tarBytes: Uint8Array;
}): Promise<BackupFile[]> {
  const inspected = await inspectTarBytes(options.tarBytes);
  if (inspected.entries === 0) return [];
  return [
    {
      name: volumeArchiveEntryName(options.volume),
      bytes: options.tarBytes,
    },
  ];
}

export async function sha256File(path: string): Promise<{
  bytes: number;
  sha256: string;
}> {
  const hasher = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    const data =
      chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    hasher.update(data);
    bytes += data.length;
  }
  return { bytes, sha256: hasher.digest("hex") };
}

export async function extractBackupArchive(
  archivePath: string,
  destDir: string
): Promise<void> {
  const root = resolve(destDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const bytes = new Uint8Array(await Bun.file(archivePath).arrayBuffer());
  let archive: Bun.Archive;
  try {
    archive = new Bun.Archive(bytes);
  } catch (error) {
    throw new ValidationError(
      `Backup archive is not a readable tar.gz archive: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const files = await archive.files();
  for (const [rawName, file] of files) {
    if (rawName.endsWith("/")) continue;
    const name = assertSafeRelativePath(rawName, "Archive entry");
    const target = resolve(root, name);
    if (!isWithin(root, target) || target === root) {
      throw new ValidationError(
        `Archive entry escapes the extracted backup directory: ${rawName}`
      );
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const content = new Uint8Array(await file.arrayBuffer());
    writeFileSync(target, content, { mode: 0o600 });
    chmodSync(target, 0o600);
  }
}

export async function rewriteTarRootName(options: {
  sourcePath: string;
  destPath: string;
  fromRoot: string;
  toRoot: string;
}): Promise<void> {
  if (options.fromRoot === options.toRoot) {
    copyFileSync(options.sourcePath, options.destPath);
    chmodSync(options.destPath, 0o600);
    return;
  }
  const bytes = new Uint8Array(readFileSync(options.sourcePath));
  let offset = 0;
  const fromPrefix = `${options.fromRoot}`;
  const encoder = new TextEncoder();
  while (offset + TAR_BLOCK_SIZE <= bytes.length) {
    const header = bytes.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (isZeroBlock(header)) break;
    const name = parseTarString(header, 0, 100);
    const type = String.fromCharCode(header[156] || 48);
    if (
      (type === "0" || type === "5") &&
      (name === fromPrefix || name.startsWith(`${fromPrefix}/`))
    ) {
      const newName = `${options.toRoot}${name.slice(fromPrefix.length)}`;
      const encoded = encoder.encode(newName);
      if (encoded.length > 100) {
        throw new ValidationError(
          `Restored path is too long for the archive entry: ${newName}`
        );
      }
      header.fill(0, 0, 100);
      header.set(encoded, 0);
      header.fill(32, 148, 156);
      let checksum = 0;
      for (let i = 0; i < TAR_BLOCK_SIZE; i++) checksum += header[i]!;
      const checksumText = checksum.toString(8).padStart(6, "0");
      for (let i = 0; i < 6; i++) {
        header[148 + i] = checksumText.charCodeAt(i);
      }
      header[154] = 0;
      header[155] = 32;
    }
    const size = parseTarNumber(header, 124, 12);
    const dataBlocks =
      type === "0" || type === "7" ? roundUpTarSize(size) : 0;
    offset += TAR_BLOCK_SIZE + dataBlocks;
  }
  writeFileSync(options.destPath, bytes, { mode: 0o600 });
  chmodSync(options.destPath, 0o600);
}
