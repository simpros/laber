import { describe, expect, it } from "bun:test";
import { stackLifecycleActions } from "./stacks";

const actions = (isRunning: boolean, hasContainers: boolean) =>
  stackLifecycleActions(isRunning, hasContainers).map((a) => a.action);

describe("stackLifecycleActions", () => {
  it("offers Stop whenever containers are left to remove", () => {
    expect(actions(true, true)).toEqual(["pull", "restart", "stop"]);
    expect(actions(false, true)).toEqual(["pull", "deploy", "stop"]);
    expect(actions(false, false)).toEqual(["pull", "deploy"]);
  });
});
