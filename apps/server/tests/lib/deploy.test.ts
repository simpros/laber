import "../setup";
import { describe, it, expect, afterEach } from "bun:test";
import { join } from "path";
import { tmpdir } from "os";
import {
  assertValidEnvKey,
  deployStack,
  escapeEnvValue,
} from "../../src/lib/deploy";
import { ValidationError } from "../../src/lib/errors";
import { dockerStub, resetDockerStub } from "../docker-stub";

afterEach(() => {
  resetDockerStub();
});

describe("escapeEnvValue", () => {
  it("leaves plain values unquoted", () => {
    expect(escapeEnvValue("hello")).toBe("hello");
    expect(escapeEnvValue("abc123_-./:")).toBe("abc123_-./:");
    expect(escapeEnvValue("")).toBe("");
  });

  it("quotes values containing hashes so they are not parsed as comments", () => {
    expect(escapeEnvValue("a#b")).toBe('"a#b"');
    expect(escapeEnvValue("#leading")).toBe('"#leading"');
  });

  it("quotes values with surrounding whitespace", () => {
    expect(escapeEnvValue(" padded ")).toBe('" padded "');
  });

  it("escapes double quotes and backslashes", () => {
    expect(escapeEnvValue('say "hi"')).toBe('"say \\"hi\\""');
    expect(escapeEnvValue("back\\slash")).toBe('"back\\\\slash"');
  });

  it("escapes newlines so multi-line values stay on one line", () => {
    const escaped = escapeEnvValue("line1\nline2");
    expect(escaped).toBe('"line1\\nline2"');
    expect(escaped).not.toContain("\n");
  });

  it("quotes and doubles dollar signs so compose does not interpolate values", () => {
    expect(escapeEnvValue("p$ss")).toBe('"p$$ss"');
    expect(escapeEnvValue("pre${BETTER_AUTH_SECRET}post")).toBe(
      '"pre$${BETTER_AUTH_SECRET}post"'
    );
    expect(escapeEnvValue("line1\n$HOME")).toBe('"line1\\n$$HOME"');
  });
});

describe("assertValidEnvKey", () => {
  it("accepts shell-style keys", () => {
    expect(() => assertValidEnvKey("FOO")).not.toThrow();
    expect(() => assertValidEnvKey("_foo_123")).not.toThrow();
  });

  it("rejects keys that could inject env-file entries", () => {
    for (const key of ["", "1FOO", "A-B", "A B", "A\nB=INJECT", "A=B"]) {
      expect(() => assertValidEnvKey(key)).toThrow(ValidationError);
    }
  });
});

describe("deployStack env-file validation", () => {
  it("rejects invalid env keys before running compose", async () => {
    let ran = false;
    dockerStub.runComposeCommand = async () => {
      ran = true;
      return { output: "" };
    };
    await expect(
      deployStack({
        composePath: join(tmpdir(), "laber-deploy-invalid-key.yaml"),
        composeBytes: "services: {}\n",
        envVars: { "BAD\nKEY": "value" },
        projectName: "probe",
      })
    ).rejects.toThrow(ValidationError);
    expect(ran).toBe(false);
  });

  it("rejects compose secrets without a stack id", async () => {
    let ran = false;
    dockerStub.runComposeCommand = async () => {
      ran = true;
      return { output: "" };
    };
    await expect(
      deployStack({
        composePath: join(tmpdir(), "laber-deploy-secrets-no-stack.yaml"),
        composeBytes: "services: {}\n",
        composeSecrets: [
          {
            name: "mysecret",
            filePath: "/tmp/mysecret.txt",
            services: ["web"],
          },
        ],
        envVars: {},
        projectName: "probe",
      })
    ).rejects.toThrow(ValidationError);
    expect(ran).toBe(false);
  });

  it("escapes env values with dollars and newlines in the env file", async () => {
    let envContent = "";
    dockerStub.runComposeCommand = async (_composePath, command) => {
      const flag = command.indexOf("--env-file");
      envContent = await Bun.file(command[flag + 1]!).text();
      return { output: "" };
    };
    await deployStack({
      composePath: join(tmpdir(), "laber-deploy-escape.yaml"),
      composeBytes: "services: {}\n",
      envVars: { TOKEN: "pre\n$HOME" },
      projectName: "probe",
    });
    expect(envContent).toBe('TOKEN="pre\\n$$HOME"');
  });
});

describe("deployStack networks", () => {
  it("creates each network once before up, then attaches Traefik", async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    dockerStub.ensureNetwork = async (networkName) => {
      calls.push(`ensure:${networkName}`);
      return networkName === "main";
    };
    dockerStub.runComposeCommand = async () => {
      calls.push("up");
      return { output: "up\n" };
    };
    dockerStub.connectTraefikToNetwork = async (networkName) => {
      calls.push(`attach:${networkName}`);
    };

    await deployStack({
      composePath: join(tmpdir(), "laber-deploy-networks.yaml"),
      composeBytes: "services: {}\n",
      envVars: {},
      projectName: "probe",
      networks: ["main", "auth", "auth"],
      attachTraefikTo: "auth",
      onOutput: (chunk) => logs.push(chunk),
    });

    expect(calls).toEqual([
      "ensure:main",
      "ensure:auth",
      "up",
      "attach:auth",
    ]);
    expect(logs.join("")).toContain("Created network main");
  });
});
