import { readFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { env } from "../env";

let cachedVersion: string | null = null;

function packageJsonCandidates(): string[] {
  const candidates: string[] = [];
  try {
    candidates.push(
      fileURLToPath(new URL("../../package.json", import.meta.url).href)
    );
  } catch {
    // import.meta.url is not a file URL in every runtime layout.
  }
  // Compiled binary: cwd is /app/apps/server and the binary sits in dist/.
  candidates.push(resolve(process.cwd(), "package.json"));
  candidates.push(resolve(dirname(process.execPath), "../package.json"));
  return candidates;
}

export function getLaberVersion(): string {
  if (env.LABER_VERSION) return env.LABER_VERSION;
  if (cachedVersion) return cachedVersion;
  for (const path of packageJsonCandidates()) {
    try {
      const raw = readFileSync(path, "utf-8");
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version !== "") {
        cachedVersion = parsed.version;
        return cachedVersion;
      }
    } catch {
      // Try the next candidate.
    }
  }
  cachedVersion = "0.0.0";
  return cachedVersion;
}
