import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import HostBadge from "./HostBadge";
import StackHostControl from "./StackHostControl";

const originalFetch = globalThis.fetch;
const local = { id: "local", name: "Local", isLocal: true };
const nas = { id: "host-1", name: "nas", isLocal: false };

let listHosts: () => Response;
let assign: () => Response | Promise<Response>;
let bodies: unknown[];

beforeEach(() => {
  bodies = [];
  listHosts = () => Response.json({ hosts: [local, nas] });
  assign = () => Response.json({ name: "web", hostId: "host-1" });
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    if (request.method === "GET") return listHosts();
    expect(new URL(request.url).pathname).toBe("/api/stacks/web/host");
    bodies.push(await request.json());
    return assign();
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function renderControl({
  hostId = null as string | null,
  containerCount = 0,
  actionPending = false,
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory(),
  });
  render(
    <RouterContextProvider router={router}>
      <QueryClientProvider client={client}>
        <StackHostControl
          stack={{
            name: "web",
            hostId,
            hostName: hostId ? "nas" : "Local",
          }}
          containerCount={containerCount}
          actionPending={actionPending}
        />
      </QueryClientProvider>
    </RouterContextProvider>
  );
}

const select = () => screen.getByLabelText<HTMLSelectElement>("Host");
const button = (name = "Change host") =>
  screen.getByRole<HTMLButtonElement>("button", { name });

describe("StackHostControl", () => {
  it("assigns the chosen host", async () => {
    let finish!: (response: Response) => void;
    assign = () => new Promise((resolve) => (finish = resolve));
    renderControl();
    await waitFor(() => expect(select().disabled).toBe(false));
    expect(button().disabled).toBe(true);
    fireEvent.change(select(), { target: { value: "host-1" } });
    fireEvent.click(button());
    await waitFor(() => expect(bodies).toEqual([{ hostId: "host-1" }]));
    expect(button("Changing...").disabled).toBe(true);
    expect(select().disabled).toBe(true);
    finish(Response.json({ name: "web", hostId: "host-1" }));
    await waitFor(() => expect(select().disabled).toBe(false));
  });

  it("sends null to move a stack back to the local machine", async () => {
    renderControl({ hostId: "host-1" });
    await waitFor(() => expect(select().disabled).toBe(false));
    expect(select().value).toBe("host-1");
    fireEvent.change(select(), { target: { value: "local" } });
    fireEvent.click(button());
    await waitFor(() => expect(bodies).toEqual([{ hostId: null }]));
  });

  it("is disabled with an explanation while containers exist", async () => {
    renderControl({ hostId: "host-1", containerCount: 2 });
    await screen.findByRole("option", { name: "Local" });
    expect(select().disabled).toBe(true);
    expect(
      screen.getByText(
        "Stop the stack to change its host. It still has 2 containers on nas."
      )
    ).toBeTruthy();
  });

  it("is disabled while a stack action runs", async () => {
    renderControl({ actionPending: true });
    await screen.findByRole("option", { name: "nas" });
    expect(select().disabled).toBe(true);
  });

  it("shows a rejected change and keeps the choice", async () => {
    const error =
      "Cannot change host: stack web still has containers on Local. Stop it first.";
    assign = () => Response.json({ error }, { status: 409 });
    renderControl();
    await waitFor(() => expect(select().disabled).toBe(false));
    fireEvent.change(select(), { target: { value: "host-1" } });
    fireEvent.click(button());
    expect(await screen.findByText(error)).toBeTruthy();
    expect(select().value).toBe("host-1");
  });

  it("keeps showing the assigned host when hosts fail to load", async () => {
    listHosts = () => Response.json({ error: "boom" }, { status: 500 });
    renderControl({ hostId: "host-1" });
    expect(
      await screen.findByText("Could not load hosts: boom")
    ).toBeTruthy();
    expect(select().selectedOptions[0]?.textContent).toBe("nas");
    expect(select().disabled).toBe(true);
  });

  it("links to the hosts page when there is only the local machine", async () => {
    listHosts = () => Response.json({ hosts: [local] });
    renderControl();
    const link = await screen.findByRole("link", { name: "Add a host" });
    expect(link.getAttribute("href")).toBe("/hosts");
  });
});

describe("HostBadge", () => {
  it("tells remote hosts apart from the local machine", () => {
    render(
      <>
        <HostBadge name="Local" isLocal />
        <HostBadge name="nas" isLocal={false} />
      </>
    );
    expect(screen.getByTitle("Runs on this machine").textContent).toBe(
      "Host: Local"
    );
    expect(screen.getByTitle("Runs on nas over SSH").textContent).toBe(
      "Host: nas"
    );
  });
});
