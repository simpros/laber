import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const WORKFLOW_PATH = join(
  import.meta.dir,
  "../.github/workflows/publish-image.yml"
);
const PUBLISH_PATH = join(
  import.meta.dir,
  "../.github/workflows/publish.yml"
);

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}

interface PublishWorkflow {
  jobs: {
    publish: {
      environment?: string;
      steps: WorkflowStep[];
    };
  };
}

const source = await Bun.file(WORKFLOW_PATH).text();
const workflow = Bun.YAML.parse(source) as PublishWorkflow;
const steps = workflow.jobs.publish.steps;

function stepRun(name: string): string {
  const step = steps.find((candidate) => candidate.name === name);
  if (!step?.run) throw new Error(`missing run step: ${name}`);
  return step.run;
}

function runShell(run: string, env: Record<string, string>, cwd: string) {
  return Bun.spawnSync(["bash", "-euo", "pipefail", "-c", run], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      ...env,
    },
  });
}

function git(args: string[], cwd: string): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.toString().trim();
}

async function withTempDir(body: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "laber-publish-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writePackages(
  dir: string,
  server: string,
  web: string = server
) {
  for (const [relative, version] of [
    ["apps/server/package.json", server],
    ["apps/web/package.json", web],
  ] as const) {
    const path = join(dir, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ version }));
  }
}

