import { readFileSync } from "fs";
import type { ContainerInspectInfo } from "dockerode";
import { parse } from "yaml";
import type { ContainerInfo, ImageInfo } from "../src/libs/types";

const unavailable = () => {
  throw new Error("Docker is not available in tests");
};

const defaults = {
  listContainers: unavailable as (
    _projectLabel?: string
  ) => Promise<ContainerInfo[]>,
  listContainersSoft: async (
    _projectLabel?: string
  ): Promise<ContainerInfo[]> => {
    try {
      return await dockerStub.listContainers(_projectLabel);
    } catch {
      return [];
    }
  },
  getContainerLogs: unavailable as (_options: {
    containerId: string;
    tail?: number;
    since?: number;
  }) => Promise<string>,
  followContainerLogs: unavailable as (_options: {
    containerId: string;
    tail?: number;
    since?: number;
  }) => Promise<ReadableStream<string>>,
  ensureNetwork: async (_networkName: string): Promise<boolean> => false,
  connectContainerToNetwork: async (
    _containerId: string,
    _networkName: string
  ): Promise<void> => {},
  runComposeCommand: async (
    _composePath: string,
    _command: string[],
    _projectName?: string,
    _onOutput?: (chunk: string) => void
  ): Promise<{ output: string }> => ({
    output: "mocked",
  }),
  readComposeConfig: async (
    composePath: string,
    _envArgs: string[],
    _projectName: string
  ): Promise<string> =>
    JSON.stringify(
      parse(readFileSync(composePath, "utf-8"), { merge: true })
    ),
  connectTraefikToNetwork: async (
    _networkName: string
  ): Promise<void> => {},
  stopContainer: async (_containerId: string): Promise<boolean | void> =>
    true,
  startContainer: async (_containerId: string): Promise<void> => {},
  getContainerArchive: unavailable as (_options: {
    container: string;
    path: string;
    destPath?: string;
  }) => Promise<Uint8Array | void>,
  execInContainer: async (
    _options: { container: string; argv: string[]; user?: string },
    _signal?: AbortSignal
  ): Promise<{ exitCode: number; output: string }> => ({
    exitCode: 0,
    output: "",
  }),
  volumeExists: async (
    _volume: string,
    _signal?: AbortSignal
  ): Promise<boolean> => true,
  captureVolumeArchive: async (
    _options: {
      volume: string;
      helperImage: string;
      destPath?: string;
    },
    _signal?: AbortSignal
  ): Promise<Uint8Array | void> => {
    throw new Error("Docker is not available in tests");
  },
  putContainerArchive: async (
    _options: {
      container: string;
      containerPath: string;
      tarPath: string;
    },
    _signal?: AbortSignal
  ): Promise<void> => {},
  restoreVolumeArchive: async (
    _options: {
      volume: string;
      helperImage: string;
      tarPath: string;
    },
    _signal?: AbortSignal
  ): Promise<void> => {},
  inspectContainer: unavailable as (
    _containerId: string
  ) => Promise<ContainerInspectInfo>,
  inspectImage: unavailable as (_image: string) => Promise<ImageInfo>,
  pullImage: unavailable as (_image: string) => Promise<void>,
  spawnDocker: unavailable as (
    _args: string[],
    _signal?: AbortSignal
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  removeContainer: async (_containerId: string): Promise<void> => {},
  downProject: async (_options: {
    projectName: string;
    composePath?: string;
    onOutput?: (chunk: string) => void;
  }): Promise<{ output: string }> => ({
    output: "mocked",
  }),
};

export const dockerStub: typeof defaults = { ...defaults };

export function resetDockerStub() {
  Object.assign(dockerStub, defaults);
}
