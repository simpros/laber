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
import { discoverStacks } from "../../src/libs/git";

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "laber-git-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("discoverStacks", () => {
  it("returns empty array for empty directory", async () => {
    mkdirSync(join(tempDir, "stacks"));
    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toEqual([]);
  });

  it("returns empty array when stacks path does not exist", async () => {
    const result = await discoverStacks(tempDir, "nonexistent");
    expect(result).toEqual([]);
  });

  it("discovers stack with docker-compose.yaml", async () => {
    const stackDir = join(tempDir, "stacks", "myapp");
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "docker-compose.yaml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("myapp");
    expect(result[0].relativePath).toBe(join("stacks", "myapp"));
    expect(result[0].composeFile).toBe("docker-compose.yaml");
  });

  it("discovers stack with docker-compose.yml", async () => {
    const stackDir = join(tempDir, "stacks", "myapp");
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "docker-compose.yml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("myapp");
    expect(result[0].composeFile).toBe("docker-compose.yml");
  });

  it("prefers .yaml over .yml when both exist", async () => {
    const stackDir = join(tempDir, "stacks", "myapp");
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "docker-compose.yaml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );
    writeFileSync(
      join(stackDir, "docker-compose.yml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(1);
    expect(result[0].composeFile).toBe("docker-compose.yaml");
  });

  it("discovers stack with compose.yaml", async () => {
    const stackDir = join(tempDir, "stacks", "myapp");
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "compose.yaml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("myapp");
    expect(result[0].composeFile).toBe("compose.yaml");
  });

  it("discovers stack with compose.yml", async () => {
    const stackDir = join(tempDir, "stacks", "myapp");
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(
      join(stackDir, "compose.yml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(1);
    expect(result[0].composeFile).toBe("compose.yml");
  });

  it("honors Compose filename precedence when several exist", async () => {
    const stackDir = join(tempDir, "stacks", "myapp");
    mkdirSync(stackDir, { recursive: true });
    for (const file of [
      "docker-compose.yml",
      "docker-compose.yaml",
      "compose.yml",
      "compose.yaml",
    ]) {
      writeFileSync(
        join(stackDir, file),
        "services:\n  web:\n    image: nginx:latest\n"
      );
    }

    let result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(1);
    expect(result[0].composeFile).toBe("compose.yaml");

    rmSync(join(stackDir, "compose.yaml"));
    result = await discoverStacks(tempDir, "stacks");
    expect(result[0].composeFile).toBe("compose.yml");

    rmSync(join(stackDir, "compose.yml"));
    result = await discoverStacks(tempDir, "stacks");
    expect(result[0].composeFile).toBe("docker-compose.yaml");
  });

  it("ignores non-directory entries in the stacks path", async () => {
    mkdirSync(join(tempDir, "stacks"), { recursive: true });
    writeFileSync(join(tempDir, "stacks", "README.md"), "# Stacks");
    writeFileSync(join(tempDir, "stacks", "config.yaml"), "key: value");

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toEqual([]);
  });

  it("skips subdirectories without compose files", async () => {
    const stacksDir = join(tempDir, "stacks");
    mkdirSync(join(stacksDir, "valid-app"), { recursive: true });
    mkdirSync(join(stacksDir, "no-compose"), { recursive: true });
    writeFileSync(
      join(stacksDir, "valid-app", "docker-compose.yaml"),
      "services:\n  web:\n    image: nginx:latest\n"
    );
    writeFileSync(
      join(stacksDir, "no-compose", "README.md"),
      "# No compose here"
    );

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("valid-app");
  });

  it("skips stacks whose compose file symlink escapes the repository", async () => {
    const stackDir = join(tempDir, "stacks", "evil");
    mkdirSync(stackDir, { recursive: true });
    const outsideDir = mkdtempSync(join(tmpdir(), "laber-git-outside-"));
    try {
      const target = join(outsideDir, "compose.yaml");
      writeFileSync(
        target,
        "services:\n  web:\n    image: nginx:latest\n"
      );
      symlinkSync(target, join(stackDir, "compose.yaml"));

      const result = await discoverStacks(tempDir, "stacks");
      expect(result).toEqual([]);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("discovers multiple stacks", async () => {
    const stacksDir = join(tempDir, "stacks");
    for (const name of ["app-a", "app-b", "app-c"]) {
      mkdirSync(join(stacksDir, name), { recursive: true });
      writeFileSync(
        join(stacksDir, name, "docker-compose.yaml"),
        "services:\n  web:\n    image: nginx:latest\n"
      );
    }

    const result = await discoverStacks(tempDir, "stacks");
    expect(result).toHaveLength(3);
    const names = result.map((s) => s.name).sort();
    expect(names).toEqual(["app-a", "app-b", "app-c"]);
  });
});
