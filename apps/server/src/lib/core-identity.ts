import { existsSync, mkdirSync } from "fs";
import { join } from "path";
import { resolveDataDir } from "@laber/db/paths";
import { ValidationError } from "./errors";

export const CORE_PROJECT = "laber-core";
export const TRAEFIK_CONTAINER = "laber-reverse-proxy";
export const TRAEFIK_SERVICE = "reverse-proxy";
// Traefik's provider pin routes unlabelled services here, so a shared-network stack stays reachable.
export const CORE_NETWORK = "main";

export function getCoreComposePath(): string {
  const dir = join(resolveDataDir(), "core");
  mkdirSync(dir, { recursive: true });
  return join(dir, "docker-compose.yaml");
}

export function hasCoreComposeFile(): boolean {
  return existsSync(getCoreComposePath());
}

export function requireCoreComposePath(): string {
  if (!hasCoreComposeFile()) {
    throw new ValidationError(
      "Traefik has not been deployed yet. Deploy Traefik first."
    );
  }
  return getCoreComposePath();
}

export const DEFAULT_HOST_DATA_DIR = "/data";

// The host Docker daemon resolves bind sources, so this must not derive from
// the container's DATA_DIR.
export function getCoreDynamicDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  const hostDataDir = env.HOST_DATA_DIR?.trim() || DEFAULT_HOST_DATA_DIR;
  return join(hostDataDir, "core", "dynamic");
}
