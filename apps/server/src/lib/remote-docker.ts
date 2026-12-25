import { errorMessage } from "@laber/logging";
import { ActionFailedError, ValidationError } from "./errors";
import {
  remoteCommand,
  runSsh,
  runSshOrThrow,
  sshFailureReason,
  startSsh,
  type HostRow,
  type SshConnection,
} from "./ssh-host";
import type { ContainerInfo, ImageInfo } from "./types";

const QUERY_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 15_000;

function parseLabels(raw: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let current: string | undefined;
  for (const part of raw.split(",")) {
    // docker ps joins labels with unescaped commas, so a part that does not
    // start a new key belongs to the previous value.
    const match = /^([A-Za-z0-9][A-Za-z0-9._/-]*)=([^]*)$/.exec(part);
    if (match) {
      current = match[1];
      labels[current] = match[2];
    } else if (current !== undefined) {
      labels[current] += `,${part}`;
    }
  }
  return labels;
}

function parsePorts(raw: string): ContainerInfo["ports"] {
  const ports: ContainerInfo["ports"] = [];
  for (const part of raw.split(",")) {
    const match = /^(?:.*:(\d+)(?:-\d+)?->)?(\d+)(?:-(\d+))?\/(\w+)$/.exec(
      part.trim()
    );
    if (!match) continue;
    const [, published, first, last, protocol] = match;
    const start = Number(first);
    const end = last === undefined ? start : Number(last);
    for (let container = start; container <= end; container++) {
      ports.push({
        host: published ? Number(published) + container - start : 0,
        container,
        protocol,
      });
    }
  }
  return ports;
}

// docker ps prints "2026-01-31 10:00:00 +0100 CET", which Date cannot parse.
function parseCreatedAt(raw: string): string {
  const match =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\S* ([+-]\d{2})(\d{2})/.exec(
      raw
    );
  const date = match
    ? new Date(`${match[1]}T${match[2]}${match[3]}:${match[4]}`)
    : new Date(raw);
  return Number.isNaN(date.getTime())
    ? new Date(0).toISOString()
    : date.toISOString();
}

function parseContainerLine(line: string): ContainerInfo {
  const row = JSON.parse(line) as Record<string, string | undefined>;
  return {
    id: row.ID ?? "",
    name: (row.Names ?? "").split(",")[0],
    image: row.Image ?? "",
    state: row.State ?? "",
    status: row.Status ?? "",
    ports: parsePorts(row.Ports ?? ""),
    labels: parseLabels(row.Labels ?? ""),
    networks: (row.Networks ?? "").split(",").filter((n) => n !== ""),
    createdAt: parseCreatedAt(row.CreatedAt ?? ""),
  };
}

export async function listRemoteContainers(
  host: HostRow,
  projectName: string
): Promise<ContainerInfo[]> {
  const { stdout } = await runSshOrThrow(
    host,
    "list containers",
    remoteCommand([
      "docker",
      "ps",
      "-a",
      "--no-trunc",
      "--filter",
      `label=com.docker.compose.project=${projectName}`,
      "--format",
      "{{json .}}",
    ]),
    { timeoutMs: QUERY_TIMEOUT_MS }
  );
  try {
    return stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map(parseContainerLine);
  } catch (e) {
    throw new ActionFailedError(
      `Could not read the container list from host ${host.name}: ${errorMessage(e)}`
    );
  }
}

// Leaves out images the host does not hold.
export async function inspectRemoteImages(
  host: HostRow,
  images: string[],
  timeoutMs: number
): Promise<ImageInfo[]> {
  const result = await runSsh(
    host,
    remoteCommand([
      "docker",
      "image",
      "inspect",
      "--format",
      '{"repoTags":{{json .RepoTags}},"repoDigests":{{json .RepoDigests}}}',
      ...images,
    ]),
    { timeoutMs }
  );
  // One missing image makes docker exit with 1 after printing the others.
  if (result.timedOut || result.exitCode > 1) {
    throw new ActionFailedError(
      `Could not inspect images on host ${host.name}: ${sshFailureReason(result)}`
    );
  }
  return result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const row = JSON.parse(line) as {
        [K in keyof ImageInfo]: ImageInfo[K] | null;
      };
      return {
        repoTags: row.repoTags ?? [],
        repoDigests: row.repoDigests ?? [],
      };
    });
}

