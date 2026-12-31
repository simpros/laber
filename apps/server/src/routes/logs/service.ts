import {
  followHostContainerLogs,
  getHostContainerLogs,
  listHostContainers,
} from "../../libs/host-containers";
import { findStackHost } from "../hosts/service";
import { NotFoundError } from "../../libs/errors";

async function resolveLogTarget(name: string) {
  const host = await findStackHost(name);
  const containers = await listHostContainers(host, name);
  if (containers.length === 0) {
    throw new NotFoundError("No containers found for this stack");
  }
  return { host, containerId: containers[0].id };
}

export async function getStackLogSnapshot(
  name: string,
  tail = 100
): Promise<{ logs: string }> {
  const { host, containerId } = await resolveLogTarget(name);
  const logs = await getHostContainerLogs(host, { containerId, tail });
  return { logs };
}

export async function followStackLogs(
  name: string,
  tail = 100
): Promise<ReadableStream<string>> {
  const { host, containerId } = await resolveLogTarget(name);
  return followHostContainerLogs(host, { containerId, tail });
}
