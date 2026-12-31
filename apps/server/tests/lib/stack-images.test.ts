import { describe, expect, it } from "bun:test";
import { imageCommands } from "../../src/libs/stack-images";

const commands = (services: unknown, rebuild = false) =>
  imageCommands(JSON.stringify({ services }), {
    projectName: "shop",
    rebuild,
  });

const build = { context: "/srv/shop", dockerfile: "Dockerfile" };

describe("imageCommands", () => {
  it("pulls every service when no image is shared with a build", () => {
    expect(commands({ web: { image: "nginx" } }, true)).toEqual([
      ["pull", "--ignore-buildable"],
    ]);
    expect(commands({ web: { image: "a", build } })).toEqual([
      ["pull", "--ignore-buildable"],
    ]);
  });

  it("leaves out services that use an image another service builds", () => {
    expect(
      commands(
        {
          web: { image: "local/app", build },
          worker: { image: "local/app:latest" },
          other: { image: "local/app:2" },
          db: { image: "registry:5000/postgres" },
        },
        true
      )
    ).toEqual([
      ["pull", "--ignore-buildable", "web", "other", "db"],
      ["build"],
    ]);
  });

  it("knows the default image name of a build without one", () => {
    expect(
      commands({ web: { build }, worker: { image: "shop-web" } })
    ).toEqual([["pull", "--ignore-buildable", "web"]]);
  });

  it("does not quote an unreadable config", () => {
    expect(() =>
      imageCommands("hunter2", { projectName: "shop", rebuild: false })
    ).toThrow("Could not read the resolved compose configuration");
  });
});
