import {
  chmodSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  statSync,
} from "fs";
import { copyFile, open } from "fs/promises";
import { dirname, resolve } from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import { createGunzip, createGzip, gunzipSync } from "zlib";
import { InputError } from "../../libs/errors";
import { isWithin } from "../../libs/path-confinement";
import { ensurePrivateDir } from "./fs";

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
    throw new InputError(`${label} must be a relative path`);
  }
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new InputError(
        `${label} contains an invalid path segment: "${raw}"`
      );
    }
  }
  return segments.join("/");
}

export function isValidContainerPath(raw: string): boolean {
  if (
    !raw.startsWith("/") ||
    raw === "/" ||
    raw.includes("\0") ||
    raw.includes("\\")
  ) {
    return false;
  }
  return raw
    .split("/")
    .slice(1)
    .every(
      (segment) => segment !== "" && segment !== "." && segment !== ".."
    );
}

export function assertContainerPath(raw: string, label: string): string {
  if (!raw.startsWith("/")) {
    throw new InputError(`${label} must be an absolute container path`);
  }
  if (raw === "/" || raw.includes("\0") || raw.includes("\\")) {
    throw new InputError(`${label} is not a valid container path`);
  }
  const segments = raw.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new InputError(
        `${label} contains an invalid path segment: "${raw}"`
      );
    }
  }
  return `/${segments.join("/")}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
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
  return sha256File(file.path);
}

export type ArchiveEntryInput = {
  name: string;
  bytes?: Uint8Array;
  path?: string;
  linkTarget?: string;
  mode?: number;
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
  linkBytes?: Uint8Array;
}): Uint8Array {
  const header = new Uint8Array(TAR_BLOCK_SIZE);
  const nameLength = Math.min(options.nameBytes.length, 100);
  header.set(options.nameBytes.subarray(0, nameLength), 0);
  writeOctal(header, 100, 8, options.mode ?? 0o600);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, options.size);
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header[156] = options.typeflag.charCodeAt(0);
  if (options.linkBytes) {
    header.set(options.linkBytes.subarray(0, 100), 157);
  }
  const magic = textEncoder.encode("ustar");
  header.set(magic, 257);
  header[262] = 0;
  header[263] = "0".charCodeAt(0);
  header[264] = "0".charCodeAt(0);
  header.set(textEncoder.encode("root"), 265);
  header.set(textEncoder.encode("root"), 297);
  updateTarChecksum(header);
  return header;
}

// GNU long-name records carry names and link targets over the 100-byte field.
function* longFieldChunks(
  bytes: Uint8Array,
  typeflag: "L" | "K"
): Generator<Uint8Array> {
  if (bytes.length <= 100) return;
  const size = bytes.length + 1;
  yield buildTarHeader({
    nameBytes: textEncoder.encode("././@LongLink"),
    size,
    typeflag,
    mode: 0o600,
  });
  const padded = new Uint8Array(roundUpTarSize(size));
  padded.set(bytes, 0);
  yield padded;
}

export async function* tarChunks(
  entries: Iterable<ArchiveEntryInput>,
  signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
  const zeroBlock = new Uint8Array(TAR_BLOCK_SIZE);
  for (const entry of entries) {
    if (signal?.aborted) throw new Error("Backup aborted");
    const nameBytes = textEncoder.encode(entry.name);
    if (entry.linkTarget !== undefined) {
      const linkBytes = textEncoder.encode(entry.linkTarget);
      yield* longFieldChunks(linkBytes, "K");
      yield* longFieldChunks(nameBytes, "L");
      yield buildTarHeader({
        nameBytes,
        size: 0,
        typeflag: "2",
        mode: 0o777,
        linkBytes,
      });
      continue;
    }
    const size =
      entry.bytes !== undefined
        ? entry.bytes.length
        : statSync(entry.path!).size;
    yield* longFieldChunks(nameBytes, "L");
    yield buildTarHeader({
      nameBytes,
      size,
      typeflag: "0",
      mode: entry.mode ?? 0o600,
    });
    if (entry.bytes !== undefined) {
      if (entry.bytes.length > 0) yield entry.bytes;
    } else {
      let written = 0;
      for await (const chunk of createReadStream(entry.path!)) {
        if (signal?.aborted) throw new Error("Backup aborted");
        const data =
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        written += data.length;
        // A size that disagrees with the header corrupts every later entry.
        if (written > size) break;
        yield data;
      }
      if (written !== size) {
        throw new Error(`File changed while archiving: ${entry.name}`);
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
      paxSize = null;
      if (dataSize > 0 && dataSize <= 1024 * 1024) {
        const records = parsePaxRecords(await read(dataOffset, dataSize));
        for (const record of records ?? []) {
          if (record.key !== "size") continue;
          const value = new TextDecoder().decode(record.value);
          if (!/^[0-9]+$/.test(value)) continue;
          const size = Number.parseInt(value, 10);
          if (Number.isSafeInteger(size)) paxSize = size;
        }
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

class TarStreamCursor {
  private iterator: AsyncIterator<Uint8Array>;
  private chunk: Uint8Array | null = null;
  private offset = 0;

  constructor(stream: AsyncIterable<Uint8Array>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async nextChunk(): Promise<boolean> {
    for (;;) {
      const { value, done } = await this.iterator.next();
      if (done) {
        this.chunk = null;
        this.offset = 0;
        return false;
      }
      const data =
        value instanceof Uint8Array
          ? value
          : new Uint8Array(value as ArrayBufferLike);
      if (data.length > 0) {
        this.chunk = data;
        this.offset = 0;
        return true;
      }
    }
  }

  async readExact(length: number): Promise<Uint8Array | null> {
    if (length === 0) return new Uint8Array(0);
    const out = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      if (!this.chunk || this.offset >= this.chunk.length) {
        if (!(await this.nextChunk())) {
          if (filled === 0) return null;
          throw new Error("Unexpected end of tar archive");
        }
      }
      const chunk = this.chunk!;
      const available = chunk.length - this.offset;
      const take = Math.min(available, length - filled);
      out.set(chunk.subarray(this.offset, this.offset + take), filled);
      this.offset += take;
      filled += take;
    }
    return out;
  }

  async copy(
    length: number,
    sink: (chunk: Uint8Array) => Promise<void> | void
  ): Promise<number> {
    let remaining = length;
    while (remaining > 0) {
      if (!this.chunk || this.offset >= this.chunk.length) {
        if (!(await this.nextChunk())) break;
      }
      const chunk = this.chunk!;
      const available = chunk.length - this.offset;
      const take = Math.min(available, remaining);
      await sink(chunk.subarray(this.offset, this.offset + take));
      this.offset += take;
      remaining -= take;
    }
    return length - remaining;
  }

  async skip(length: number): Promise<void> {
    await this.copy(length, () => {});
  }

  async drain(
    sink: (chunk: Uint8Array) => Promise<void> | void = () => {}
  ): Promise<void> {
    if (this.chunk && this.offset < this.chunk.length) {
      const rest = this.chunk.subarray(this.offset);
      this.offset = this.chunk.length;
      if (rest.length > 0) await sink(rest);
    }
    while (await this.nextChunk()) {
      const data = this.chunk!;
      this.offset = data.length;
      await sink(data);
    }
  }

  async close(): Promise<void> {
    try {
      await this.iterator.return?.();
    } catch {
      // Closing the source after a parse error is best-effort.
    }
  }
}

const MAX_TAR_EXTENSION_BYTES = 1024 * 1024;

function tarHeaderPath(header: Uint8Array): string {
  const nameField = parseTarString(header, 0, 100);
  const prefix =
    parseTarString(header, 257, 5) === "ustar"
      ? parseTarString(header, 345, 155)
      : "";
  return prefix ? `${prefix}/${nameField}` : nameField;
}

function decodePaxText(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

async function readTarExtension(
  cursor: TarStreamCursor,
  size: number
): Promise<Uint8Array> {
  if (size > MAX_TAR_EXTENSION_BYTES) {
    throw new InputError("Backup archive has an oversized tar header");
  }
  const data = size > 0 ? await cursor.readExact(size) : new Uint8Array(0);
  if (data === null) throw new Error("Unexpected end of tar archive");
  await cursor.skip(roundUpTarSize(size) - size);
  return data;
}

async function extractTarStream(
  cursor: TarStreamCursor,
  root: string
): Promise<void> {
  let paxPath: string | null = null;
  let paxSize: number | null = null;
  let gnuLongName: string | null = null;

  for (;;) {
    const header = await cursor.readExact(TAR_BLOCK_SIZE);
    if (header === null) break;
    if (isZeroBlock(header)) {
      await cursor.drain();
      break;
    }
    const rawSize = parseTarNumber(header, 124, 12);
    const typeByte = header[156];
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const dataSize = rawSize;

    if (type === "x" || type === "g" || type === "L" || type === "K") {
      const data = await readTarExtension(cursor, dataSize);
      if (type === "x") {
        const records = parsePaxRecords(data);
        if (records) {
          for (const record of records) {
            if (record.key === "path") {
              paxPath = decodePaxText(record.value);
            } else if (record.key === "size") {
              const value = decodePaxText(record.value);
              if (/^[0-9]+$/.test(value)) {
                const size = Number.parseInt(value, 10);
                if (Number.isSafeInteger(size)) paxSize = size;
              }
            }
          }
        }
      } else if (type === "L") {
        const nul = data.indexOf(0);
        const end = nul === -1 ? data.length : nul;
        gnuLongName = decodePaxText(data.subarray(0, end));
      }
      continue;
    }

    const size = paxSize ?? rawSize;
    const entryName = paxPath ?? gnuLongName ?? tarHeaderPath(header);
    paxPath = null;
    paxSize = null;
    gnuLongName = null;
    const paddedSize = roundUpTarSize(size);

    if (type !== "0" && type !== "\0" && type !== "7") {
      await cursor.skip(paddedSize);
      continue;
    }
    if (entryName.endsWith("/")) {
      await cursor.skip(paddedSize);
      continue;
    }
    const name = assertSafeRelativePath(
      entryName.replace(/^(\.\/)+/, ""),
      "Archive entry"
    );
    const target = resolve(root, name);
    if (!isWithin(root, target) || target === root) {
      throw new InputError(
        `Archive entry escapes the extracted backup directory: ${entryName}`
      );
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const handle = await open(target, "w", 0o600);
    try {
      const copied = await cursor.copy(size, async (chunk) => {
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(
            chunk,
            offset,
            chunk.length - offset
          );
          offset += bytesWritten;
        }
      });
      if (copied !== size)
        throw new Error("Unexpected end of tar archive");
    } finally {
      await handle.close();
    }
    await cursor.skip(paddedSize - size);
    chmodSync(target, 0o600);
  }
}

export async function extractBackupArchive(
  archivePath: string,
  destDir: string
): Promise<void> {
  const root = resolve(destDir);
  ensurePrivateDir(root);
  const source = createReadStream(archivePath);
  const gunzip = createGunzip();
  const pumping = pipeline(source, gunzip);
  const cursor = new TarStreamCursor(gunzip);
  try {
    await extractTarStream(cursor, root);
    await pumping;
  } catch (error) {
    source.destroy();
    gunzip.destroy();
    await pumping.catch(() => {});
    if (error instanceof InputError) throw error;
    throw new InputError(
      `Backup archive is not a readable tar.gz archive: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    await cursor.close();
  }
}

