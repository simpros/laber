import { describe, it, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContainerInfo } from "@laber/api-client";
import StackServices, { type ServiceInfo } from "./StackServices";

function service(route?: ServiceInfo["traefikRoute"]): ServiceInfo {
  return {
    name: "grafana",
    image: "grafana/grafana:latest",
    ports: [],
    envVars: [],
    traefikRoute: route,
  };
}

describe("StackServices route label", () => {
  it("renders the full host and port without wildcard or spacing artifacts", () => {
    const html = renderToStaticMarkup(
      <StackServices
        containers={[]}
        services={[
          service({
            host: "grafana.${ROOT_DOMAIN}",
            subdomain: "grafana",
            port: 3000,
            routerName: "grafana",
          }),
        ]}
      />
    );
    expect(html).toContain("grafana.${ROOT_DOMAIN}:3000");
    expect(html).not.toContain(".*");
    expect(html).not.toContain(" :");
  });

  it("renders an unconfigured token host as escaped text", () => {
    const html = renderToStaticMarkup(
      <StackServices
        containers={[]}
        services={[
          service({
            host: '"><img src=x onerror=alert(1)>',
            subdomain: "",
            port: 8086,
            routerName: "evil",
          }),
        ]}
      />
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("StackServices rows", () => {
  const container = (
    name: string,
    serviceName: string,
    state = "running"
  ): ContainerInfo => ({
    id: name,
    name,
    image: "grafana/grafana:11",
    state,
    status: "Up 3 weeks (healthy)",
    createdAt: "2026-01-01T00:00:00.000Z",
    labels: { "com.docker.compose.service": serviceName },
    networks: [],
    ports: [{ host: 3000, container: 3000, protocol: "tcp" }],
  });
  const render = (
    containers: ContainerInfo[],
    services: ServiceInfo[]
  ) => {
    const list = document.createElement("div");
    list.innerHTML = renderToStaticMarkup(
      <StackServices containers={containers} services={services} />
    );
    return [...list.querySelectorAll("li")].map((li) => li.textContent);
  };

  it("lists created containers and the services without one", () => {
    const rows = render(
      [container("lab-grafana-1", "grafana")],
      [service(), { ...service(), name: "loki" }]
    );
    expect(rows).toEqual([
      "grafanagrafana/grafana:113000:3000Up 3 weeks (healthy)running",
      "lokigrafana/grafana:latestnot created",
    ]);
  });

  it("names replicas by container and shows other states", () => {
    const rows = render(
      [
        container("lab-grafana-1", "grafana"),
        container("lab-grafana-2", "grafana", "exited"),
      ],
      [service()]
    );
    expect(rows[0]).toStartWith("lab-grafana-1");
    expect(rows[1]).toStartWith("lab-grafana-2");
    expect(rows[1]).toEndWith("exited");
  });
});
