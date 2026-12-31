import { chmodSync, createWriteStream, rmSync } from "fs";
import { pipeline } from "stream/promises";
import Docker from "dockerode";
import type { ContainerInfo, ImageInfo } from "./types";
import {
  selectTraefikContainer,
  TRAEFIK_SERVICE_LABEL_FILTER,
} from "./traefik-container";

export type { ContainerInfo };

let docker: Docker | null = null;

export function getDocker(): Docker {
  if (!docker) {
    docker = new Docker({ socketPath: "/var/run/docker.sock" });
  }
  return docker;
}

function mapContainer(c: Docker.ContainerInfo): ContainerInfo {
  return {
    id: c.Id,
    name: c.Names[0]?.replace(/^\//, "") ?? "",
    image: c.Image,
    state: c.State,
    status: c.Status,
    ports: (c.Ports ?? []).map((p) => ({
      host: p.PublicPort ?? 0,
      container: p.PrivatePort,
      protocol: p.Type ?? "tcp",
    })),
    labels: c.Labels ?? {},
    networks: Object.keys(c.NetworkSettings?.Networks ?? {}),
    createdAt: new Date(c.Created * 1000).toISOString(),
  };
}

export async function listContainers(
  projectLabel?: string
): Promise<ContainerInfo[]> {
  const filters: Record<string, string[]> = {};
  if (projectLabel) {
    filters.label = [`com.docker.compose.project=${projectLabel}`];
  }
  const containers = await getDocker().listContainers({
    all: true,
    filters,
  });
  return containers.map(mapContainer);
}

export function inspectContainer(
  containerId: string
): Promise<Docker.ContainerInspectInfo> {
  return getDocker().getContainer(containerId).inspect();
}

export async function inspectImage(image: string): Promise<ImageInfo> {
  const info = await getDocker().getImage(image).inspect();
  return {
    repoTags: info.RepoTags ?? [],
    repoDigests: info.RepoDigests ?? [],
  };
}

export async function pullImage(image: string): Promise<void> {
  const engine = getDocker();
  const stream = await engine.pull(image);
  await new Promise<void>((resolve, reject) => {
    engine.modem.followProgress(
      stream,
      (error: Error | null, events: Array<{ error?: string }>) => {
        // Docker answers 200 first and reports later failures in the stream.
        const failure = events.find((event) => event.error)?.error;
        if (error) reject(error);
        else if (failure) reject(new Error(failure));
        else resolve();
      }
    );
  });
}

// Read paths see "unknown" (empty); commit gates must use hard listContainers.
export async function listContainersSoft(
  projectLabel?: string
): Promise<ContainerInfo[]> {
  try {
    return await listContainers(projectLabel);
  } catch {
    return [];
  }
}

export function getContainerLogs(options: {
  containerId: string;
  tail?: number;
  since?: number;
}): Promise<string> {
  const container = getDocker().getContainer(options.containerId);

  return container
    .logs({
      stdout: true,
      stderr: true,
      follow: false,
      tail: options.tail ?? 100,
      since: options.since,
    })
    .then((buffer) => buffer.toString());
}

export function followContainerLogs(options: {
  containerId: string;
  tail?: number;
  since?: number;
}): Promise<ReadableStream<string>> {
  const container = getDocker().getContainer(options.containerId);

  return container
    .logs({
      stdout: true,
      stderr: true,
      follow: true,
      tail: options.tail ?? 100,
      since: options.since,
    })
    .then((stream) => {
      return new ReadableStream<string>({
        start(controller) {
          (stream as NodeJS.ReadableStream).on("data", (chunk) => {
            controller.enqueue(chunk.toString());
          });
          (stream as NodeJS.ReadableStream).on("end", () => {
            controller.close();
          });
          (stream as NodeJS.ReadableStream).on("error", (err) => {
            controller.error(err);
          });
        },
        cancel() {
          (
            stream as NodeJS.ReadableStream & { destroy?: () => void }
          ).destroy?.();
        },
      });
    });
}

export async function ensureNetwork(
  networkName: string
): Promise<boolean> {
  const networks = await getDocker().listNetworks({
    filters: { name: [networkName] },
  });
  const exact = networks.find((n) => n.Name === networkName);
  if (exact) return false;
  await getDocker().createNetwork({
    Name: networkName,
    Driver: "bridge",
  });
  return true;
}

export async function connectContainerToNetwork(
  containerId: string,
  networkName: string
): Promise<void> {
  const network = getDocker().getNetwork(networkName);
  try {
    await network.connect({ Container: containerId });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("already exists")) throw err;
  }
}

export async function connectTraefikToNetwork(
  networkName: string
): Promise<void> {
  const containers = await getDocker().listContainers({
    filters: { label: [TRAEFIK_SERVICE_LABEL_FILTER] },
  });

  const traefik = selectTraefikContainer(containers);

  if (!traefik) {
    throw new Error(
      "Traefik container not found. Is the Traefik stack running?"
    );
  }

  await connectContainerToNetwork(traefik.Id, networkName);
}

function isDockerNotModified(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    (error as { statusCode?: unknown }).statusCode === 304
  );
}

export async function stopContainer(
  containerId: string
): Promise<boolean> {
  try {
    await getDocker().getContainer(containerId).stop();
    return true;
  } catch (error) {
    if (isDockerNotModified(error)) return false;
    throw error;
  }
}

export async function startContainer(containerId: string): Promise<void> {
  try {
    await getDocker().getContainer(containerId).start();
  } catch (error) {
    if (!isDockerNotModified(error)) throw error;
  }
}

export async function getContainerArchive(options: {
  container: string;
  path: string;
  destPath: string;
}): Promise<void> {
  const stream = await getDocker()
    .getContainer(options.container)
    .getArchive({ path: options.path });
  try {
    await pipeline(
      stream,
      createWriteStream(options.destPath, { mode: 0o600 })
    );
    chmodSync(options.destPath, 0o600);
  } catch (error) {
    rmSync(options.destPath, { force: true });
    throw error;
  }
}

export async function removeContainer(containerId: string): Promise<void> {
  await getDocker().getContainer(containerId).remove();
}