type PaxRecord = { key: string; value: Uint8Array };

type ParsedPaxHeader = {
  data: Uint8Array;
  changed: boolean;
  hasPath: boolean;
  hasLinkpath: boolean;
  size: number | null;
};

type PendingExtension = {
  kind: "pax" | "gnuL" | "gnuK";
  header: Uint8Array;
  data: Uint8Array;
  changed: boolean;
  hasPath?: boolean;
  hasLinkpath?: boolean;
};

function rewriteRootPath(
  path: string,
  fromRoot: string,
  toRoot: string
): string {
  if (path === fromRoot) return toRoot;
  if (path.startsWith(`${fromRoot}/`)) {
    return `${toRoot}${path.slice(fromRoot.length)}`;
  }
  const dotFrom = `./${fromRoot}`;
  if (path === dotFrom) return `./${toRoot}`;
  if (path.startsWith(`${dotFrom}/`)) {
    return `./${toRoot}${path.slice(dotFrom.length)}`;
  }
  return path;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function parsePaxRecords(data: Uint8Array): PaxRecord[] | null {
  const decoder = new TextDecoder();
  const records: PaxRecord[] = [];
  let cursor = 0;
  while (cursor < data.length) {
    let space = cursor;
    while (space < data.length && data[space] !== 0x20) space++;
    if (space >= data.length) return null;
    const lengthText = decoder.decode(data.subarray(cursor, space));
    if (!/^[0-9]+$/.test(lengthText)) return null;
    const length = Number.parseInt(lengthText, 10);
    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      cursor + length > data.length
    ) {
      return null;
    }
    const bodyStart = space + 1;
    const recordEnd = cursor + length;
    let valueEnd = recordEnd;
    if (valueEnd > bodyStart && data[valueEnd - 1] === 0x0a) valueEnd--;
    const body = data.subarray(bodyStart, valueEnd);
    let equals = -1;
    for (let i = 0; i < body.length; i++) {
      if (body[i] === 0x3d) {
        equals = i;
        break;
      }
    }
    if (equals === -1) return null;
    records.push({
      key: decoder.decode(body.subarray(0, equals)),
      value: body.subarray(equals + 1),
    });
    cursor = recordEnd;
  }
  return records;
}

