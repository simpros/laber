import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { updatePolling } from "@/lib/queries/system";
import SystemPage from "./SystemPage";

const originalFetch = globalThis.fetch;

let requests: string[];
let respond: (search: string) => Response | Promise<Response>;
let update: Record<string, unknown> | null;
let respondUpdate: () => Response | Promise<Response>;
let posted: unknown[];
let pinMode: "literal" | "env" | null;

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
  update = null;
  respondUpdate = () =>
    Response.json({ from: "0.2.0", to: "0.10.0" }, { status: 202 });
  posted = [];
  pinMode = "literal";
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/api/system/update/pin") {
      return Response.json({ pinMode });
    }
    if (url.pathname === "/api/system/update") {
      if (request.method === "GET") {
        return Response.json({
          update,
          logPath: "/opt/laber/data/system/update.log",
        });
      }
      posted.push(await request.json());
      return respondUpdate();
    }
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
    respond = () =>
      Response.json(
        {
          type: "INTERNAL_ERROR",
          code: "INTERNAL_ERROR",
          title: "Internal Server Error",
          status: 500,
          detail: "Boom",
        },
        { status: 500 }
      );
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
    respond = () =>
      Response.json(
        {
          type: "INTERNAL_ERROR",
          code: "INTERNAL_ERROR",
          title: "Internal Server Error",
          status: 500,
          detail: "Boom",
        },
        { status: 500 }
      );
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(statusText()).toBe("Boom"));
    expect(screen.getAllByText("0.2.0")).toHaveLength(2);
  });
});

