import "../setup";
import { describe, it, expect } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  getRepoDir,
  getComposePath,
  DATA_DIR,
} from "../../src/lib/config";
import { ValidationError } from "../../src/lib/errors";

describe("DATA_DIR", () => {
  it("is defined as a string", () => {
    expect(DATA_DIR).toBeDefined();
    expect(typeof DATA_DIR).toBe("string");
  });
});

describe("getRepoDir", () => {
  it("returns path under DATA_DIR/repos/{repoId}", () => {
    const result = getRepoDir("repo-123");
    expect(result).toBe(resolve(DATA_DIR, "repos", "repo-123"));
  });

  it("handles repo IDs with special characters", () => {
    const result = getRepoDir("my_repo-with.dots");
    expect(result).toBe(resolve(DATA_DIR, "repos", "my_repo-with.dots"));
  });
});

describe("getComposePath", () => {
  it("returns path under DATA_DIR/repos/{repoId}/{relativePath}/{composeFile}", () => {
    const result = getComposePath(
      "repo-1",
      "stacks/app",
      "docker-compose.yaml"
    );
    expect(result).toBe(
      resolve(
        DATA_DIR,
        "repos",
        "repo-1",
        "stacks/app",
        "docker-compose.yaml"
      )
    );
  });

  it("handles empty relative path", () => {
    const result = getComposePath("repo-1", "", "compose.yml");
    expect(result).toBe(
      resolve(DATA_DIR, "repos", "repo-1", "compose.yml")
    );
  });

  it("handles different compose file names", () => {
    const result = getComposePath("repo-1", "path", "docker-compose.yml");
    expect(result).toBe(
      resolve(DATA_DIR, "repos", "repo-1", "path", "docker-compose.yml")
    );
  });

  it("rejects traversal out of the repository root", () => {
    expect(() =>
      getComposePath("repo-1", "../escape", "compose.yaml")
    ).toThrow(ValidationError);
    expect(() =>
      getComposePath("repo-1", "stacks/app", "../../../escape.yaml")
    ).toThrow(ValidationError);
  });

  it("rejects a compose file symlink escaping the repository root", () => {
    const repoId = "symlink-compose-repo";
    const stackDir = join(getRepoDir(repoId), "stacks", "evil");
    mkdirSync(stackDir, { recursive: true });
    const outsideDir = mkdtempSync(join(tmpdir(), "laber-confine-"));
    try {
      const target = join(outsideDir, "escape.yaml");
      writeFileSync(target, "services: {}\n", "utf-8");
      symlinkSync(target, join(stackDir, "compose.yaml"));
      expect(() =>
        getComposePath(repoId, join("stacks", "evil"), "compose.yaml")
      ).toThrow(ValidationError);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(getRepoDir(repoId), { recursive: true, force: true });
    }
  });
});