function serializePaxRecord(key: string, value: Uint8Array): Uint8Array {
  const keyBytes = textEncoder.encode(key);
  const body = new Uint8Array(keyBytes.length + 1 + value.length);
  body.set(keyBytes, 0);
  body[keyBytes.length] = 0x3d;
  body.set(value, keyBytes.length + 1);
  let total = body.length + 2;
  for (;;) {
    const next = String(total).length + body.length + 2;
    if (next === total) break;
    total = next;
  }
  const prefix = textEncoder.encode(`${total} `);
  const out = new Uint8Array(prefix.length + body.length + 1);
  out.set(prefix, 0);
  out.set(body, prefix.length);
  out[out.length - 1] = 0x0a;
  return out;
}

function rewritePaxData(
  data: Uint8Array,
  fromRoot: string,
  toRoot: string
): ParsedPaxHeader {
  const records = parsePaxRecords(data);
  if (!records) {
    return {
      data,
      changed: false,
      hasPath: false,
      hasLinkpath: false,
      size: null,
    };
  }
  const decoder = new TextDecoder();
  let changed = false;
  let hasPath = false;
  let hasLinkpath = false;
  let size: number | null = null;
  const chunks: Uint8Array[] = [];
  for (const record of records) {
    let value = record.value;
    if (record.key === "path" || record.key === "linkpath") {
      if (record.key === "path") hasPath = true;
      else hasLinkpath = true;
      const decoded = decoder.decode(record.value);
      const rewritten = rewriteRootPath(decoded, fromRoot, toRoot);
      if (rewritten !== decoded) {
        value = textEncoder.encode(rewritten);
        changed = true;
      }
    } else if (record.key === "size") {
      const decoded = decoder.decode(record.value);
      if (/^[0-9]+$/.test(decoded)) {
        const parsed = Number.parseInt(decoded, 10);
        if (Number.isSafeInteger(parsed)) size = parsed;
      }
    }
    chunks.push(serializePaxRecord(record.key, value));
  }
  return {
    data: changed ? concatBytes(chunks) : data,
    changed,
    hasPath,
    hasLinkpath,
    size,
  };
}

