import { describe, it, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import StackServices, { type ServiceInfo } from "./StackServices";

function service(route: ServiceInfo["traefikRoute"]): ServiceInfo {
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
