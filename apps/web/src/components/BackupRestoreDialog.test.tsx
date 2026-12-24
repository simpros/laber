import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BackupArtifactWire, BackupJobWire } from "@laber/api-client";
import BackupRestoreDialog from "./BackupRestoreDialog";

const originalFetch = globalThis.fetch;
let requests: Array<{
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}> = [];

const artifact: BackupArtifactWire = {
  id: "art-1",
  runId: "run-1",
  destinationId: "dest-1",
  destinationName: "offsite",
  destinationKind: "s3",
  key: "job/20260101/archive.tar.gz",
  bytes: 120,
  sha256: "a".repeat(64),
  manifest: {
    recipe: "container-files",
    createdAt: "2026-01-01T03:00:00.000Z",
  },
  createdAt: "2026-01-01T03:00:00.000Z",
  downloadUrl: "/api/backups/artifacts/art-1/download",
};

const job: BackupJobWire = {
  id: "job-1",
  stackId: "stack-1",
  stackName: "demo",
  destinationIds: ["dest-1"],
  destinations: [{ id: "dest-1", name: "offsite", kind: "s3" }],
  destinationNames: ["offsite"],
  name: "nightly-demo",
  enabled: true,
  schedule: null,
  recipe: "container-files",
  config: { container: "demo-1", paths: ["/data"] },
  keepCount: null,
  keepDays: null,
  backupBeforeDeploy: false,
  backupContinueOnFailure: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastRun: null,
};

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
    return Response.json({
      restore: {
        id: "restore-1",
        artifactId: "art-1",
        jobId: "job-1",
        status: "running",
        log: "",
        error: null,
        startedAt: "2026-01-01T03:05:00.000Z",
        finishedAt: null,
      },
    });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("BackupRestoreDialog", () => {
  it("names job, stack, archive and destination and requires confirmation", async () => {
    const started: string[] = [];
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    render(
      <QueryClientProvider client={client}>
        <BackupRestoreDialog
          artifact={artifact}
          job={job}
          onClose={() => {}}
          onStarted={(restore) => started.push(restore.id)}
        />
      </QueryClientProvider>
    );
    expect(screen.getAllByText("nightly-demo").length).toBeGreaterThan(0);
    expect(screen.getAllByText("demo").length).toBeGreaterThan(0);
    expect(screen.getAllByText("offsite").length).toBeGreaterThan(0);
    const confirm = screen.getByRole("button", {
      name: "Restore archive",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(started).toEqual(["restore-1"]));
    expect(requests[0]?.url).toContain(
      "/api/backups/artifacts/art-1/restore"
    );
    expect(requests[0]?.body).toEqual({ force: false });
  });
});
