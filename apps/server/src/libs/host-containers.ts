import {
  followContainerLogs,
  getContainerLogs,
  listContainers,
  listContainersSoft,
} from "./docker-engine";
import {
  followRemoteContainerLogs,
  getRemoteContainerLogs,
  listRemoteContainers,
} from "./remote-docker";
import type { HostRow } from "./ssh-host";
import type { ContainerInfo } from "./types";

type LogOptions = { containerId: string; tail?: number };

// A null host is the machine laber runs on.
export function listHostContainers(
  host: HostRow | null,
  projectName: string
): Promise<ContainerInfo[]> {
  return host
    ? listRemoteContainers(host, projectName)
    : listContainers(projectName);
}

export async function listHostContainersSoft(
  host: HostRow | null,
  projectName: string
): Promise<ContainerInfo[]> {
  if (!host) return listContainersSoft(projectName);
  try {
    return await listRemoteContainers(host, projectName);
  } catch {
    return [];
  }
}

export function getHostContainerLogs(
  host: HostRow | null,
  options: LogOptions
): Promise<string> {
  return host
    ? getRemoteContainerLogs(host, options)
    : getContainerLogs(options);
}

export async function followHostContainerLogs(
  host: HostRow | null,
  options: LogOptions
): Promise<ReadableStream<string>> {
  return host
    ? followRemoteContainerLogs(host, options)
    : followContainerLogs(options);
}
