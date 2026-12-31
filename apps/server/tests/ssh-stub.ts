import { readFileSync } from "fs";
import { setSshRunner, type SshProcess } from "../src/libs/ssh-host";

export type SshCall = {
  argv: string[];
  command: string;
  env: Record<string, string>;
  stdin: string;
  key: string | null;
  killed: boolean;
};

export type CannedResult = {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
};

type CannedStream = {
  stream: (call: SshCall) => ReadableStream<Uint8Array>;
};

type Responder = (
  call: SshCall
) => CannedResult | CannedStream | undefined;

const CONFIG_COMMAND = "'config' '--format' 'json'";

const encoder = new TextEncoder();

export function rejectSsh(): void {
  setSshRunner(() => {
    throw new Error("SSH is not available in tests");
  });
}

function readKey(argv: string[]): string | null {
  const index = argv.indexOf("-i");
  return index === -1 ? null : readFileSync(argv[index + 1], "utf-8");
}

// Docker commands get canned results; every other remote command runs in a
// local shell, so the staging scripts are exercised against a temp directory.
export function stubSsh(respond: Responder = () => undefined): {
  calls: SshCall[];
  dockerCommands: () => string[];
} {
  const calls: SshCall[] = [];
  setSshRunner((argv, { env, stdin }) => {
    const call: SshCall = {
      argv,
      command: argv[argv.length - 1],
      env,
      stdin: "",
      key: readKey(argv),
      killed: false,
    };
    calls.push(call);

    let settle!: (exitCode: number) => void;
    const exited = new Promise<number>((resolve) => (settle = resolve));
    const stdout = new TransformStream<Uint8Array, Uint8Array>();
    const stderr = new TransformStream<Uint8Array, Uint8Array>();

    const run = async () => {
      const input = new Uint8Array(
        await new Response(stdin ?? null).arrayBuffer()
      );
      call.stdin = new TextDecoder().decode(input);
      const canned = respond(call);
      if (canned && "stream" in canned) {
        await stderr.writable.close();
        await canned.stream(call).pipeTo(stdout.writable);
        settle(0);
        return;
      }
      let result = canned;
      if (!result && call.command.endsWith(CONFIG_COMMAND)) {
        result = { stdout: '{"services":{}}' };
      }
      if (!result && !call.command.startsWith("'docker'")) {
        const proc = Bun.spawnSync(["/bin/sh", "-c", call.command], {
          stdin: input,
        });
        result = {
          stdout: proc.stdout.toString(),
          stderr: proc.stderr.toString(),
          exitCode: proc.exitCode ?? 1,
        };
      }
      const write = async (
        target: WritableStream<Uint8Array>,
        text = ""
      ) => {
        const writer = target.getWriter();
        if (text) await writer.write(encoder.encode(text));
        await writer.close();
      };
      await Promise.all([
        write(stdout.writable, result?.stdout),
        write(stderr.writable, result?.stderr),
      ]);
      settle(result?.exitCode ?? 0);
    };
    run().catch(() => settle(255));

    return {
      stdout: stdout.readable,
      stderr: stderr.readable,
      exited,
      kill: () => {
        call.killed = true;
        settle(143);
      },
    } satisfies SshProcess;
  });
  return {
    calls,
    dockerCommands: () =>
      calls
        .map((call) => call.command)
        .filter((command) => command.startsWith("'docker'"))
        .map((command) => command.replaceAll("'", "")),
  };
}
