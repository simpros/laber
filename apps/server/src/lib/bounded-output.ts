export const MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024;
const HEAD_BYTES = 32 * 1024;
const TAIL_BYTES = 32 * 1024;
const MARKER_PATTERN = /\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/;

function marker(omitted: number): string {
  return `\n[... ${omitted} bytes omitted ...]\n`;
}

export function boundOutputText(
  text: string,
  maxBytes = MAX_CAPTURED_OUTPUT_BYTES
): string {
  if (MARKER_PATTERN.test(text)) return text;
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  const head = Math.floor(maxBytes / 2);
  const tail = maxBytes - head;
  const omitted = bytes.length - head - tail;
  return Buffer.concat([
    bytes.subarray(0, head),
    Buffer.from(marker(omitted)),
    bytes.subarray(bytes.length - tail),
  ]).toString("utf8");
}

export class BoundedOutput {
  private readonly headChunks: Buffer[] = [];
  private headBytes = 0;
  private readonly tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;

  constructor(
    private readonly headLimit = HEAD_BYTES,
    private readonly tailLimit = TAIL_BYTES
  ) {}

  push(chunk: Uint8Array): void {
    let bytes = Buffer.from(chunk);
    this.totalBytes += bytes.length;
    if (this.headBytes < this.headLimit && bytes.length > 0) {
      const take = Math.min(bytes.length, this.headLimit - this.headBytes);
      this.headChunks.push(bytes.subarray(0, take));
      this.headBytes += take;
      bytes = bytes.subarray(take);
    }
    if (bytes.length === 0) return;
    this.tailChunks.push(bytes);
    this.tailBytes += bytes.length;
    while (this.tailBytes > this.tailLimit && this.tailChunks.length > 0) {
      const excess = this.tailBytes - this.tailLimit;
      const first = this.tailChunks[0]!;
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  toString(): string {
    const head = Buffer.concat(this.headChunks);
    const tail = Buffer.concat(this.tailChunks);
    const kept = head.length + tail.length;
    if (this.totalBytes <= kept) {
      return Buffer.concat([head, tail]).toString("utf8");
    }
    const omitted = this.totalBytes - kept;
    return Buffer.concat([
      head,
      Buffer.from(marker(omitted)),
      tail,
    ]).toString("utf8");
  }
}
