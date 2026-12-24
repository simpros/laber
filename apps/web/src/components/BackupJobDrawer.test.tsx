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
  destinationIds: [],
  destinations: [],
  destinationNames: [],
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
  backupBeforeDeploy: false,
  backupContinueOnFailure: false,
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
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/api/backups/schedule/preview") {
      const expression = url.searchParams.get("expression") ?? "";
      requests.push({
        url: request.url,
        method: request.method,
        body: null,
      });
      if (expression === "not a cron") {
        return Response.json({
          expression,
          valid: false,
          nextRun: null,
          error: "Invalid cron expression",
          timezone: "UTC",
        });
      }
      return Response.json({
        expression,
        valid: true,
        nextRun: "2026-12-25T03:00:00.000Z",
        error: null,
        timezone: "UTC",
      });
    }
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

  it("parses retention inputs and summarizes enforcement", () => {
    expect(parseRetentionValue("5")).toBe(5);
    expect(parseRetentionValue("42")).toBe(42);
    for (const raw of ["", "0", "-1", "1.5", "abc", "01"]) {
      expect(parseRetentionValue(raw)).toBeNull();
    }
    expect(retentionReadout(5, null)).toBe(
      "Keeps the last 5 runs; older archives are deleted after each successful run."
    );
    expect(retentionReadout(1, 1)).toBe(
      "Keeps the last 1 run and archives up to 1 day old; older archives are deleted after each successful run."
    );
    expect(retentionReadout(null, 7)).toBe(
      "Keeps archives up to 7 days old; older archives are deleted after each successful run."
    );
    expect(retentionReadout(null, null)).toBe(
      "No retention limit configured — archives are kept until removed manually."
    );
    expect(retentionReadout(5, null)).not.toContain("not enforced");
  });

  it("serializes nested restore config fields", () => {
    const recipe: RecipeMeta = {
      kind: "exec-export",
      label: "Exec export",
      description: "Runs an exporter.",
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
          name: "restore.argv",
          label: "Restore command",
          kind: "string-list",
          required: false,
        },
        {
          name: "restore.paths",
          label: "Restore paths",
          kind: "string-list",
          required: false,
        },
        {
          name: "restore.user",
          label: "Restore user",
          kind: "text",
          required: false,
        },
      ],
    };
    expect(
      serializeRecipeConfig(recipe, {
        container: "exporter-1",
        argv: "exporter\n/tmp/export",
        outputPaths: "/tmp/export",
        "restore.argv": "importer\n/tmp/import",
        "restore.paths": "/tmp/import",
        "restore.user": "importer",
      })
    ).toEqual({
      container: "exporter-1",
      argv: ["exporter", "/tmp/export"],
      outputPaths: ["/tmp/export"],
      restore: {
        argv: ["importer", "/tmp/import"],
        paths: ["/tmp/import"],
        user: "importer",
      },
    });
    expect(
      serializeRecipeConfig(recipe, {
        container: "exporter-1",
        argv: "exporter\n/tmp/export",
        outputPaths: "/tmp/export",
        "restore.argv": "",
        "restore.paths": "",
        "restore.user": "",
      })
    ).not.toHaveProperty("restore");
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
        "Keeps the last 5 runs and archives up to 7 days old; older archives are deleted after each successful run."
      )
    ).toBeTruthy();

    const schedule = document.getElementById(
      "backup-job-schedule"
    ) as HTMLInputElement;
    fireEvent.change(schedule, { target: { value: "0 3 * * *" } });
    await waitFor(() =>
      expect(screen.getByText(/Next run:/)).toBeTruthy()
    );
    expect(screen.getByText(/Dec 25, 2026, 3:00 AM \(UTC\)/)).toBeTruthy();
    fireEvent.change(schedule, { target: { value: "not a cron" } });
    await waitFor(() =>
      expect(screen.getByText(/Invalid schedule:/)).toBeTruthy()
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Save changes",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    fireEvent.change(schedule, { target: { value: "0 3 * * *" } });
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Save changes",
          }) as HTMLButtonElement
        ).disabled
      ).toBe(false)
    );

    const beforeDeploy = document.getElementById(
      "backup-job-before-deploy"
    ) as HTMLInputElement;
    const continueOnFailure = document.getElementById(
      "backup-job-continue-on-failure"
    ) as HTMLInputElement;
    fireEvent.click(beforeDeploy);
    fireEvent.click(continueOnFailure);

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    const saveRequests = requests.filter((request) =>
      request.url.includes("/api/backups/jobs/job-1")
    );
    expect(saveRequests).toHaveLength(1);
    expect(saveRequests[0]?.method).toBe("PUT");
    expect(saveRequests[0]?.url).toContain("/api/backups/jobs/job-1");
    expect(saveRequests[0]?.body).toMatchObject({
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
      schedule: "0 3 * * *",
      backupBeforeDeploy: true,
      backupContinueOnFailure: true,
    });
  });

  it("shows next run in the server timezone and accepts named cron fields", async () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "Europe/Vienna";
    try {
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Infinity },
          mutations: { retry: false },
        },
      });
      render(
        <QueryClientProvider client={client}>
          <BackupJobDrawer
            job={{
              ...baseJob,
              schedule: "0 3 * * MON-FRI",
              stackId: null,
            }}
            recipes={recipes}
            destinations={[]}
            stacks={[]}
            onClose={() => {}}
            onSaved={() => {}}
          />
        </QueryClientProvider>
      );

      expect(new Date("2026-12-25T03:00:00.000Z").getHours()).toBe(4);
      await waitFor(() =>
        expect(
          screen.getByText(/Dec 25, 2026, 3:00 AM \(UTC\)/)
        ).toBeTruthy()
      );
      expect(screen.queryByText(/4:00 AM/)).toBeNull();
      const previewRequest = requests.find((request) =>
        request.url.includes("/api/backups/schedule/preview")
      );
      expect(previewRequest?.url).toContain(
        encodeURIComponent("0 3 * * MON-FRI")
      );
      expect(
        (
          screen.getByRole("button", {
            name: "Save changes",
          }) as HTMLButtonElement
        ).disabled
      ).toBe(false);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe("BackupJobDrawer destinations", () => {
  it("selects multiple destinations and defaults to local when none selected", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    const destinations = [
      {
        id: "dest-local",
        kind: "local" as const,
        name: "local",
        config: {},
        hasSecret: false,
        hasSessionToken: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "dest-a",
        kind: "s3" as const,
        name: "offsite-a",
        config: {},
        hasSecret: true,
        hasSessionToken: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "dest-b",
        kind: "s3" as const,
        name: "offsite-b",
        config: {},
        hasSecret: true,
        hasSessionToken: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    render(
      <QueryClientProvider client={client}>
        <BackupJobDrawer
          job={baseJob}
          recipes={recipes}
          destinations={destinations}
          stacks={[]}
          onClose={() => {}}
          onSaved={() => {}}
        />
      </QueryClientProvider>
    );
    expect(screen.getByText(/No destination selected/)).toBeTruthy();
    const a = screen.getByRole("checkbox", { name: "offsite-a" });
    const b = screen.getByRole("checkbox", { name: "offsite-b" });
    fireEvent.click(a);
    fireEvent.click(b);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(requests.some((request) => request.method === "PUT")).toBe(
        true
      )
    );
    const put = requests.find((request) => request.method === "PUT");
    expect(put?.body?.destinationIds).toEqual(["dest-a", "dest-b"]);
  });

  it("keeps local and S3 destinations when saving an edited job", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    const destinations = [
      {
        id: "dest-local",
        kind: "local" as const,
        name: "local",
        config: {},
        hasSecret: false,
        hasSessionToken: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "dest-a",
        kind: "s3" as const,
        name: "offsite-a",
        config: {},
        hasSecret: true,
        hasSessionToken: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    render(
      <QueryClientProvider client={client}>
        <BackupJobDrawer
          job={{
            ...baseJob,
            destinationIds: ["dest-local", "dest-a"],
          }}
          recipes={recipes}
          destinations={destinations}
          stacks={[]}
          onClose={() => {}}
          onSaved={() => {}}
        />
      </QueryClientProvider>
    );
    expect(
      (screen.getByRole("checkbox", { name: "local" }) as HTMLInputElement)
        .checked
    ).toBe(true);
    expect(
      (
        screen.getByRole("checkbox", {
          name: "offsite-a",
        }) as HTMLInputElement
      ).checked
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(requests.some((request) => request.method === "PUT")).toBe(
        true
      )
    );
    const put = requests.find((request) => request.method === "PUT");
    expect(put?.body?.destinationIds).toEqual(["dest-local", "dest-a"]);
  });
});
