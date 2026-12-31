import "../setup";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, statSync } from "fs";
import { join } from "path";
import { DATA_DIR } from "../../src/libs/config";
import {
  assertRemoteRoot,
  assertSshHost,
  assertSshPort,
  assertSshUser,
  remotePath,
  remoteScript,
  runSsh,
  shellQuote,
  sshFailureReason,
} from "../../src/libs/ssh-host";
import {
  followRemoteContainerLogs,
  listRemoteContainers,
} from "../../src/libs/remote-docker";
import type { HostRow } from "../../src/libs/ssh-host";
import { rejectSsh, stubSsh } from "../ssh-stub";

const host: HostRow = {
  id: "h1",
  name: "box",
  sshHost: "box.lan",
  sshPort: 2222,
  sshUser: "deploy",
  sshPrivateKey: "KEY-LINE-1\r\nKEY-LINE-2",
  remoteRoot: "/opt/laber",
  createdAt: new Date(),
  updatedAt: new Date(),
};

afterEach(() => {
  rejectSsh();
});

describe("SSH input validation", () => {
  it("rejects hosts that are not a DNS name or IPv4 address", () => {
    for (const value of [
      "",
      "-oProxyCommand=x",
      "a b",
      "a;b",
      "a..b",
      "a-",
      "u@h",
    ]) {
      expect(() => assertSshHost(value)).toThrow("SSH host");
    }
    expect(assertSshHost("frigate.netbird.cloud")).toBeTruthy();
    expect(assertSshHost("100.64.0.7")).toBeTruthy();
  });

  it("rejects unsafe users and ports", () => {
    for (const value of ["", "-l", "a b", "a@b", "$(id)", "a\nb"]) {
      expect(() => assertSshUser(value)).toThrow("SSH user");
    }
    expect(assertSshUser("svc_laber.1-x")).toBeTruthy();
    for (const value of [0, -1, 65536, 1.5, Number.NaN]) {
      expect(() => assertSshPort(value)).toThrow("SSH port");
    }
  });

  it("requires a normalized absolute remote root and confines paths to it", () => {
    for (const value of [
      "",
      "opt",
      "/",
      "/a/../b",
      "/a/..",
      "/a//b",
      "/a/",
      "/a/./b",
      "/a$HOME",
      "/a\\b",
      "/a\nb",
    ]) {
      expect(() => assertRemoteRoot(value)).toThrow("Remote root");
    }
    expect(remotePath(host, "stacks", "web")).toBe(
      "/opt/laber/stacks/web"
    );
    expect(() => remotePath(host, "..", "etc")).toThrow("outside");
    expect(() => remotePath(host, "stacks", "../..")).toThrow("outside");
    expect(() => remotePath(host, "a\nb")).toThrow("outside");
  });

  it("quotes values so the remote shell cannot expand them", () => {
    const value = "a'b $(id) `x` \\ \"";
    const nested = `printf %s ${shellQuote(value)}`;
    const script = Bun.spawnSync(["/bin/sh", "-c", remoteScript(nested)]);
    expect(script.stdout.toString()).toBe(value);
    const out = Bun.spawnSync([
      "/bin/sh",
      "-c",
      `printf %s ${shellQuote(value)}`,
    ]);
    expect(out.stdout.toString()).toBe(value);
  });
});

