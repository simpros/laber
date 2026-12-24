import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BackupDestinationWire } from "@laber/api-client";
import BackupDestinationDrawer from "./BackupDestinationDrawer";

const originalFetch = globalThis.fetch;
type Captured = {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
};
let requests: Captured[] = [];

beforeEach(() => {
  requests = [];
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    const text = await request.clone().text();
    const body = text
      ? (JSON.parse(text) as Record<string, unknown>)
      : null;
    requests.push({ url: request.url, method: request.method, body });
    if (request.url.includes("/test")) {
      return Response.json({
        ok: false,
        message: "S3 connection failed: denied",
      });
    }
    return Response.json({
      destination: {
        id: "dest-1",
        kind: "s3",
        name: "offsite",
        config: { endpoint: "https://s3.example.com", bucket: "backups" },
        hasSecret: true,
        hasSessionToken: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function wrap(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
}

describe("BackupDestinationDrawer", () => {
  it("creates an S3 destination from the drawer fields", async () => {
    wrap(
      <BackupDestinationDrawer
        destination={null}
        onClose={() => {}}
        onSaved={() => {}}
      />
    );
    fireEvent.change(document.getElementById("backup-destination-name")!, {
      target: { value: "offsite" },
    });
    fireEvent.change(
      document.getElementById("backup-destination-endpoint")!,
      { target: { value: "https://s3.example.com" } }
    );
    fireEvent.change(
      document.getElementById("backup-destination-bucket")!,
      { target: { value: "backups" } }
    );
    fireEvent.change(
      document.getElementById("backup-destination-access-key")!,
      { target: { value: "AK" } }
    );
    fireEvent.change(
      document.getElementById("backup-destination-secret-key")!,
      { target: { value: "SK" } }
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Create destination" })
    );
    await waitFor(() =>
      expect(
        requests.some(
          (r) =>
            r.method === "POST" &&
            r.url.includes("/api/backups/destinations")
        )
      ).toBe(true)
    );
    const post = requests.find(
      (r) =>
        r.method === "POST" && r.url.includes("/api/backups/destinations")
    );
    expect(post?.body).toMatchObject({
      kind: "s3",
      name: "offsite",
      config: {
        endpoint: "https://s3.example.com",
        bucket: "backups",
        accessKeyId: "AK",
        secretAccessKey: "SK",
        pathStyle: true,
      },
    });
  });

  it("keeps stored secrets on edit and reports test connection result", async () => {
    const destination: BackupDestinationWire = {
      id: "dest-1",
      kind: "s3",
      name: "offsite",
      config: {
        endpoint: "https://s3.example.com",
        bucket: "backups",
        region: "us-east-1",
        accessKeyId: "AK",
        pathStyle: true,
      },
      hasSecret: true,
      hasSessionToken: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    wrap(
      <BackupDestinationDrawer
        destination={destination}
        onClose={() => {}}
        onSaved={() => {}}
      />
    );
    const secret = document.getElementById(
      "backup-destination-secret-key"
    ) as HTMLInputElement;
    expect(secret.placeholder).toContain("stored secret");
    fireEvent.change(
      document.getElementById("backup-destination-bucket")!,
      { target: { value: "backups-2" } }
    );
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(requests.some((r) => r.method === "PUT")).toBe(true)
    );
    const put = requests.find((r) => r.method === "PUT");
    expect(
      (put?.body?.config as Record<string, unknown>).secretAccessKey
    ).toBeUndefined();

    fireEvent.click(
      screen.getByRole("button", { name: "Test connection" })
    );
    await waitFor(() =>
      expect(screen.getByText(/S3 connection failed: denied/)).toBeTruthy()
    );
    const testRequest = requests.find((r) =>
      r.url.includes("/api/backups/destinations/dest-1/test")
    );
    expect(testRequest?.method).toBe("POST");
  });
});
