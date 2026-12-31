import type Docker from "dockerode";
import { TRAEFIK_CONTAINER, TRAEFIK_SERVICE } from "./core-identity";

export const TRAEFIK_SERVICE_LABEL_FILTER = `com.docker.compose.service=${TRAEFIK_SERVICE}`;

type TraefikCandidate = Pick<
  Docker.ContainerInfo,
  "Id" | "Names" | "State" | "Labels"
>;

// A Traefik from another compose project (e.g. a pre-laber `main` stack's
// `main-reverse-proxy-1`) still routes laber stacks, so it is accepted when
// laber's own container is not running. Exited containers cannot be attached.
export function selectTraefikContainer<T extends TraefikCandidate>(
  containers: readonly T[]
): T | undefined {
  const running = containers.filter(
    (c) =>
      c.State === "running" &&
      c.Labels["com.docker.compose.service"] === TRAEFIK_SERVICE
  );
  return (
    running.find((c) => c.Names.includes(`/${TRAEFIK_CONTAINER}`)) ??
    running[0]
  );
}
