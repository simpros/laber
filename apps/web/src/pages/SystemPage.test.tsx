import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import SystemPage from "./SystemPage";

const originalFetch = globalThis.fetch;

let requests: string[];
let respond: (search: string) => Response | Promise<Response>;

const version = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    current: "0.2.0",
    latest: "0.2.0",
    updateAvailable: false,
    checkedAt: Date.now(),
    ...overrides,
  });

beforeEach(() => {
  requests = [];
  respond = () => version();
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const url = new URL(new Request(input, init).url);
    requests.push(url.pathname + url.search);
    return respond(url.search);
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <SystemPage />
    </QueryClientProvider>
  );
}

const loaded = () => screen.findByRole("heading", { name: "System" });
const statusText = () => screen.getByRole("status").textContent;

describe("SystemPage", () => {
  it("shows a skeleton, then an up-to-date version", async () => {
    renderPage();
    expect(screen.getByRole("status", { name: "Loading" })).toBeTruthy();
    await loaded();
    expect(screen.getAllByText("0.2.0")).toHaveLength(2);
    expect(statusText()).toBe("Up to date");
    expect(screen.getByText("Checked just now")).toBeTruthy();
    expect(requests).toEqual(["/api/system/version"]);
  });

  it("names both versions when an update is available", async () => {
    respond = () => version({ latest: "0.10.0", updateAvailable: true });
    renderPage();
    await loaded();
    expect(statusText()).toBe("Update available: 0.2.0 → 0.10.0");
  });

  it("keeps the running version when the registry check failed", async () => {
    respond = () =>
      version({ latest: null, error: "Could not reach the registry" });
    renderPage();
    await loaded();
    expect(screen.getByText("0.2.0")).toBeTruthy();
    expect(screen.getByText("Unknown")).toBeTruthy();
    expect(statusText()).toBe(
      "Could not check for updates: Could not reach the registry"
    );
  });

  it("shows an error when the version cannot be loaded", async () => {
    respond = () => Response.json({ error: "Boom" }, { status: 500 });
    renderPage();
    expect(await screen.findByText("Boom")).toBeTruthy();
  });

  it("forces a fresh check and shows its result", async () => {
    renderPage();
    await loaded();
    let finish!: (response: Response) => void;
    respond = () => new Promise((resolve) => (finish = resolve));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    const pending = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Checking...",
    });
    expect(pending.disabled).toBe(true);
    expect(statusText()).toBe("Up to date");
    await waitFor(() =>
      expect(requests).toEqual([
        "/api/system/version",
        "/api/system/version?refresh=1",
      ])
    );

    act(() => finish(version({ latest: "0.3.0", updateAvailable: true })));
    await screen.findByText("Update available: 0.2.0 → 0.3.0");
    expect(
      screen.getByRole("button", { name: "Check again" })
    ).toBeTruthy();
    expect(requests).toHaveLength(2);
  });

  it("reports a failed re-check without losing the versions", async () => {
    renderPage();
    await loaded();
    respond = () => Response.json({ error: "Boom" }, { status: 500 });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(statusText()).toBe("Boom"));
    expect(screen.getAllByText("0.2.0")).toHaveLength(2);
  });
});