function logsCommand(options: {
  containerId: string;
  tail?: number;
  follow?: boolean;
}): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(options.containerId)) {
    throw new ValidationError("Invalid container id");
  }
  const tail = options.tail ?? 100;
  const argv = [
    "docker",
    "logs",
    ...(options.follow ? ["--follow"] : []),
    "--tail",
    String(Number.isInteger(tail) && tail >= 0 ? tail : 100),
    options.containerId,
  ];
  // Merging remotely keeps stdout and stderr lines in order and leaves the
  // local stderr to ssh itself.
  return `${remoteCommand(argv)} 2>&1`;
}

export async function getRemoteContainerLogs(
  host: HostRow,
  options: { containerId: string; tail?: number }
): Promise<string> {
  const result = await runSsh(host, logsCommand(options), {
    timeoutMs: QUERY_TIMEOUT_MS,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new ActionFailedError(
      `Could not read container logs on host ${host.name}: ${sshFailureReason({ ...result, stderr: result.stderr || result.stdout })}`
    );
  }
  return result.stdout;
}

export function followRemoteContainerLogs(
  host: HostRow,
  options: { containerId: string; tail?: number }
): ReadableStream<string> {
  const proc = startSsh(host, logsCommand({ ...options, follow: true }));
  const stderr = new Response(proc.stderr).text().catch(() => "");
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  return new ReadableStream<string>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (!done) {
        controller.enqueue(decoder.decode(value, { stream: true }));
        return;
      }
      const exitCode = await proc.exited;
      if (exitCode === 0) {
        controller.close();
        return;
      }
      controller.error(
        new ActionFailedError(
          `Log stream from host ${host.name} ended: ${sshFailureReason({ stderr: await stderr, exitCode, timedOut: false })}`
        )
      );
    },
    cancel() {
      proc.kill();
    },
  });
}

type RemoteComposeProject = {
  remoteComposePath: string;
  projectName: string;
  envFile?: string;
};

function remoteComposeCommand(
  project: RemoteComposeProject,
  command: string[]
): string {
  return remoteCommand([
    "docker",
    "compose",
    "-f",
    project.remoteComposePath,
    "--project-name",
    project.projectName,
    ...(project.envFile ? ["--env-file", project.envFile] : []),
    ...command,
  ]);
}

// Never logged: the resolved config contains env file values.
export async function readRemoteComposeConfig(
  host: HostRow,
  project: RemoteComposeProject
): Promise<string> {
  const { stdout } = await runSshOrThrow(
    host,
    `resolve the compose configuration of ${project.projectName}`,
    remoteComposeCommand(project, ["config", "--format", "json"]),
    { timeoutMs: QUERY_TIMEOUT_MS }
  );
  return stdout;
}

export async function runRemoteCompose(
  host: HostRow,
  options: RemoteComposeProject & { command: string[] },
  onOutput?: (chunk: string) => void
): Promise<{ output: string }> {
  const result = await runSsh(
    host,
    remoteComposeCommand(options, options.command),
    { onOutput }
  );
  if (result.exitCode !== 0) {
    throw new ActionFailedError(
      `Compose ${options.command.join(" ")} failed for ${options.projectName} on host ${host.name}`
    );
  }
  return { output: result.stdout + result.stderr };
}

export async function removeRemoteProjectContainers(
  host: HostRow,
  projectName: string,
  onOutput?: (chunk: string) => void
): Promise<{ output: string }> {
  let output = "";
  const emit = (line: string) => {
    output += line;
    onOutput?.(line);
  };
  emit(
    `Compose file gone for ${projectName}; removing containers by project label on host ${host.name}...\n`
  );
  for (const container of await listRemoteContainers(host, projectName)) {
    if (container.state === "running") {
      await runSshOrThrow(
        host,
        `stop container ${container.name}`,
        remoteCommand(["docker", "stop", container.id])
      );
    }
    await runSshOrThrow(
      host,
      `remove container ${container.name}`,
      remoteCommand(["docker", "rm", container.id])
    );
    emit(`Removed container ${container.name}\n`);
  }
  return { output };
}

export async function testHost(host: SshConnection): Promise<{
  dockerVersion: string;
  composeVersion: string;
}> {
  const probe = (what: string, command: string) =>
    runSshOrThrow(host, what, command, { timeoutMs: PROBE_TIMEOUT_MS });
  const docker = await probe(
    "run docker",
    remoteCommand(["docker", "version", "--format", "{{.Server.Version}}"])
  );
  const compose = await probe(
    "run docker compose",
    remoteCommand(["docker", "compose", "version", "--short"])
  );
  await probe("find tar", "command -v tar");
  return {
    dockerVersion: docker.stdout.trim(),
    composeVersion: compose.stdout.trim(),
  };
}
