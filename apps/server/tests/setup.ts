import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { mock } from "bun:test";
import { dockerStub } from "./docker-stub";

const dir = mkdtempSync(join(tmpdir(), "laber-server-test-"));
process.env.DATA_DIR = join(dir, "data");
process.env.DATABASE_PATH = join(dir, "data", "laber.db");
if (!process.env.BETTER_AUTH_SECRET) {
  process.env.BETTER_AUTH_SECRET =
    "test-secret-0123456789abcdef-test-secret-0123456789abcdef";
}
if (!process.env.BETTER_AUTH_BASE_URL) {
  process.env.BETTER_AUTH_BASE_URL = "http://localhost:3001";
}

mock.module("../src/libs/docker-engine.ts", () => ({
  listContainers: (projectLabel?: string) =>
    dockerStub.listContainers(projectLabel),
  listContainersSoft: (projectLabel?: string) =>
    dockerStub.listContainersSoft(projectLabel),
  getContainerLogs: (options: {
    containerId: string;
    tail?: number;
    since?: number;
  }) => dockerStub.getContainerLogs(options),
  followContainerLogs: (options: {
    containerId: string;
    tail?: number;
    since?: number;
  }) => dockerStub.followContainerLogs(options),
  ensureNetwork: (networkName: string) =>
    dockerStub.ensureNetwork(networkName),
  connectContainerToNetwork: (containerId: string, networkName: string) =>
    dockerStub.connectContainerToNetwork(containerId, networkName),
  connectTraefikToNetwork: (networkName: string) =>
    dockerStub.connectTraefikToNetwork(networkName),
  stopContainer: (containerId: string) =>
    dockerStub.stopContainer(containerId),
  startContainer: (containerId: string) =>
    dockerStub.startContainer(containerId),
  getContainerArchive: async (options: {
    container: string;
    path: string;
    destPath?: string;
  }) => {
    const result = await dockerStub.getContainerArchive(options);
    if (result instanceof Uint8Array) {
      if (!options.destPath) return result;
      writeFileSync(options.destPath, result);
    }
  },
  removeContainer: (containerId: string) =>
    dockerStub.removeContainer(containerId),
  inspectContainer: async (containerId: string) =>
    dockerStub.inspectContainer(containerId),
  inspectImage: async (image: string) => dockerStub.inspectImage(image),
  pullImage: async (image: string) => dockerStub.pullImage(image),
}));

mock.module("../src/libs/docker-cli.ts", () => ({
  spawnDocker: async (
    args: string[],
    options: { signal?: AbortSignal } = {}
  ) => dockerStub.spawnDocker(args, options.signal),
}));

mock.module("../src/routes/backups/docker-cli.ts", () => ({
  spawnDocker: async (
    args: string[],
    options: { signal?: AbortSignal } = {}
  ) => dockerStub.spawnDocker(args, options.signal),
  execInContainer: (
    options: { container: string; argv: string[]; user?: string },
    signal?: AbortSignal
  ) => dockerStub.execInContainer(options, signal),
  volumeExists: (volume: string, signal?: AbortSignal) =>
    dockerStub.volumeExists(volume, signal),
  captureVolumeArchive: async (
    options: {
      volume: string;
      helperImage: string;
      destPath?: string;
    },
    signal?: AbortSignal
  ) => {
    const result = await dockerStub.captureVolumeArchive(options, signal);
    if (result instanceof Uint8Array) {
      if (!options.destPath) return result;
      writeFileSync(options.destPath, result);
    }
  },
  putContainerArchive: (
    options: {
      container: string;
      containerPath: string;
      tarPath: string;
    },
    signal?: AbortSignal
  ) => dockerStub.putContainerArchive(options, signal),
  restoreVolumeArchive: (
    options: {
      volume: string;
      helperImage: string;
      tarPath: string;
    },
    signal?: AbortSignal
  ) => dockerStub.restoreVolumeArchive(options, signal),
}));

mock.module("../src/libs/compose-cli.ts", () => ({
  runComposeCommand: (
    composePath: string,
    command: string[],
    projectName?: string,
    onOutput?: (chunk: string) => void
  ) =>
    dockerStub.runComposeCommand(
      composePath,
      command,
      projectName,
      onOutput
    ),
  readComposeConfig: (
    composePath: string,
    envArgs: string[],
    projectName: string
  ) => dockerStub.readComposeConfig(composePath, envArgs, projectName),
  downProject: (options: {
    projectName: string;
    composePath?: string;
    onOutput?: (chunk: string) => void;
  }) => dockerStub.downProject(options),
}));

export const TEST_DATA_DIR = process.env.DATA_DIR;
export const TEST_DATABASE_PATH = process.env.DATABASE_PATH;

const { runMigrations } = await import("@laber/db");
runMigrations();

const { rejectSsh } = await import("./ssh-stub");
rejectSsh();
