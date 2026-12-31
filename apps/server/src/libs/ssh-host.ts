import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, posix } from "path";
import type { hosts } from "@laber/db";
import { buildSshEnv } from "./compose-env";
import { DATA_DIR } from "./config";
import { ActionFailedError, InputError } from "./errors";
import { isWithin } from "./path-confinement";

export type HostRow = typeof hosts.$inferSelect;

export type SshConnection = Pick<
  HostRow,
  "name" | "sshHost" | "sshPort" | "sshUser" | "sshPrivateKey"
>;

type SshStdin = Uint8Array | ReadableStream<Uint8Array>;

export type SshProcess = {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: () => void;
};

export type SshRunner = (
  argv: string[],
  options: { env: Record<string, string>; stdin?: SshStdin }
) => SshProcess;

const spawnSsh: SshRunner = (argv, { env, stdin }) => {
  const proc = Bun.spawn(argv, {
    env,
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout,
    stderr: proc.stderr,
    exited: proc.exited,
    kill: () => proc.kill(),
  };
};

let runner: SshRunner = spawnSsh;

export function setSshRunner(next: SshRunner | null): void {
  runner = next ?? spawnSsh;
}

const HOST_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
export const SSH_HOST_PATTERN = `^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`;
const HOST_PATTERN = new RegExp(SSH_HOST_PATTERN);
export const SSH_USER_PATTERN = "^[A-Za-z0-9._][A-Za-z0-9._-]*$";
const SSH_USER_PATTERN_RE = new RegExp(SSH_USER_PATTERN);
export const REMOTE_ROOT_PATTERN =
  "^/(?!(?:[^/]+/)*\\.{1,2}(?:/|$))(?!.*[\\\\$\\u0000-\\u001f\\u007f])[^/]+(?:/[^/]+)*$";

export function assertSshHost(value: string): string {
  if (value.length > 253 || !HOST_PATTERN.test(value)) {
    throw new InputError("SSH host must be a DNS name or IPv4 address");
  }
  return value;
}

export function isValidSshUser(value: string): boolean {
  return SSH_USER_PATTERN_RE.test(value);
}

export function assertSshUser(value: string): string {
  // A leading dash would let ssh read the destination as an option.
  if (!isValidSshUser(value)) {
    throw new InputError(
      "SSH user may only contain letters, digits, dots, underscores and dashes, and cannot start with a dash"
    );
  }
  return value;
}

export function isValidSshPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function assertSshPort(value: number): number {
  if (!isValidSshPort(value)) {
    throw new InputError("SSH port must be between 1 and 65535");
  }
  return value;
}

// Control characters, and backslashes that fish and POSIX shells quote differently.
function hasUnsafePathCharacter(value: string): boolean {
  if (value.includes("\\")) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function isValidRemoteRoot(value: string): boolean {
  return (
    value.startsWith("/") &&
    value !== "/" &&
    !value.endsWith("/") &&
    !hasUnsafePathCharacter(value) &&
    // Compose would interpolate it in the rewritten secret paths.
    !value.includes("$") &&
    !value.split("/").includes("..") &&
    posix.normalize(value) === value
  );
}

export function assertRemoteRoot(value: string): string {
  if (!isValidRemoteRoot(value)) {
    throw new InputError(
      'Remote root must be a normalized absolute path without "..", "$", a backslash or a trailing slash, and cannot be "/"'
    );
  }
  return value;
}

export function remotePath(
  host: Pick<HostRow, "remoteRoot">,
  ...segments: string[]
): string {
  const root = assertRemoteRoot(host.remoteRoot);
  const path = posix.join(root, ...segments);
  if (hasUnsafePathCharacter(path) || !isWithin(root, path)) {
    throw new InputError(
      `Remote path ${JSON.stringify(path)} is outside the remote root`
    );
  }
  return path;
}

export function shellQuote(value: string): string {
  if (value.includes("\0")) {
    throw new InputError("Remote argument contains a NUL byte");
  }
  // fish treats a backslash inside single quotes as an escape, so a quote is
  // spelled '"'"' to survive any login shell.
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

// sshd hands the command to the login shell, which may not be POSIX.
export function remoteScript(script: string): string {
  return `sh -c ${shellQuote(script)}`;
}

export function remoteCommand(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

function ensureKnownHostsFile(): string {
  const dir = join(DATA_DIR, "ssh");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, "known_hosts");
  closeSync(openSync(file, "a", 0o600));
  chmodSync(file, 0o600);
  // ssh splits this option on whitespace unless the path is quoted.
  return /\s/.test(file) ? `"${file}"` : file;
}

// ssh rejects a pasted key with CRLF line endings or no final newline.
function normalizePrivateKey(key: string): string {
  return `${key.replaceAll("\r\n", "\n").trimEnd()}\n`;
}

export function startSsh(
  host: SshConnection,
  command: string,
  stdin?: SshStdin
): SshProcess {
  const destination = `${assertSshUser(host.sshUser)}@${assertSshHost(host.sshHost)}`;
  const port = String(assertSshPort(host.sshPort));
  const knownHosts = ensureKnownHostsFile();
  const keyDir = host.sshPrivateKey
    ? mkdtempSync(join(tmpdir(), "laber-ssh-"))
    : undefined;
  const removeKey = () => {
    if (keyDir) rmSync(keyDir, { recursive: true, force: true });
  };
  try {
    const keyArgs: string[] = [];
    if (keyDir && host.sshPrivateKey) {
      const keyPath = join(keyDir, "id_key");
      writeFileSync(keyPath, normalizePrivateKey(host.sshPrivateKey), {
        mode: 0o600,
      });
      keyArgs.push("-i", keyPath, "-o", "IdentitiesOnly=yes");
    }
    const proc = runner(
      [
        "/usr/bin/ssh",
        "-T",
        ...keyArgs,
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        // A dead link must not hold a repository lock forever.
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=4",
        "-o",
        "LogLevel=ERROR",
        "-o",
        `UserKnownHostsFile=${knownHosts}`,
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-p",
        port,
        destination,
        command,
      ],
      { env: buildSshEnv(), stdin }
    );
    return { ...proc, exited: proc.exited.finally(removeKey) };
  } catch (e) {
    removeKey();
    throw e;
  }
}

export type SshResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
};

async function readText(
  stream: ReadableStream<Uint8Array>,
  onOutput?: (chunk: string) => void
): Promise<string> {
  const decoder = new TextDecoder();
  let full = "";
  const emit = (text: string) => {
    if (text === "") return;
    full += text;
    onOutput?.(text);
  };
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    emit(decoder.decode(value, { stream: true }));
  }
  emit(decoder.decode());
  return full;
}

export async function runSsh(
  host: SshConnection,
  command: string,
  options: {
    stdin?: SshStdin;
    timeoutMs?: number;
    onOutput?: (chunk: string) => void;
  } = {}
): Promise<SshResult> {
  const proc = startSsh(host, command, options.stdin);
  let timedOut = false;
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, options.timeoutMs)
    : undefined;
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readText(proc.stdout, options.onOutput),
      readText(proc.stderr, options.onOutput),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

const SSH_CONNECTION_EXIT = 255;

export function sshFailureReason(
  result: Pick<SshResult, "stderr" | "exitCode" | "timedOut">
): string {
  if (result.timedOut) return "timed out";
  const detail = result.stderr.trim();
  if (result.exitCode !== SSH_CONNECTION_EXIT) {
    return detail || `exit code ${result.exitCode}`;
  }
  if (
    /HOST IDENTIFICATION HAS CHANGED|Host key verification/i.test(detail)
  ) {
    return "the SSH host key changed or could not be verified";
  }
  // ssh names the temporary key file here, which means nothing to the user.
  if (/^Load key /m.test(detail)) {
    return "the SSH private key could not be loaded";
  }
  if (/Permission denied/i.test(detail)) {
    return "SSH authentication failed";
  }
  return `SSH connection failed${detail ? `: ${detail}` : ""}`;
}

export async function runSshOrThrow(
  host: SshConnection,
  what: string,
  command: string,
  options?: Parameters<typeof runSsh>[2]
): Promise<SshResult> {
  const result = await runSsh(host, command, options);
  if (result.timedOut || result.exitCode !== 0) {
    throw new ActionFailedError(
      `Could not ${what} on host ${host.name}: ${sshFailureReason(result)}`
    );
  }
  return result;
}