describe("runSsh", () => {
  it("passes argv, a temporary key and an allowlisted environment", async () => {
    const ssh = stubSsh(() => ({ stdout: "ok" }));
    const result = await runSsh(host, "true");
    expect(result).toMatchObject({ stdout: "ok", exitCode: 0 });

    const [call] = ssh.calls;
    const keyPath = call.argv[call.argv.indexOf("-i") + 1];
    expect(call.argv[0]).toBe("/usr/bin/ssh");
    expect(call.argv.slice(-4)).toEqual([
      "-p",
      "2222",
      "deploy@box.lan",
      "true",
    ]);
    const knownHosts = join(DATA_DIR, "ssh", "known_hosts");
    for (const option of [
      "IdentitiesOnly=yes",
      "BatchMode=yes",
      "ConnectTimeout=10",
      "StrictHostKeyChecking=accept-new",
      `UserKnownHostsFile=${knownHosts}`,
    ]) {
      expect(call.argv[call.argv.indexOf(option) - 1]).toBe("-o");
    }
    expect(statSync(knownHosts).mode & 0o777).toBe(0o600);
    expect(statSync(join(DATA_DIR, "ssh")).mode & 0o777).toBe(0o700);
    expect(call.key).toBe("KEY-LINE-1\nKEY-LINE-2\n");
    expect(existsSync(keyPath)).toBe(false);
    expect(call.argv.join(" ")).not.toContain("KEY-LINE");
    expect(call.env.PATH).toBeDefined();
    expect(call.env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(call.env.DATABASE_PATH).toBeUndefined();
  });

  it("kills the child on timeout", async () => {
    const ssh = stubSsh((call) => ({
      stream: () =>
        new ReadableStream({
          start(controller) {
            const timer = setInterval(() => {
              if (!call.killed) return;
              clearInterval(timer);
              controller.close();
            }, 5);
          },
        }),
    }));
    const result = await runSsh(host, "sleep", { timeoutMs: 20 });
    expect(result.timedOut).toBe(true);
    expect(ssh.calls[0].killed).toBe(true);
  });

  it("explains connection failures without leaking the key path", () => {
    const reason = (stderr: string, exitCode = 255) =>
      sshFailureReason({ stderr, exitCode, timedOut: false });
    expect(reason("deploy@box: Permission denied (publickey).")).toBe(
      "SSH authentication failed"
    );
    expect(
      reason(
        'Load key "/tmp/laber-ssh-x/id_key": error in libcrypto\nPermission denied'
      )
    ).toBe("the SSH private key could not be loaded");
    expect(reason("Host key verification failed.")).toContain("host key");
    expect(reason("connect to host box: Connection refused")).toContain(
      "Connection refused"
    );
    expect(reason("docker: not found", 127)).toBe("docker: not found");
  });
});

describe("remote containers", () => {
  it("maps docker ps rows to ContainerInfo", async () => {
    stubSsh(() => ({
      stdout: `${JSON.stringify({
        ID: "abc",
        Names: "web-1",
        Image: "nginx:1",
        State: "running",
        Status: "Up 2 hours",
        Ports:
          "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 443/tcp, 0.0.0.0:7000-7001->9000-9001/udp",
        Labels:
          "com.docker.compose.project=web,rule=Host(`a`,`b`) || PathPrefix(`/x`),empty=",
        Networks: "web_default,proxy",
        CreatedAt: "2026-01-31 10:00:00 +0100 CET",
      })}\n`,
    }));
    expect(await listRemoteContainers(host, "web")).toEqual([
      {
        id: "abc",
        name: "web-1",
        image: "nginx:1",
        state: "running",
        status: "Up 2 hours",
        ports: [
          { host: 8080, container: 80, protocol: "tcp" },
          { host: 8080, container: 80, protocol: "tcp" },
          { host: 0, container: 443, protocol: "tcp" },
          { host: 7000, container: 9000, protocol: "udp" },
          { host: 7001, container: 9001, protocol: "udp" },
        ],
        labels: {
          "com.docker.compose.project": "web",
          rule: "Host(`a`,`b`) || PathPrefix(`/x`)",
          empty: "",
        },
        networks: ["web_default", "proxy"],
        createdAt: "2026-01-31T09:00:00.000Z",
      },
    ]);
  });

  it("stops the SSH child when a followed log stream is cancelled", async () => {
    const ssh = stubSsh(() => ({
      stream: () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("line\n"));
          },
        }),
    }));
    const reader = followRemoteContainerLogs(host, {
      containerId: "abc",
      tail: 5,
    }).getReader();
    expect(await reader.read()).toEqual({ done: false, value: "line\n" });
    expect(ssh.calls[0].command).toBe(
      "'docker' 'logs' '--follow' '--tail' '5' 'abc' 2>&1"
    );
    expect(ssh.calls[0].killed).toBe(false);
    await reader.cancel();
    expect(ssh.calls[0].killed).toBe(true);
  });
});
