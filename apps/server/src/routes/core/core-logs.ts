import {
  getContainerLogs,
  followContainerLogs,
  listContainers,
} from "../../libs/docker-engine";
import { TRAEFIK_CONTAINER } from "../../libs/core-identity";
import { NotFoundError } from "../../libs/errors";
import { selectTraefikContainer } from "../../libs/traefik-container";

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
  if (traefik) return traefik.Id;

  // Docker keeps the logs of a crash-looping or exited container.
  const stopped = containers.find((c) => c.name === TRAEFIK_CONTAINER);
  if (!stopped) throw new NotFoundError("No Traefik container found");
  return stopped.id;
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
