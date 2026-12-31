import "../setup";
import { describe, expect, it } from "bun:test";
import { selectTraefikContainer } from "../../src/libs/traefik-container";

function container(
  name: string,
  state: string,
  service = "reverse-proxy"
) {
  return {
    Id: name,
    Names: [`/${name}`],
    State: state,
    Labels: { "com.docker.compose.service": service },
  };
}

describe("selectTraefikContainer", () => {
  it("selects a running Traefik from another compose project", () => {
    const old = container("main-reverse-proxy-1", "running");
    expect(selectTraefikContainer([old])).toBe(old);
  });

  it("ignores an exited laber Traefik", () => {
    const exited = container("laber-reverse-proxy", "exited");
    const old = container("main-reverse-proxy-1", "running");
    expect(selectTraefikContainer([exited])).toBeUndefined();
    expect(selectTraefikContainer([exited, old])).toBe(old);
  });

  it("prefers the laber Traefik when both are running", () => {
    const old = container("main-reverse-proxy-1", "running");
    const laber = container("laber-reverse-proxy", "running");
    expect(selectTraefikContainer([old, laber])).toBe(laber);
  });

  it("ignores running containers of other compose services", () => {
    const other = container("laber-reverse-proxy", "running", "web");
    expect(selectTraefikContainer([other])).toBeUndefined();
  });
});