function rewriteGnuLongData(
  data: Uint8Array,
  fromRoot: string,
  toRoot: string
): { data: Uint8Array; changed: boolean } {
  const nul = data.indexOf(0);
  const end = nul === -1 ? data.length : nul;
  const decoded = new TextDecoder().decode(data.subarray(0, end));
  const rewritten = rewriteRootPath(decoded, fromRoot, toRoot);
  if (rewritten === decoded) return { data, changed: false };
  const encoded = textEncoder.encode(rewritten);
  const out = new Uint8Array(encoded.length + 1);
  out.set(encoded, 0);
  out[encoded.length] = 0;
  return { data: out, changed: true };
}

function updateTarChecksum(header: Uint8Array): void {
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

function setUstarSplit(header: Uint8Array, encoded: Uint8Array): boolean {
  for (let i = encoded.length - 1; i > 0; i--) {
    if (encoded[i] !== 0x2f) continue;
    const nameLength = encoded.length - (i + 1);
    if (nameLength === 0 || nameLength > 100 || i > 155) continue;
    header.fill(0, 0, 100);
    header.set(encoded.subarray(i + 1), 0);
    header.fill(0, 345, 500);
    header.set(encoded.subarray(0, i), 345);
    header.set(textEncoder.encode("ustar"), 257);
    header[262] = 0;
    header[263] = "0".charCodeAt(0);
    header[264] = "0".charCodeAt(0);
    return true;
  }
  return false;
}

function addPaxRecord(
  pending: PendingExtension[],
  key: string,
  value: Uint8Array
): void {
  const record = serializePaxRecord(key, value);
  for (let i = pending.length - 1; i >= 0; i--) {
    const extension = pending[i]!;
    if (extension.kind !== "pax") continue;
    extension.data = concatBytes([extension.data, record]);
    extension.changed = true;
    if (key === "path") extension.hasPath = true;
    if (key === "linkpath") extension.hasLinkpath = true;
    return;
  }
  const data = record;
  pending.push({
    kind: "pax",
    header: buildTarHeader({
      nameBytes: textEncoder.encode("PaxHeaders/path"),
      size: data.length,
      typeflag: "x",
      mode: 0o644,
    }),
    data,
    changed: true,
    hasPath: key === "path",
    hasLinkpath: key === "linkpath",
  });
}

async function writeAll(
  handle: { write: (data: Uint8Array) => Promise<unknown> },
  bytes: Uint8Array
): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const result = (await handle.write(bytes.subarray(offset))) as {
      bytesWritten: number;
    };
    offset += result.bytesWritten;
  }
}

