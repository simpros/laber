import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BackupJobWire, RecipeMeta } from "@laber/api-client";
import { queryKeys } from "@/lib/queries/actions";
import BackupJobDrawer, {
  buildRecipePresets,
  parseRetentionValue,
  retentionReadout,
  serializeRecipeConfig,
} from "./BackupJobDrawer";

const recipes: RecipeMeta[] = [
  {
    kind: "container-files",
    label: "Container files",
    description: "Captures container paths.",
    fields: [
      {
        name: "container",
        label: "Container",
        kind: "text",
        required: true,
      },
      {
        name: "paths",
        label: "Paths",
        kind: "string-list",
        required: true,
      },
    ],
  },
  {
    kind: "exec-export",
    label: "Exec export",
    description: "Runs an exporter in a container.",
    fields: [
      {
        name: "container",
        label: "Container",
        kind: "text",
        required: true,
      },
      {
        name: "argv",
        label: "Command",
        kind: "string-list",
        required: true,
      },
      {
        name: "outputPaths",
        label: "Output paths",
        kind: "string-list",
        required: true,
      },
      {
        name: "createOutputPaths",
        label: "Create output directories before export",
        kind: "boolean",
        required: false,
        defaultValue: true,
        help: "Creates each output path as a directory before running the command.",
      },
    ],
  },
];

const baseJob: BackupJobWire = {
  id: "job-1",
  stackId: "stack-1",
  stackName: "demo",
  destinationId: null,
  name: "nightly-documents",
  enabled: true,
  schedule: null,
  recipe: "container-files",
  config: {
    container: "demo-1",
    paths: ["/data"],
  },
  keepCount: null,
  keepDays: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastRun: null,
};

const originalFetch = globalThis.fetch;
type CapturedRequest = {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
};
let requests: CapturedRequest[] = [];

