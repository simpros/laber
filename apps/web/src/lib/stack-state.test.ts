import { describe, expect, it } from "bun:test";
import type { StackStateWire } from "@laber/api-client";
import {
  lastDeployError,
  pendingChanges,
  redeployPlan,
  stackHeadline,
  stackLine,
  stackPrimaryAction,
  type StackLike,
} from "./stack-state";
import { stackState, testCommit } from "./stack-fixtures";

const two = [testCommit("aaaaaaa", "a"), testCommit("bbbbbbb", "b")];
const stack = (
  overrides: Partial<StackLike> = {},
  state: Partial<StackStateWire> = {}
): StackLike => ({
  status: "deployed",
  pinnedCommit: null,
  presentInMain: true,
  state: stackState(state),
  ...overrides,
});
const pinnedCommit = "5c9d1aa".padEnd(40, "0");
const undeployed = {
  deployedCommit: null,
  deployedShortSha: null,
  deployedAt: null,
};

describe("stack state", () => {
  const cases: [string, StackLike, string, string, string][] = [
    [
      "never deployed",
      stack({ status: "discovered" }, undeployed),
      "Not deployed",
      "Found in the repository",
      "Deploy",
    ],
    [
      "failed with nothing new",
      stack({ status: "error" }),
      "Deploy failed",
      "Previous version still running. Nothing new to apply",
      "Redeploy",
    ],
    [
      "failed with pending commits",
      stack({ status: "error" }, { pendingCommits: two.slice(0, 1) }),
      "Deploy failed",
      "Previous version still running. 1 commit behind",
      "Redeploy",
    ],
    [
      "failed without any recorded deploy",
      stack({ status: "error" }, undeployed),
      "Deploy failed",
      "Deployed commit not recorded",
      "Redeploy",
    ],
    [
      "stopped",
      stack({ status: "stopped" }),
      "Stopped",
      "Nothing to apply",
      "Start",
    ],
    [
      "stopped with pending commits",
      stack({ status: "stopped" }, { pendingCommits: two }),
      "Stopped",
      "2 commits behind",
      "Redeploy",
    ],
    [
      "commits, compose, env and secrets",
      stack(
        {},
        {
          pendingCommits: two,
          composeChanged: true,
          envChanged: ["A"],
          secretsChanged: ["b"],
        }
      ),
      "Update available",
      "2 commits behind, compose, env and secrets changed",
      "Redeploy",
    ],
    [
      "newer image only",
      stack({}, { newerImages: ["grafana", "loki"] }),
      "Update available",
      "Newer image for grafana and loki, no source change",
      "Redeploy",
    ],
    [
      "env and image",
      stack({}, { envChanged: ["A"], newerImages: ["grafana"] }),
      "Update available",
      "Env changed, newer image for grafana",
      "Redeploy",
    ],
    [
      "pin ahead of the deployed commit",
      stack({ pinnedCommit }, { pendingCommits: two }),
      "Update available",
      "2 commits up to the pin",
      "Redeploy",
    ],
    [
      "pin behind the deployed commit",
      stack({ pinnedCommit }, { targetBehindBy: 7, composeChanged: true }),
      "Update available",
      "Pin goes back 7 commits, compose changed",
      "Redeploy",
    ],
    [
      "deployed commit not recorded",
      stack({}, undeployed),
      "Update available",
      "Deployed commit not recorded",
      "Redeploy",
    ],
    [
      "pinned behind main",
      stack({ pinnedCommit }, { behindMain: 1 }),
      "Pinned",
      "Main is 1 commit ahead",
      "Restart",
    ],
    [
      "pinned level with main",
      stack({ pinnedCommit }, { behindMain: 0 }),
      "Pinned",
      "Level with main",
      "Restart",
    ],
    [
      "pinned and gone from main",
      stack({ pinnedCommit, presentInMain: false }, { behindMain: 2 }),
      "Pinned",
      "Folder no longer in main",
      "Restart",
    ],
    ["running", stack(), "Running", "Nothing to apply", "Restart"],
    [
      "only unsynced commits on origin",
      stack({}, { incomingCommits: two }),
      "Running",
      "Nothing to apply",
      "Restart",
    ],
  ];
  for (const [title, input, label, line, action] of cases) {
    it(title, () => {
      expect(stackHeadline(input).label).toBe(label);
      expect(stackLine(input)).toBe(line);
      expect(stackPrimaryAction(input).label).toBe(action);
    });
  }

  it("stays neutral without a state", () => {
    const input = stack({ state: undefined });
    expect(stackHeadline(input)).toEqual({
      label: "State unknown",
      tone: "neutral",
      marker: "ring",
    });
    expect(stackPrimaryAction(input).label).toBe("Restart");
  });
});

describe("redeployPlan", () => {
  const plan = (state: Partial<StackStateWire>, pin?: string) =>
    redeployPlan(
      stack({ pinnedCommit: pin ?? null }),
      stackState(state),
      "main"
    );

  it("puts incoming commits ahead of the local ones", () => {
    const incomingCommits = [testCommit("ccccccc", "c")];
    const result = plan({
      incomingCommits,
      pendingCommits: two,
      envChanged: ["A"],
    });
    expect(result.changes.commits).toEqual([...incomingCommits, ...two]);
    expect(result.changes.compose).toBe(true);
    expect(result.lead).toBe(
      "Apply 3 commits from main. Compose and env changed."
    );
  });

  it("leaves incoming commits out for a pinned stack", () => {
    const result = plan(
      { incomingCommits: two, targetBehindBy: 7, composeChanged: true },
      pinnedCommit
    );
    expect(result.changes.commits).toEqual([]);
    expect(result.lead).toBe("Apply the pin, 7 commits back.");
  });

  it("words image, config and repeat redeploys", () => {
    expect(plan({ newerImages: ["grafana"] }).lead).toBe(
      "Apply the newer image."
    );
    expect(plan({ envChanged: ["A"] }).lead).toBe(
      "Apply the changed env."
    );
    expect(plan({}).lead).toBe("Apply the current source again.");
  });
});

describe("pendingChanges", () => {
  it("counts what the state line counts, without unsynced commits", () => {
    expect(
      pendingChanges(
        stack({}, { pendingCommits: two, incomingCommits: two })
      )?.commits
    ).toEqual(two);
    expect(pendingChanges(stack({}, { incomingCommits: two }))).toBeNull();
    expect(
      pendingChanges(
        stack({ status: "discovered" }, { newerImages: ["web"] })
      )
    ).toBeNull();
  });
});

describe("lastDeployError", () => {
  const log = (action: string, status: string, output: string | null) => ({
    action,
    status,
    output,
  });

  it("picks the telling line of the newest failed run", () => {
    expect(
      lastDeployError([
        log("restart", "error", "Error: restart"),
        log(
          "redeploy",
          "error",
          "Pulling web\nError response from daemon: no such image\n\nCompose pull failed for web\n"
        ),
        log("deploy", "error", "Error: older"),
      ])
    ).toBe("Error response from daemon: no such image");
  });

  it("falls back to the last line, then to nothing", () => {
    expect(
      lastDeployError([log("deploy", "error", "a\nCannot deploy: b\n")])
    ).toBe("Cannot deploy: b");
    expect(lastDeployError([log("deploy", "error", null)])).toBeNull();
    expect(lastDeployError([log("deploy", "success", "ok")])).toBeNull();
  });
});
