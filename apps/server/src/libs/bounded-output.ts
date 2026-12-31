export const MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024;
const HEAD_BYTES = 32 * 1024;
const TAIL_BYTES = 32 * 1024;

function marker(omitted: number): string {
  return `\n[... ${omitted} bytes omitted ...]\n`;
}

export function boundOutputText(
  text: string,
  maxBytes = MAX_CAPTURED_OUTPUT_BYTES
): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  const headLimit = Math.floor(maxBytes / 2);
  const tailLimit = maxBytes - headLimit;
  let trim = 0;
  for (;;) {
    const keptTarget = Math.max(0, maxBytes - trim);
    const headLen = Math.min(headLimit, keptTarget);
    const tailLen = Math.min(tailLimit, keptTarget - headLen);
    const omitted = bytes.length - headLen - tailLen;
    const markerBuffer = Buffer.from(marker(omitted));
    const overflow = headLen + tailLen + markerBuffer.length - maxBytes;
    if (overflow <= 0) {
      return Buffer.concat([
        bytes.subarray(0, headLen),
        markerBuffer,
        bytes.subarray(bytes.length - tailLen),
      ]).toString("utf8");
    }
    if (keptTarget === 0) {
      return markerBuffer.subarray(0, maxBytes).toString("utf8");
    }
    trim += overflow;
  }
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
    const maxBytes = this.headLimit + this.tailLimit;
    let trim = 0;
    for (;;) {
      const keptTarget = Math.max(0, maxBytes - trim);
      const headLen = Math.min(head.length, keptTarget);
      const tailLen = Math.min(tail.length, keptTarget - headLen);
      const omitted = this.totalBytes - headLen - tailLen;
      const markerBuffer = Buffer.from(marker(omitted));
      const overflow = headLen + tailLen + markerBuffer.length - maxBytes;
      if (overflow <= 0) {
        return Buffer.concat([
          head.subarray(0, headLen),
          markerBuffer,
          tail.subarray(tail.length - tailLen),
        ]).toString("utf8");
      }
      if (keptTarget === 0) {
        return markerBuffer.subarray(0, maxBytes).toString("utf8");
      }
      trim += overflow;
    }
  }
}
