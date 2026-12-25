import { describe, expect, it } from "bun:test";
import type { StackStatus } from "@laber/api-client";
import { stackState } from "@/lib/stack-fixtures";
import { stackLifecycleActions } from "./stacks";

const actions = (
  status: StackStatus,
  running: boolean,
  hasContainers: boolean,
  state = stackState()
) =>
  stackLifecycleActions(
    { status, state, pinnedCommit: null, presentInMain: true },
    { running, hasContainers }
  ).map((a) => a.action);

describe("stackLifecycleActions", () => {
  it("offers Stop whenever containers are left to remove", () => {
    expect(actions("deployed", true, true)).toEqual(["restart", "stop"]);
    expect(actions("deployed", false, true)).toEqual(["start", "stop"]);
    expect(actions("stopped", false, false)).toEqual(["start"]);
    expect(actions("discovered", false, false)).toEqual(["deploy"]);
  });

  it("offers Redeploy instead of Restart while something is pending", () => {
    const state = stackState({ envChanged: ["TZ"] });
    expect(actions("deployed", true, true, state)).toEqual([
      "redeploy",
      "stop",
    ]);
  });

  it("disables everything without a state", () => {
    const items = stackLifecycleActions(
      { status: "deployed", pinnedCommit: null, presentInMain: true },
      { running: true, hasContainers: true }
    );
    expect(items.map((item) => item.disabled)).toEqual([true, true]);
  });
});