async function writeTarExtension(
  write: (bytes: Uint8Array) => Promise<void>,
  extension: PendingExtension
): Promise<void> {
  if (extension.changed) {
    writeOctal(extension.header, 124, 12, extension.data.length);
    updateTarChecksum(extension.header);
  }
  await write(extension.header);
  if (extension.data.length > 0) await write(extension.data);
  const pad =
    roundUpTarSize(extension.data.length) - extension.data.length;
  if (pad > 0) await write(new Uint8Array(pad));
}

export async function rewriteTarRootName(options: {
  sourcePath: string;
  destPath: string;
  fromRoot: string;
  toRoot: string;
}): Promise<void> {
  if (options.fromRoot === options.toRoot) {
    await copyFile(options.sourcePath, options.destPath);
    chmodSync(options.destPath, 0o600);
    return;
  }
  const source = createReadStream(options.sourcePath);
  const cursor = new TarStreamCursor(source);
  const pending: PendingExtension[] = [];
  let paxSize: number | null = null;
  const handle = await open(options.destPath, "w", 0o600);
  const write = (bytes: Uint8Array) => writeAll(handle, bytes);
  try {
    for (;;) {
      const rawHeader = await cursor.readExact(TAR_BLOCK_SIZE);
      if (rawHeader === null) break;
      if (isZeroBlock(rawHeader)) {
        await write(rawHeader);
        await cursor.drain(write);
        break;
      }
      const header = new Uint8Array(rawHeader);
      const rawSize = parseTarNumber(header, 124, 12);
      const typeByte = header[156];
      const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);

      if (type === "x" || type === "L" || type === "K" || type === "g") {
        const data = await readTarExtension(cursor, rawSize);
        if (type === "x") {
          const parsed = rewritePaxData(
            data,
            options.fromRoot,
            options.toRoot
          );
          paxSize = parsed.size;
          pending.push({
            kind: "pax",
            header,
            data: parsed.data,
            changed: parsed.changed,
            hasPath: parsed.hasPath,
            hasLinkpath: parsed.hasLinkpath,
          });
          continue;
        }
        if (type === "L" || type === "K") {
          const rewritten = rewriteGnuLongData(
            data,
            options.fromRoot,
            options.toRoot
          );
          pending.push({
            kind: type === "L" ? "gnuL" : "gnuK",
            header,
            data: rewritten.data,
            changed: rewritten.changed,
          });
          continue;
        }
        const parsed = rewritePaxData(
          data,
          options.fromRoot,
          options.toRoot
        );
        await writeTarExtension(write, {
          kind: "pax",
          header,
          data: parsed.data,
          changed: parsed.changed,
        });
        continue;
      }

      const size = paxSize ?? rawSize;
      paxSize = null;
      const paddedSize = roundUpTarSize(size);
      let headerChanged = false;
      const magic = parseTarString(header, 257, 5);
      const prefix =
        magic === "ustar" ? parseTarString(header, 345, 155) : "";
      const nameField = parseTarString(header, 0, 100);
      const oldPath = prefix ? `${prefix}/${nameField}` : nameField;
      const newPath = rewriteRootPath(
        oldPath,
        options.fromRoot,
        options.toRoot
      );
      const hasPaxPath = pending.some(
        (extension) => extension.kind === "pax" && extension.hasPath
      );
      const hasGnuLongName = pending.some(
        (extension) => extension.kind === "gnuL"
      );
      if (newPath !== oldPath) {
        const encoded = textEncoder.encode(newPath);
        if (encoded.length <= 100) {
          header.fill(0, 0, 100);
          header.set(encoded, 0);
          if (prefix) header.fill(0, 345, 500);
        } else if (!setUstarSplit(header, encoded)) {
          header.fill(0, 0, 100);
          header.set(encoded.subarray(0, 100), 0);
          if (prefix) header.fill(0, 345, 500);
          if (!hasPaxPath && !hasGnuLongName) {
            addPaxRecord(pending, "path", encoded);
          }
        }
        headerChanged = true;
      }

      const oldLink = parseTarString(header, 157, 100);
      const newLink = rewriteRootPath(
        oldLink,
        options.fromRoot,
        options.toRoot
      );
      const hasPaxLinkpath = pending.some(
        (extension) => extension.kind === "pax" && extension.hasLinkpath
      );
      const hasGnuLongLink = pending.some(
        (extension) => extension.kind === "gnuK"
      );
      if (newLink !== oldLink) {
        const encodedLink = textEncoder.encode(newLink);
        header.fill(0, 157, 257);
        if (encodedLink.length <= 100) {
          header.set(encodedLink, 157);
        } else {
          header.set(encodedLink.subarray(0, 100), 157);
          if (!hasPaxLinkpath && !hasGnuLongLink) {
            addPaxRecord(pending, "linkpath", encodedLink);
          }
        }
        headerChanged = true;
      }
      if (headerChanged) updateTarChecksum(header);

      for (const extension of pending) {
        await writeTarExtension(write, extension);
      }
      pending.length = 0;
      await write(header);
      await cursor.copy(paddedSize, write);
    }
    for (const extension of pending) {
      await writeTarExtension(write, extension);
    }
    pending.length = 0;
  } finally {
    await handle.close();
    await cursor.close();
  }
  chmodSync(options.destPath, 0o600);
}