describe("publish workflow", () => {
  test("pushes the combined ghcr.io/simpros/laber image on laber tags", async () => {
    const trigger = Bun.YAML.parse(
      await readFile(PUBLISH_PATH, "utf8")
    ) as {
      on?: { push?: { tags?: string[] } };
      jobs?: {
        publish?: {
          uses?: string;
          with?: { dockerfile?: string };
        };
      };
    };
    expect(trigger.on?.push?.tags).toEqual(["laber@*"]);
    expect(trigger.jobs?.publish?.uses).toBe(
      "./.github/workflows/publish-image.yml"
    );
    expect(trigger.jobs?.publish?.with?.dockerfile).toBe("Dockerfile");

    const metadata = steps.find((step) => step.name === "Docker metadata");
    expect(metadata?.with?.images).toBe(
      "${{ env.REGISTRY }}/${{ github.repository }}"
    );
  });

  test("no run script interpolates GitHub expressions", () => {
    const runnerSteps = steps.filter(
      (step) => typeof step.run === "string"
    );
    expect(runnerSteps.length).toBeGreaterThan(0);
    for (const step of runnerSteps) {
      expect(step.run).not.toContain("${{");
    }
  });

  test("checkout drops the persisted token and gates on main ancestry", () => {
    const checkout = steps.find(
      (step) => step.uses === "actions/checkout@v4"
    );
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    const provenance = stepRun("Verify tag commit is reachable from main");
    expect(provenance).toContain(
      "git merge-base --is-ancestor HEAD refs/remotes/origin/main"
    );
    expect(workflow.jobs.publish.environment).toBe("publish");
  });

  test("extract version accepts semver suffixes and writes GITHUB_OUTPUT", async () => {
    await withTempDir(async (dir) => {
      const output = join(dir, "github-output");
      const result = runShell(
        stepRun("Extract version from tag"),
        {
          TAG_REF: "refs/tags/laber@1.2.3-rc.1+build.4",
          GITHUB_OUTPUT: output,
        },
        dir
      );
      expect(result.exitCode).toBe(0);
      expect(await readFile(output, "utf8")).toBe(
        "version=1.2.3-rc.1+build.4\n"
      );
    });
  });

  test("extract version rejects shell metacharacter and non-laber tags", async () => {
    await withTempDir(async (dir) => {
      const marker = join(dir, "injected");
      const refs = [
        `refs/tags/laber@0.1.0$(touch ${marker})`,
        `refs/tags/laber@0.1.0;touch ${marker}`,
        `refs/tags/laber@0.1.0\`touch ${marker}\``,
        `refs/tags/laber@0.1.0"; touch ${marker} #`,
        "refs/tags/api@0.1.0",
        "refs/tags/web@0.1.0",
      ];
      for (const ref of refs) {
        const output = join(dir, "github-output");
        const result = runShell(
          stepRun("Extract version from tag"),
          {
            TAG_REF: ref,
            GITHUB_OUTPUT: output,
          },
          dir
        );
        expect(result.exitCode).not.toBe(0);
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(output)).toBe(false);
      }
    });
  });

  test("verify version treats the tag version as data and checks both packages", async () => {
    await withTempDir(async (dir) => {
      const marker = join(dir, "injected");
      const malicious = `$(touch ${marker})`;
      const output = join(dir, "github-output");
      await writePackages(dir, malicious);

      const result = runShell(
        stepRun("Verify version matches package.json"),
        {
          TAG_VERSION: malicious,
          GITHUB_OUTPUT: output,
        },
        dir
      );
      expect(result.exitCode).toBe(0);
      expect(existsSync(marker)).toBe(false);

      await writePackages(dir, "1.2.3");
      const mismatch = runShell(
        stepRun("Verify version matches package.json"),
        {
          TAG_VERSION: "1.2.4",
          GITHUB_OUTPUT: output,
        },
        dir
      );
      expect(mismatch.exitCode).not.toBe(0);

      await writePackages(dir, "1.2.3", "1.2.4");
      const diverged = runShell(
        stepRun("Verify version matches package.json"),
        {
          TAG_VERSION: "1.2.3",
          GITHUB_OUTPUT: output,
        },
        dir
      );
      expect(diverged.exitCode).not.toBe(0);
    });
  });

  test("latest marker calculation compares versions safely", async () => {
    await withTempDir(async (dir) => {
      git(["init", "-q", "-b", "main"], dir);
      git(["config", "user.email", "test@example.com"], dir);
      git(["config", "user.name", "test"], dir);
      await writeFile(join(dir, "file.txt"), "x");
      git(["add", "file.txt"], dir);
      git(["commit", "-qm", "init"], dir);
      git(["tag", "laber@0.1.0"], dir);
      git(["tag", "laber@0.2.0"], dir);

      const marker = join(dir, "injected");
      const output = join(dir, "github-output");
      const malicious = `$(touch ${marker})`;
      const result = runShell(
        stepRun("Check if this is the highest version"),
        {
          VERSION: malicious,
          GITHUB_OUTPUT: output,
        },
        dir
      );
      expect(result.exitCode).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(await readFile(output, "utf8")).toBe("is_latest=false\n");
    });
  });

  test("provenance gate accepts main commits and rejects unmerged commits", async () => {
    await withTempDir(async (dir) => {
      git(["init", "-q", "-b", "main"], dir);
      git(["config", "user.email", "test@example.com"], dir);
      git(["config", "user.name", "test"], dir);
      await writeFile(join(dir, "file.txt"), "main");
      git(["add", "file.txt"], dir);
      git(["commit", "-qm", "main"], dir);
      const mainSha = git(["rev-parse", "HEAD"], dir);
      git(["update-ref", "refs/remotes/origin/main", mainSha], dir);

      const provenance = stepRun(
        "Verify tag commit is reachable from main"
      );
      const onMain = runShell(provenance, { GITHUB_SHA: mainSha }, dir);
      expect(onMain.exitCode).toBe(0);

      git(["checkout", "-qb", "feature"], dir);
      await writeFile(join(dir, "file.txt"), "feature");
      git(["commit", "-qam", "feature"], dir);
      const featureSha = git(["rev-parse", "HEAD"], dir);
      const unmerged = runShell(
        provenance,
        { GITHUB_SHA: featureSha },
        dir
      );
      expect(unmerged.exitCode).not.toBe(0);
      expect(unmerged.stdout.toString()).toContain(
        "not reachable from main"
      );
    });
  });
});
