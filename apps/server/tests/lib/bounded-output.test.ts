import { describe, expect, it } from "bun:test";
import {
  BoundedOutput,
  MAX_CAPTURED_OUTPUT_BYTES,
  boundOutputText,
} from "../../src/libs/bounded-output";

describe("bounded output", () => {
  it("bounds text even when it already contains an omission marker", () => {
    const text =
      "A".repeat(40_000) +
      "\n[... 10 bytes omitted ...]\n" +
      "B".repeat(40_000);
    const bounded = boundOutputText(text);
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(
      MAX_CAPTURED_OUTPUT_BYTES
    );
    expect(bounded).toContain("A".repeat(100));
    expect(bounded).toContain("B".repeat(100));
    expect(bounded).toContain("bytes omitted");
  });

  it("keeps stream output within the byte cap including the marker", () => {
    const output = new BoundedOutput();
    output.push(new TextEncoder().encode("start"));
    output.push(new Uint8Array(200_000).fill(0x41));
    output.push(new TextEncoder().encode("end"));
    const bounded = output.toString();
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(
      MAX_CAPTURED_OUTPUT_BYTES
    );
    expect(bounded.startsWith("start")).toBe(true);
    expect(bounded.endsWith("end")).toBe(true);
    expect(bounded).toContain("bytes omitted");
  });

  it("bounds combined stdout and stderr output together", () => {
    const stdout = new BoundedOutput();
    const stderr = new BoundedOutput();
    stdout.push(new Uint8Array(100_000).fill(0x4f));
    stderr.push(new Uint8Array(100_000).fill(0x45));
    const combined = boundOutputText(
      stdout.toString() + stderr.toString()
    );
    expect(Buffer.byteLength(combined)).toBeLessThanOrEqual(
      MAX_CAPTURED_OUTPUT_BYTES
    );
    expect(combined).toContain("O".repeat(100));
    expect(combined).toContain("E".repeat(100));
  });

  it("is idempotent for already bounded output", () => {
    const bounded = boundOutputText("x".repeat(200_000));
    expect(boundOutputText(bounded)).toBe(bounded);
  });
});