beforeEach(() => {
  requests = [];
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    const text = await request.clone().text();
    requests.push({
      url: request.url,
      method: request.method,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    });
    return Response.json({ job: baseJob });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("BackupJobDrawer helpers", () => {
  it("builds stack presets from matching images and container fallbacks", () => {
    const presets = buildRecipePresets({
      stackName: "homelab",
      services: [
        {
          name: "webserver",
          image: "ghcr.io/paperless-ngx/paperless-ngx:latest",
        },
        { name: "metrics", image: "grafana/grafana:11.2.0" },
        {
          name: "tsdb",
          image: "influxdb:2.7",
          containerName: "compose-influx",
        },
        { name: "metrics-2", image: "grafana/grafana:11.2.0" },
      ],
      containers: [
        {
          name: "live-paperless",
          image: "ghcr.io/paperless-ngx/paperless-ngx:latest",
        },
        { name: "live-grafana", image: "grafana/grafana:11.2.0" },
      ],
    });
    expect(presets.map((preset) => preset.id)).toEqual([
      "paperless",
      "grafana",
      "influxdb",
    ]);
    expect(presets[0]?.config).toEqual({
      container: "live-paperless",
      user: "paperless",
      argv: [
        "/usr/src/paperless/src/manage.py",
        "document_exporter",
        "/tmp/export",
      ],
      outputPaths: ["/tmp/export"],
      requirePaths: ["/tmp/export/manifest.json"],
      createOutputPaths: true,
    });
    expect(presets[1]?.config).toEqual({
      container: "live-grafana",
      paths: ["/var/lib/grafana", "/etc/grafana"],
      stop: ["live-grafana"],
    });
    expect(presets[2]?.config).toEqual({
      container: "compose-influx",
      argv: ["influx", "backup", "/tmp/influx-backup"],
      outputPaths: ["/tmp/influx-backup"],
      createOutputPaths: true,
    });

    const fallback = buildRecipePresets({
      stackName: "homelab",
      services: [{ name: "tsdb", image: "influxdb:2.7" }],
      containers: [],
    });
    expect(fallback[0]?.config.container).toBe("homelab-tsdb-1");
  });

  it("parses retention inputs and reports limits are not enforced yet", () => {
    expect(parseRetentionValue("5")).toBe(5);
    expect(parseRetentionValue("42")).toBe(42);
    for (const raw of ["", "0", "-1", "1.5", "abc", "01"]) {
      expect(parseRetentionValue(raw)).toBeNull();
    }
    expect(retentionReadout(5, null)).toBe(
      "Saves a limit of the last 5 runs — retention is not enforced yet."
    );
    expect(retentionReadout(1, 1)).toBe(
      "Saves limits of the last 1 run and archives up to 1 day old — retention is not enforced yet."
    );
    expect(retentionReadout(null, 7)).toBe(
      "Saves a limit of archives up to 7 days old — retention is not enforced yet."
    );
    expect(retentionReadout(null, null)).toBe(
      "No retention limit configured — archives are kept until removed manually."
    );
    expect(retentionReadout(5, null)).not.toContain("Keeps");
  });

  it("serializes string-list and boolean recipe fields", () => {
    const recipe = recipes[1]!;
    expect(
      serializeRecipeConfig(recipe, {
        container: "influxdb-1",
        argv: "influx\nbackup\n/tmp/influx-backup",
        outputPaths: "/tmp/influx-backup",
        createOutputPaths: "false",
      })
    ).toEqual({
      container: "influxdb-1",
      argv: ["influx", "backup", "/tmp/influx-backup"],
      outputPaths: ["/tmp/influx-backup"],
      createOutputPaths: false,
    });
    expect(
      serializeRecipeConfig(recipe, {
        container: "influxdb-1",
        argv: "influx",
        outputPaths: "/tmp/influx-backup",
        createOutputPaths: "true",
      }).createOutputPaths
    ).toBe(true);
  });
});

describe("BackupJobDrawer", () => {
  it("applies presets and edits boolean and retention inputs", async () => {
    const saved: BackupJobWire[] = [];
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    client.setQueryData(queryKeys.stack("demo"), {
      services: [
        {
          name: "webserver",
          image: "ghcr.io/paperless-ngx/paperless-ngx:latest",
        },
      ],
      containers: [
        {
          name: "live-paperless",
          image: "ghcr.io/paperless-ngx/paperless-ngx:latest",
        },
      ],
    });

    render(
      <QueryClientProvider client={client}>
        <BackupJobDrawer
          job={baseJob}
          recipes={recipes}
          destinations={[]}
          stacks={[{ id: "stack-1", name: "demo" }]}
          onClose={() => {}}
          onSaved={(job) => saved.push(job)}
        />
      </QueryClientProvider>
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Use Paperless preset" })
    );
    expect(
      (screen.getByLabelText("Recipe") as HTMLSelectElement).value
    ).toBe("exec-export");

    const createOutputPaths = document.getElementById(
      "backup-config-createOutputPaths"
    ) as HTMLInputElement;
    expect(createOutputPaths.checked).toBe(true);
    fireEvent.click(createOutputPaths);
    expect(createOutputPaths.checked).toBe(false);

    const keepCount = document.getElementById(
      "backup-job-keep-count"
    ) as HTMLInputElement;
    const keepDays = document.getElementById(
      "backup-job-keep-days"
    ) as HTMLInputElement;
    fireEvent.change(keepCount, { target: { value: "5" } });
    fireEvent.change(keepDays, { target: { value: "7" } });
    expect(
      screen.getByText(
        "Saves limits of the last 5 runs and archives up to 7 days old — retention is not enforced yet."
      )
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("PUT");
    expect(requests[0]?.url).toContain("/api/backups/jobs/job-1");
    expect(requests[0]?.body).toMatchObject({
      name: "nightly-documents",
      stackId: "stack-1",
      recipe: "exec-export",
      config: {
        container: "live-paperless",
        argv: [
          "/usr/src/paperless/src/manage.py",
          "document_exporter",
          "/tmp/export",
        ],
        outputPaths: ["/tmp/export"],
        createOutputPaths: false,
      },
      keepCount: 5,
      keepDays: 7,
    });
  });
});
