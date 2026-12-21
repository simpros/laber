import "../setup";
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  parseComposeDocument,
  loadComposeDocument,
} from "../../src/lib/compose-parse";
import { extractNetworkName } from "../../src/lib/compose-services";
import { ValidationError } from "../../src/lib/errors";

describe("extractNetworkName", () => {
  it("returns undefined when no networks defined", () => {
    const compose = { services: {} };
    expect(extractNetworkName(compose)).toBeUndefined();
  });

  it("returns external network name", () => {
    const compose = {
      services: {},
      networks: {
        main: { name: "main", external: true },
      },
    };
    expect(extractNetworkName(compose)).toBe("main");
  });

  it("returns undefined for non-external networks", () => {
    const compose = {
      services: {},
      networks: {
        internal: { name: "internal" },
      },
    };
    expect(extractNetworkName(compose)).toBeUndefined();
  });

  it("returns default external network name", () => {
    const compose = {
      services: {},
      networks: {
        default: { name: "shared-net", external: true },
      },
    };
    expect(extractNetworkName(compose)).toBe("shared-net");
  });
});

describe("parseComposeDocument secret refs (via the one gate)", () => {
  const COMPOSE_PATH = "/data/repos/abc/stacks/myapp/docker-compose.yaml";

  it("returns empty array when no secrets defined", () => {
    const { secrets } = parseComposeDocument(
      "services: {}\n",
      COMPOSE_PATH
    );
    expect(secrets).toEqual([]);
  });

  it("extracts file-based secrets", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - db_password",
      "secrets:",
      "  db_password:",
      "    file: ./secrets/db_password.txt",
      "",
    ].join("\n");
    const { secrets: result } = parseComposeDocument(
      content,
      COMPOSE_PATH
    );
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("db_password");
    expect(result[0].filePath).toBe(
      "/data/repos/abc/stacks/myapp/secrets/db_password.txt"
    );
    expect(result[0].services).toEqual(["web"]);
  });

  it("maps secrets to multiple services", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - shared_key",
      "  worker:",
      "    image: nginx:latest",
      "    secrets:",
      "      - shared_key",
      "secrets:",
      "  shared_key:",
      "    file: ./secrets/key.txt",
      "",
    ].join("\n");
    const { secrets: result } = parseComposeDocument(
      content,
      COMPOSE_PATH
    );
    expect(result[0].services).toEqual(["web", "worker"]);
  });

  it("skips external secrets (no file)", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - ext_secret",
      "secrets:",
      "  ext_secret:",
      "    external: true",
      "",
    ].join("\n");
    const { secrets: result } = parseComposeDocument(
      content,
      COMPOSE_PATH
    );
    expect(result).toHaveLength(0);
  });

  it("rejects long-form service secret references", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - source: db_password",
      "secrets:",
      "  db_password:",
      "    file: ./secrets/db_password.txt",
      "",
    ].join("\n");
    expect(() => parseComposeDocument(content, COMPOSE_PATH)).toThrow(
      ValidationError
    );
  });

  it("rejects non-list service secrets sections", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets: db_password",
      "secrets:",
      "  db_password:",
      "    file: ./secrets/db_password.txt",
      "",
    ].join("\n");
    expect(() => parseComposeDocument(content, COMPOSE_PATH)).toThrow(
      ValidationError
    );
  });

  it("rejects references to undefined top-level secrets", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - ghost",
      "secrets:",
      "  db_password:",
      "    file: ./secrets/db_password.txt",
      "",
    ].join("\n");
    expect(() => parseComposeDocument(content, COMPOSE_PATH)).toThrow(
      ValidationError
    );
  });

  it("handles secrets not used by any service", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "secrets:",
      "  unused:",
      "    file: ./secrets/unused.txt",
      "",
    ].join("\n");
    const { secrets: result } = parseComposeDocument(
      content,
      COMPOSE_PATH
    );
    expect(result).toHaveLength(1);
    expect(result[0].services).toEqual([]);
  });

  it("resolves relative secret paths against the compose directory", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - db_password",
      "secrets:",
      "  db_password:",
      "    file: ./secrets/db_password.txt",
      "",
    ].join("\n");
    const { secrets: result } = parseComposeDocument(
      content,
      "/data/repos/abc/stacks/myapp/docker-compose.yaml"
    );
    expect(result[0].filePath).toBe(
      "/data/repos/abc/stacks/myapp/secrets/db_password.txt"
    );
  });

  it("rejects absolute secret paths outside allowed roots", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - db_password",
      "secrets:",
      "  db_password:",
      "    file: /run/secrets/db_password",
      "",
    ].join("\n");
    expect(() => parseComposeDocument(content, COMPOSE_PATH)).toThrow(
      ValidationError
    );
  });

  it("accepts homelab-style absolute secret paths under the default root", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - admin_password",
      "secrets:",
      "  admin_password:",
      "    file: /opt/stacks/grafana/admin-password.txt",
      "",
    ].join("\n");
    const { secrets: result } = parseComposeDocument(
      content,
      COMPOSE_PATH
    );
    expect(result[0].filePath).toBe(
      "/opt/stacks/grafana/admin-password.txt"
    );
  });

  it("rejects relative secret paths that escape the stack directory", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    secrets:",
      "      - db_password",
      "secrets:",
      "  db_password:",
      "    file: ../other/db_password.txt",
      "",
    ].join("\n");
    expect(() => parseComposeDocument(content, COMPOSE_PATH)).toThrow(
      ValidationError
    );
  });

  it("rejects secret paths that escape the stack directory via symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "laber-secret-symlink-"));
    try {
      const stackDir = join(root, "stack");
      const outsideDir = join(root, "outside");
      mkdirSync(stackDir);
      mkdirSync(outsideDir);
      writeFileSync(join(outsideDir, "target.txt"), "outside");
      symlinkSync(outsideDir, join(stackDir, "linked"));
      symlinkSync(
        join(outsideDir, "target.txt"),
        join(stackDir, "leaf.txt")
      );
      const composePath = join(stackDir, "docker-compose.yaml");
      const content = (file: string) =>
        [
          "services:",
          "  web:",
          "    image: nginx:latest",
          "    secrets:",
          "      - db_password",
          "secrets:",
          "  db_password:",
          `    file: ${file}`,
          "",
        ].join("\n");

      expect(() =>
        parseComposeDocument(content("./linked/target.txt"), composePath)
      ).toThrow(ValidationError);
      expect(() =>
        parseComposeDocument(content("./leaf.txt"), composePath)
      ).toThrow(ValidationError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("parseComposeDocument", () => {
  it("parses a valid compose document", () => {
    const { doc: compose } = parseComposeDocument(
      "services:\n  web:\n    image: nginx:latest\n"
    );
    expect(Object.keys(compose.services)).toEqual(["web"]);
    expect(compose.services.web.image).toBe("nginx:latest");
  });

  it("rejects YAML syntax errors", () => {
    expect(() => parseComposeDocument("{unclosed: [")).toThrow(
      ValidationError
    );
  });

  it("rejects documents without a services section", () => {
    expect(() => parseComposeDocument("version: '3'\n")).toThrow(
      "missing 'services' section"
    );
  });

  it("rejects non-object services", () => {
    expect(() =>
      parseComposeDocument("services: just-a-string\n")
    ).toThrow(ValidationError);
  });

  it("rejects non-object service entries", () => {
    expect(() =>
      parseComposeDocument("services:\n  web: just-a-string\n")
    ).toThrow(ValidationError);
  });

  it("rejects malformed secrets envelopes the save gate must catch", () => {
    expect(() =>
      parseComposeDocument(
        "services:\n  web:\n    image: nginx:latest\nsecrets: not-a-map\n"
      )
    ).toThrow(/secrets/);
  });

  it("names the offending path for shape failures (not a generic services line)", () => {
    expect(() =>
      parseComposeDocument(
        "services:\n  web:\n    image: nginx:latest\nsecrets: not-a-map\n"
      )
    ).toThrow("Invalid compose file: secrets:");
    expect(() => parseComposeDocument("version: '3'\n")).toThrow(
      "missing 'services' section"
    );
  });

  it("tolerates exotic but valid shapes (numeric ports, extension fields)", () => {
    const { doc: compose } = parseComposeDocument(
      [
        "services:",
        "  web:",
        "    image: nginx:latest",
        "    ports:",
        "      - 8080",
        "    x-custom:",
        "      anything: true",
        "",
      ].join("\n")
    );
    expect(compose.services.web.image).toBe("nginx:latest");
  });

  it("keeps networks and secrets visible to deploy-side extractors", () => {
    const { doc } = parseComposeDocument(
      [
        "services:",
        "  web:",
        "    image: nginx:latest",
        "networks:",
        "  proxy:",
        "    name: traefik-net",
        "    external: true",
        "secrets:",
        "  mysecret:",
        "    file: ./mysecret.txt",
        "",
      ].join("\n")
    );
    expect(doc.networks?.proxy?.name).toBe("traefik-net");
    expect(doc.secrets?.mysecret?.file).toBe("./mysecret.txt");
  });
});

describe("loadComposeDocument", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "laber-deploy-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("parses networks and secrets from a single read", () => {
    const content = [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "networks:",
      "  proxy:",
      "    name: traefik-net",
      "    external: true",
      "",
    ].join("\n");
    const filePath = join(tempDir, "docker-compose.yaml");
    writeFileSync(filePath, content, "utf-8");

    const { doc } = loadComposeDocument(filePath, { rootDir: tempDir });
    expect(doc.services.web.image).toBe("nginx:latest");
    expect(extractNetworkName(doc)).toBe("traefik-net");
  });

  it("returns raw text alongside the parsed doc", () => {
    const content = "services:\n  web:\n    image: nginx:latest\n";
    const filePath = join(tempDir, "docker-compose.yaml");
    writeFileSync(filePath, content, "utf-8");

    const { raw, doc } = loadComposeDocument(filePath, {
      rootDir: tempDir,
    });
    expect(raw).toBe(content);
    expect(doc.services.web.image).toBe("nginx:latest");
  });

  it("throws a ValidationError for a missing services section", () => {
    const filePath = join(tempDir, "docker-compose.yaml");
    writeFileSync(filePath, "version: '3'\n", "utf-8");

    expect(() =>
      loadComposeDocument(filePath, { rootDir: tempDir })
    ).toThrow(ValidationError);
  });

  it("rejects a compose file symlink escaping the root", () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "laber-outside-"));
    try {
      const target = join(outsideDir, "target.yaml");
      writeFileSync(target, "services:\n  web:\n    image: nginx\n");
      const link = join(tempDir, "docker-compose.yaml");
      symlinkSync(target, link);

      expect(() =>
        loadComposeDocument(link, { rootDir: tempDir })
      ).toThrow(ValidationError);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
