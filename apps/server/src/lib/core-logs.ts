import {
  getContainerLogs,
  followContainerLogs,
  listContainers,
} from "./docker-engine";
import { NotFoundError } from "./errors";
import { selectTraefikContainer } from "./traefik-container";

// Unfiltered by project: a Traefik from a pre-laber stack counts too.
async function resolveTraefikContainerId(): Promise<string> {
  const containers = await listContainers();
  const traefik = selectTraefikContainer(
    containers.map((c) => ({
      Id: c.id,
      Names: [`/${c.name}`],
      State: c.state,
      Labels: c.labels,
    }))
  );
  if (!traefik) {
    throw new NotFoundError("No running Traefik container found");
  }
  return traefik.Id;
}

export async function getCoreLogSnapshot(
  tail = 100
): Promise<{ logs: string }> {
  const containerId = await resolveTraefikContainerId();
  return { logs: await getContainerLogs({ containerId, tail }) };
}

export async function followCoreLogs(
  tail = 100
): Promise<ReadableStream<string>> {
  const containerId = await resolveTraefikContainerId();
  return followContainerLogs({ containerId, tail });
}
