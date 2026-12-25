import type { ContainerInfo } from "@laber/api-client";
import StateBadge from "@/components/StateBadge";
import type { StackHeadline } from "@/lib/stack-state";
import { containerTone } from "@/lib/utils";
import type { useStackDetail } from "@/lib/queries/stacks";

export type ServiceInfo = NonNullable<
  ReturnType<typeof useStackDetail>["data"]
>["services"][number];

type Row = {
  key: string;
  name: string;
  image: string;
  details: string[];
  headline: StackHeadline;
};

const NOT_CREATED: StackHeadline = {
  label: "not created",
  tone: "neutral",
  marker: "ring",
};

const serviceOf = (container: ContainerInfo) =>
  container.labels["com.docker.compose.service"] ?? container.name;

function routeOf(service: ServiceInfo | undefined): string[] {
  const route = service?.traefikRoute;
  if (!route) return [];
  return [route.port > 0 ? `${route.host}:${route.port}` : route.host];
}

function toRows(
  containers: ContainerInfo[],
  services: ServiceInfo[]
): Row[] {
  const created = containers.map(serviceOf);
  return [
    ...containers.map((container, i): Row => {
      const service = created[i];
      const replicated =
        created.indexOf(service) !== created.lastIndexOf(service);
      return {
        key: container.id,
        name: replicated ? container.name : service,
        image: container.image,
        details: [
          ...routeOf(services.find(({ name }) => name === service)),
          ...container.ports.map(
            (port) => `${port.host}:${port.container}`
          ),
          container.status,
        ],
        headline: {
          label: container.state,
          tone: containerTone(container.state),
          marker: "dot",
        },
      };
    }),
    ...services
      .filter((service) => !created.includes(service.name))
      .map((service): Row => ({
        key: `service-${service.name}`,
        name: service.name,
        image: service.image,
        details: routeOf(service),
        headline: NOT_CREATED,
      })),
  ];
}

export default function StackServices({
  containers,
  services,
}: {
  containers: ContainerInfo[];
  services: ServiceInfo[];
}) {
  const rows = toRows(containers, services);
  if (rows.length === 0) {
    return (
      <p className="text-text-muted text-sm">No service data available</p>
    );
  }
  return (
    <ul aria-label="Services" className="divide-border divide-y">
      {rows.map((row) => (
        <li
          key={row.key}
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 wrap-anywhere"
        >
          <div className="min-w-0">
            <p className="font-mono text-[13px] leading-[18px] font-medium">
              {row.name}
            </p>
            <p className="text-text-secondary font-mono text-xs">
              {row.image}
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            {row.details.map((detail) => (
              <span
                key={detail}
                className="text-text-secondary min-w-0 font-mono text-xs"
              >
                {detail}
              </span>
            ))}
            <StateBadge headline={row.headline} />
          </div>
        </li>
      ))}
    </ul>
  );
}
