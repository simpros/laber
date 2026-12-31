import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { makeStack } from "@/lib/stack-fixtures";
import HostBadge from "./HostBadge";
import StackHostDialog from "./StackHostDialog";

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

function renderDialog(hostId: string | null = null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const saved: string[] = [];
  render(
    <QueryClientProvider client={client}>
      <StackHostDialog
        stack={makeStack({
          status: "stopped",
          hostId,
          hostName: hostId ? "nas" : "Local",
          hostIsLocal: hostId === null,
        })}
        anchor={document.body}
        restoreFocus={() => null}
        onSaved={(name) => saved.push(name)}
        onClose={() => {}}
      />
    </QueryClientProvider>
  );
  return saved;
}

const select = () => screen.getByLabelText<HTMLSelectElement>("Host");
const button = (name = "Change host") =>
  screen.getByRole<HTMLButtonElement>("button", { name });

describe("StackHostDialog", () => {
  it("assigns the chosen host and locks while it saves", async () => {
    let finish!: (response: Response) => void;
    assign = () => new Promise((resolve) => (finish = resolve));
    const saved = renderDialog();
    await screen.findByRole("option", { name: "nas" });
    fireEvent.change(select(), { target: { value: "host-1" } });
    fireEvent.click(button());
    await waitFor(() => expect(bodies).toEqual([{ hostId: "host-1" }]));
    expect(button("Changing…").disabled).toBe(true);
    expect(saved).toEqual([]);
    finish(Response.json({ name: "web", hostId: "host-1" }));
    await waitFor(() => expect(saved).toEqual(["nas"]));
  });

  it("sends null to move a stack back to the local machine", async () => {
    const saved = renderDialog("host-1");
    await screen.findByRole("option", { name: "local" });
    expect(select().value).toBe("host-1");
    fireEvent.change(select(), { target: { value: "local" } });
    fireEvent.click(button());
    await waitFor(() => expect(bodies).toEqual([{ hostId: null }]));
    await waitFor(() => expect(saved).toEqual(["local"]));
  });

  it("shows a rejected change and keeps the choice", async () => {
    const error =
      "Cannot change host: stack web still has containers on Local. Stop it first.";
    assign = () =>
      Response.json(
        {
          type: "CONFLICT",
          code: "CONFLICT",
          title: "Conflict",
          status: 409,
          detail: error,
        },
        { status: 409 }
      );
    const saved = renderDialog();
    await screen.findByRole("option", { name: "nas" });
    fireEvent.change(select(), { target: { value: "host-1" } });
    fireEvent.click(button());
    expect(await screen.findByText(error)).toBeTruthy();
    expect(select().value).toBe("host-1");
    expect(saved).toEqual([]);
  });

  it("keeps showing the assigned host when hosts fail to load", async () => {
    listHosts = () =>
      Response.json(
        {
          type: "INTERNAL_ERROR",
          code: "INTERNAL_ERROR",
          title: "Internal Server Error",
          status: 500,
          detail: "boom",
        },
        { status: 500 }
      );
    renderDialog("host-1");
    expect(
      await screen.findByText("Could not load hosts: boom")
    ).toBeTruthy();
    expect(select().selectedOptions[0]?.textContent).toBe("nas");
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
      "Host: local"
    );
    expect(screen.getByTitle("Runs on nas over SSH").textContent).toBe(
      "Host: nas"
    );
  });
});
