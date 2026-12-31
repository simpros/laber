import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HostWire } from "@laber/api-client";
import HostsPage from "./HostsPage";

const originalFetch = globalThis.fetch;

const problem = (status: number, detail: string) =>
  Response.json(
    { type: "ERROR", code: "ERROR", title: "Error", status, detail },
    { status }
  );
type Captured = { path: string; method: string; body: unknown };

let requests: Captured[];
let hosts: HostWire[];
let respond: (request: Captured) => Response | Promise<Response>;

const nas: HostWire = {
  id: "host-1",
  name: "nas",
  isLocal: false,
  sshHost: "10.0.0.5",
  sshPort: 2222,
  sshUser: "deploy",
  remoteRoot: "/srv/laber",
  hasPrivateKey: true,
  stackCount: 2,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => {
  requests = [];
  hosts = [nas];
  respond = () => Response.json({ host: nas });
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET") {
      if (path === "/api/hosts") {
        return Response.json({
          hosts: [{ id: "local", name: "Local", isLocal: true }, ...hosts],
        });
      }
      return Response.json([
        { hostIsLocal: true },
        { hostIsLocal: false },
      ]);
    }
    const text = await request.text();
    const captured = {
      path,
      method: request.method,
      body: text ? (JSON.parse(text) as unknown) : null,
    };
    requests.push(captured);
    return respond(captured);
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

async function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <HostsPage />
    </QueryClientProvider>
  );
  await screen.findByRole("list", { name: "Hosts" });
}

const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const field = (label: string) =>
  screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>(label);
const fill = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const submit = (name: string) =>
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name })
  );

describe("HostsPage list", () => {
  it("shows the local machine and SSH hosts with their stack counts", async () => {
    await renderPage();
    expect(screen.getByText("The machine laber runs on")).toBeTruthy();
    expect(await screen.findByText("1 stack")).toBeTruthy();
    expect(screen.getByText("deploy@10.0.0.5:2222")).toBeTruthy();
    expect(screen.getByText("/srv/laber")).toBeTruthy();
    expect(screen.getByText("2 stacks")).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: /^Delete/ })
    ).toHaveLength(1);
  });

  it("shows versions after a successful connection test", async () => {
    respond = () =>
      Response.json({
        success: true,
        dockerVersion: "27.1.0",
        composeVersion: "2.29.0",
      });
    await renderPage();
    click("Test connection");
    expect(
      await screen.findByText("Connected: Docker 27.1.0, Compose 2.29.0")
    ).toBeTruthy();
    expect(requests[0]?.path).toBe("/api/hosts/host-1/test");
  });

  it("shows why a connection test failed", async () => {
    const error =
      "Could not run docker on host nas: SSH authentication failed";
    respond = () => problem(500, error);
    await renderPage();
    click("Test connection");
    expect(await screen.findByText(error)).toBeTruthy();
  });
});

describe("HostsPage delete", () => {
  it("keeps the dialog open with the conflict message", async () => {
    const error =
      "Cannot delete host: 2 stack(s) are assigned to it. Move them to another host first.";
    respond = () => problem(409, error);
    await renderPage();
    click("Delete host nas");
    click("Delete host");
    const dialog = screen.getByRole("alertdialog");
    expect(await within(dialog).findByText(error)).toBeTruthy();

    click("Delete host nas");
    expect(screen.queryByText(error)).toBeNull();
  });

  it("does not return focus to the row while a delete is pending", async () => {
    const response = Promise.withResolvers<Response>();
    respond = () => response.promise;
    await renderPage();
    const opener = screen.getByRole("button", { name: "Delete host nas" });
    opener.focus();
    fireEvent.click(opener);
    click("Delete host");
    await screen.findByRole("button", { name: "Deleting..." });
    expect(document.activeElement).not.toBe(opener);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeTruthy();

    response.resolve(Response.json({ deleted: true }));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).toBeNull()
    );
    expect(document.activeElement).toBe(opener);
  });

  it("closes the dialog and drops the row on success", async () => {
    respond = () => {
      hosts = [];
      return Response.json({ deleted: true });
    };
    await renderPage();
    click("Delete host nas");
    click("Delete host");
    await waitFor(() => expect(screen.queryByText("nas")).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(requests).toEqual([
      { path: "/api/hosts/host-1", method: "DELETE", body: null },
    ]);
  });
});

describe("HostsPage drawer", () => {
  it("creates a host with the default port and remote root", async () => {
    await renderPage();
    click("Add host");
    expect(field("Port").value).toBe("22");
    expect(field("Remote root").value).toBe("/opt/laber");
    expect(
      screen.getByRole("dialog").contains(document.activeElement)
    ).toBe(true);
    fill("Name", " media ");
    fill("SSH host", "media.lan");
    fill("User", "deploy");
    fill("SSH private key", "PRIVATE KEY");
    submit("Add host");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requests).toEqual([
      {
        path: "/api/hosts",
        method: "POST",
        body: {
          name: "media",
          sshHost: "media.lan",
          sshPort: 22,
          sshUser: "deploy",
          remoteRoot: "/opt/laber",
          sshPrivateKey: "PRIVATE KEY",
        },
      },
    ]);
  });

  it("keeps the stored key when the field stays blank", async () => {
    await renderPage();
    click("Edit host nas");
    const key = field("SSH private key");
    expect(key.value).toBe("");
    expect(key.placeholder).toBe("Configured, leave blank to keep");
    submit("Save changes");
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      path: "/api/hosts/host-1",
      method: "PUT",
    });
    expect(requests[0]?.body).not.toHaveProperty("sshPrivateKey");
  });

  it("removes the stored key on request", async () => {
    await renderPage();
    click("Edit host nas");
    fireEvent.click(screen.getByLabelText("Remove the stored key"));
    submit("Save changes");
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.body).toMatchObject({ sshPrivateKey: "" });
  });

  it("stays open while a save is pending so a rejection is shown", async () => {
    const error = "A host with this name already exists";
    const response = Promise.withResolvers<Response>();
    respond = () => response.promise;
    await renderPage();
    click("Edit host nas");
    submit("Save changes");
    await screen.findByRole("button", { name: "Saving..." });
    fireEvent.keyDown(window, { key: "Escape" });
    for (const button of screen.getAllByRole("button", {
      name: "Close host editor",
    })) {
      fireEvent.click(button);
    }
    response.resolve(problem(409, error));
    expect(
      await within(screen.getByRole("dialog")).findByText(error)
    ).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows API validation errors and keeps the draft", async () => {
    const error = "SSH port must be between 1 and 65535";
    respond = () => problem(400, error);
    await renderPage();
    click("Edit host nas");
    fill("Port", "70000");
    submit("Save changes");
    expect(
      await within(screen.getByRole("dialog")).findByText(error)
    ).toBeTruthy();
    expect(field("Port").value).toBe("70000");
  });
});
