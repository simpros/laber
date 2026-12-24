import { readFileSync } from "fs";

let cachedVersion: string | null = null;

export function getLaberVersion(): string {
  if (process.env.LABER_VERSION) return process.env.LABER_VERSION;
  if (cachedVersion) return cachedVersion;
  try {
    const raw = readFileSync(
      new URL("../../package.json", import.meta.url),
      "utf-8"
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    cachedVersion =
      typeof parsed.version === "string" && parsed.version !== ""
        ? parsed.version
        : "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}