describe("updating laber", () => {
  const polling = { ...updatePolling };
  const available = () =>
    version({ latest: "0.10.0", updateAvailable: true });
  const state = (overrides: Record<string, unknown> = {}) => ({
    from: "0.2.0",
    to: "0.10.0",
    startedAt: 2,
    status: "restarting",
    helper: "laber-update-0.10.0-2",
    ...overrides,
  });
  const updateButton = () =>
    screen.findByRole<HTMLButtonElement>("button", {
      name: "Update to 0.10.0",
    });
  const restarting = () => screen.findByText("Restarting laber → 0.10.0…");

  let reload: ReturnType<typeof spyOn<Location, "reload">>;

  beforeEach(() => {
    respond = available;
    updatePolling.intervalMs = 10;
    reload = spyOn(window.location, "reload").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    Object.assign(updatePolling, polling);
    reload.mockRestore();
  });

  async function startUpdate() {
    renderPage();
    fireEvent.click(await updateButton());
    fireEvent.click(screen.getByRole("button", { name: "Update laber" }));
  }

  it("offers nothing when laber is up to date", async () => {
    respond = () => version();
    renderPage();
    await loaded();
    expect(screen.queryByRole("button", { name: /^Update/ })).toBeNull();
  });

  it("asks before updating", async () => {
    renderPage();
    await screen.findByText(/uncommitted change/);
    fireEvent.click(await updateButton());
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "laber will pull ghcr.io/simpros/laber:0.10.0, rewrite the image pin in laber/docker-compose.yaml and restart. The UI disconnects briefly."
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" })[1]!);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(posted).toEqual([]);
  });

  it.each([
    ["env", "rewrite LABER_VERSION in laber's env file and restart."],
    [null, "rewrite its version pin and restart."],
  ] as const)("names the pin it changes: %s", async (mode, copy) => {
    pinMode = mode;
    renderPage();
    await updateButton();
    if (mode) await screen.findByText(/changes LABER_VERSION in laber's/);
    fireEvent.click(await updateButton());
    expect(screen.getByRole("alertdialog").textContent).toContain(copy);
    expect(screen.queryByText(/docker-compose\.yaml/)).toBeNull();
  });

  it("reloads once the new version answers, without a POST response", async () => {
    respondUpdate = () => new Promise(() => {});
    await startUpdate();
    await restarting();
    expect((await updateButton()).disabled).toBe(true);
    expect(posted).toEqual([{ version: "0.10.0" }]);

    update = state({ status: "pulling" });
    await screen.findByText("Pulling ghcr.io/simpros/laber:0.10.0…");
    update = state();
    await restarting();
    respond = () => Promise.reject(new TypeError("connection refused"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(reload).not.toHaveBeenCalled();

    respond = () => version({ current: "0.10.0", latest: "0.10.0" });
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a dropped connection", () => Promise.reject(new TypeError("reset"))],
    [
      "a gateway error",
      () => new Response("Bad Gateway", { status: 502 }),
    ],
  ])("keeps waiting after %s", async (_name, respondPost) => {
    respondUpdate = respondPost;
    await startUpdate();
    await waitFor(() => expect(posted).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 40));
    await restarting();
    respond = () => version({ current: "0.10.0", latest: "0.10.0" });
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it("shows why the server refused and allows a retry", async () => {
    respondUpdate = () =>
      Response.json(
        {
          type: "ACTION_FAILED",
          code: "ACTION_FAILED",
          title: "Internal Server Error",
          status: 500,
          detail: "Update it on the host",
        },
        { status: 500 }
      );
    await startUpdate();
    expect(await screen.findByText("Update it on the host")).toBeTruthy();
    expect((await updateButton()).disabled).toBe(false);
  });

  it("reports a failure of this attempt, not of an earlier one", async () => {
    update = state({ startedAt: 1, status: "failed", error: "Old error" });
    renderPage();
    await screen.findByText("Old error");
    fireEvent.click(await updateButton());
    fireEvent.click(screen.getByRole("button", { name: "Update laber" }));
    await restarting();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await restarting();

    update = state({ status: "failed", error: "New error" });
    expect(await screen.findByText("New error")).toBeTruthy();
    expect(
      screen.getByText(/docker logs laber-update-0.10.0-2/)
    ).toBeTruthy();
    expect((await updateButton()).disabled).toBe(false);
  });

  it("follows an update that was already running", async () => {
    update = state();
    renderPage();
    await restarting();
    expect((await updateButton()).disabled).toBe(true);
    respond = () => version({ current: "0.10.0", latest: "0.10.0" });
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it("points to the host when the new version does not come up", async () => {
    updatePolling.timeoutMs = 50;
    update = state();
    renderPage();
    expect(
      await screen.findByText("laber 0.10.0 has not come up yet")
    ).toBeTruthy();
    expect(
      screen.getByText("Last known state: restarting the container.")
    ).toBeTruthy();
    const commands = screen.getByText(/docker logs/).textContent;
    expect(commands).toBe(
      "docker logs laber-update-0.10.0-2\ncat /opt/laber/data/system/update.log"
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it("allows a retry when the update fails after the timeout", async () => {
    updatePolling.timeoutMs = 50;
    update = state();
    renderPage();
    await screen.findByText("laber 0.10.0 has not come up yet");
    expect((await updateButton()).disabled).toBe(true);

    update = state({ status: "failed", error: "Too late" });
    await screen.findByText("Last known state: failed (Too late).");
    expect((await updateButton()).disabled).toBe(false);
  });

  it("reloads when the new version comes up after the timeout", async () => {
    updatePolling.timeoutMs = 50;
    update = state();
    renderPage();
    await screen.findByText("laber 0.10.0 has not come up yet");

    update = state({ status: "succeeded" });
    await screen.findByText("Last known state: finished.");
    expect((await updateButton()).disabled).toBe(true);
    expect(reload).not.toHaveBeenCalled();

    respond = () => version({ current: "0.10.0", latest: "0.10.0" });
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("does not run out of time while the image is pulled", async () => {
    updatePolling.timeoutMs = 30;
    update = state({ status: "pulling" });
    renderPage();
    await screen.findByText("Pulling ghcr.io/simpros/laber:0.10.0…");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByText(/has not come up yet/)).toBeNull();
  });

  it("reminds the owner to commit the pin afterwards", async () => {
    respond = () => version({ current: "0.10.0", latest: "0.10.0" });
    update = state({ status: "succeeded" });
    renderPage();
    expect(
      await screen.findByText(
        /Commit the one-line bump in simpros\/homelab/
      )
    ).toBeTruthy();
  });

  it("asks for no commit after an env-pinned update", async () => {
    respond = () => version({ current: "0.10.0", latest: "0.10.0" });
    update = state({ status: "succeeded", pinMode: "env" });
    renderPage();
    expect(
      await screen.findByText(
        /pinned as LABER_VERSION in laber's env file/
      )
    ).toBeTruthy();
    expect(screen.queryByText(/Commit the one-line bump/)).toBeNull();
  });
});
