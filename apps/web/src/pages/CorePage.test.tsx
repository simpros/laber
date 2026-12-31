import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CORE_KEY_ENTRIES } from "@/lib/core-key-meta";
import CorePage from "./CorePage";

class StubEventSource {
  static instances: StubEventSource[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    StubEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }
}

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;

let state: string | null;
let isConfigured: boolean;
let hasComposeFile: boolean;
let snapshot: () => Response;
let posts: string[];
let finishPost: () => void;

beforeEach(() => {
  state = "running";
  isConfigured = true;
  hasComposeFile = true;
  snapshot = () => Response.json({ logs: "recent line" });
  posts = [];
  StubEventSource.instances = [];
  globalThis.EventSource =
    StubEventSource as unknown as typeof EventSource;
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "POST") {
      posts.push(path);
      await new Promise<void>((resolve) => {
        finishPost = resolve;
      });
      return Response.json({ output: "ok" });
    }
    if (path === "/api/core/dynamic") return Response.json({ files: [] });
    if (path === "/api/core/logs") return snapshot();
    return Response.json({
      config: Object.fromEntries(
        CORE_KEY_ENTRIES.map(({ key }) => [
          key,
          { value: "", isSecret: false, hasValue: false },
        ])
      ),
      coreServices: state
        ? [
            {
              name: "laber-reverse-proxy",
              image: "traefik:v3.8.2",
              status: "",
              state,
            },
          ]
        : [],
      isConfigured,
      hasComposeFile,
    });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource;
});

async function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <CorePage />
    </QueryClientProvider>
  );
  await screen.findByRole("button", { name: "View logs" });
}

const button = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const has = (name: string) =>
  screen.queryByRole("button", { name }) !== null;
const visible = () =>
  ["Pull image", "Start", "Restart", "Stop"].filter((name) => has(name));

describe("CorePage status actions", () => {
  it("hides Start while Traefik is running", async () => {
    await renderPage();
    expect(visible()).toEqual(["Pull image", "Restart", "Stop"]);
  });

  it("keeps a crash-looping container stoppable", async () => {
    state = "restarting";
    await renderPage();
    expect(visible()).toEqual(["Pull image", "Start", "Restart", "Stop"]);
  });

  it("starts a stopped stack and refreshes the status", async () => {
    state = null;
    await renderPage();
    expect(visible()).toEqual(["Pull image", "Start"]);
    expect(screen.getByText("No Traefik container found")).toBeTruthy();

    fireEvent.click(button("Start"));
    await waitFor(() => expect(posts).toEqual(["/api/core/start"]));
    expect(button("Starting...").disabled).toBe(true);
    expect(button("Pull image").disabled).toBe(true);
    expect(button("Deploy Traefik").disabled).toBe(true);
    expect(button("View logs").disabled).toBe(false);

    state = "running";
    act(() => finishPost());
    await screen.findByText("laber-reverse-proxy");
    expect(visible()).toEqual(["Pull image", "Restart", "Stop"]);
  });

  it("shows Pull as pending", async () => {
    await renderPage();
    fireEvent.click(button("Pull image"));
    await waitFor(() => expect(posts).toEqual(["/api/core/pull"]));
    expect(button("Pulling...").disabled).toBe(true);
    expect(button("Stop").disabled).toBe(true);
    act(() => finishPost());
    await screen.findByText(/Pull finished/);
    expect(button("Pull image").disabled).toBe(false);
  });

  it("disables Start and Pull before the first deploy", async () => {
    state = null;
    hasComposeFile = false;
    await renderPage();
    expect(screen.getByText("Traefik is not deployed yet")).toBeTruthy();
    expect(button("Start").disabled).toBe(true);
    expect(button("Pull image").disabled).toBe(true);
    expect(button("Deploy Traefik").disabled).toBe(false);
  });

  it("disables only Start when the config is incomplete", async () => {
    state = null;
    isConfigured = false;
    await renderPage();
    expect(button("Start").disabled).toBe(true);
    expect(button("Pull image").disabled).toBe(false);
  });
});

describe("CorePage logs", () => {
  async function openLogs() {
    await renderPage();
    fireEvent.click(button("View logs"));
    const dialog = screen.getByRole("dialog", { name: "Traefik logs" });
    return {
      dialog,
      output: () => dialog.querySelector("pre")!.textContent,
      source: StubEventSource.instances[0]!,
    };
  }

  it("follows live output and closes the stream with the drawer", async () => {
    const { dialog, output, source } = await openLogs();
    expect(source.url).toBe("/api/core/logs?follow=true&tail=100");
    act(() => {
      source.onopen?.();
      source.onmessage?.({ data: '"live line"' } as MessageEvent);
    });
    expect(within(dialog).getByText("Streaming")).toBeTruthy();
    await waitFor(() => expect(output()).toBe("live line"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(source.closed).toBe(true);
  });

  it("falls back to a snapshot and can retry", async () => {
    const { dialog, output, source } = await openLogs();
    act(() => source.onerror?.());
    await waitFor(() => expect(output()).toBe("recent line"));
    expect(within(dialog).getByRole("status").textContent).toContain(
      "Live logs unavailable"
    );
    fireEvent.click(button("Retry live logs"));
    await waitFor(() => expect(StubEventSource.instances).toHaveLength(2));
    expect(has("Retry live logs")).toBe(false);
  });

  it("explains when no Traefik container exists", async () => {
    snapshot = () =>
      Response.json(
        {
          type: "NOT_FOUND",
          code: "NOT_FOUND",
          title: "Not Found",
          status: 404,
          detail: "No Traefik container found",
        },
        { status: 404 }
      );
    const { dialog, output, source } = await openLogs();
    act(() => source.onerror?.());
    await within(dialog).findByText("No Traefik container found");
    expect(output()).toBe("No log output");
  });
});
