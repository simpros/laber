import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { StackWire } from "@laber/api-client";
import {
  makeStack,
  stackState,
  testCommit,
  testSha,
} from "@/lib/stack-fixtures";
import StackDetailPage, { type StackTab } from "./StackDetailPage";

const originalFetch = globalThis.fetch;
const DIFF =
  "--- a/c\n+++ b/c\n@@ -1 +1 @@\n-    image: web:1\n+    image: web:2\n";

const pendingState = stackState({
  targetShortSha: "e41b6d3",
  pendingCommits: [testCommit("e41b6d3", "bump web")],
  composeChanged: true,
  envChanged: ["TZ"],
  secretsChanged: ["db_password"],
  incomingCommits: [testCommit("ccccccc", "from origin")],
});

let stack: StackWire;
let detail: Record<string, unknown>;
let requests: { path: string; body: unknown }[];
let respond: () => Response | Promise<Response>;

beforeEach(() => {
  stack = makeStack();
  detail = {};
  requests = [];
  respond = () => Response.json({ output: "" });
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method !== "GET") {
      const text = await request.text();
      requests.push({ path, body: text ? JSON.parse(text) : null });
      return respond();
    }
    if (path === "/api/repositories") {
      return Response.json({
        repositories: [{ id: "repo", branch: "trunk" }],
        stacks: [],
      });
    }
    if (path === "/api/hosts") {
      return Response.json({
        hosts: [
          { id: "local", name: "Local", isLocal: true },
          { id: "h1", name: "nas", isLocal: false },
        ],
      });
    }
    if (path.endsWith("/commits")) {
      return Response.json({ commits: [testCommit("d07e6b8", "older")] });
    }
    return Response.json({
      stack,
      pin: null,
      envVars: [
        { key: "TZ", value: "UTC", isSecret: false, hasValue: true },
        { key: "PUID", value: "1000", isSecret: false, hasValue: true },
      ],
      secrets: ["db_password", "api_key"].map((name) => ({
        name,
        filePath: `secrets/${name}`,
        services: ["web"],
        hasValue: true,
      })),
      logs: [],
      containers: [],
      services: [{ name: "web", image: "web:2", ports: [], envVars: [] }],
      detectedEnvVars: [],
      composeRaw: "services:\n  web:\n    image: web:2\n",
      composeDiff: null,
      ...detail,
    });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function Harness({ initialTab }: { initialTab: StackTab }) {
  const [tab, setTab] = useState(initialTab);
  return <StackDetailPage name="web" tab={tab} onTabChange={setTab} />;
}

async function renderPage(initialTab: StackTab = "services") {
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
        <Harness initialTab={initialTab} />
      </QueryClientProvider>
    </RouterContextProvider>
  );
  await screen.findByRole("heading", { name: "web" });
}

const board = () => screen.getByRole("region", { name: "Stack state" });
const button = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const openMenu = () => {
  fireEvent.click(button("More actions for web"));
  return screen.getByRole("menu", { name: "Actions for web" });
};

describe("StackDetailPage state board", () => {
  it("shows the state, running commit and source of an idle stack", async () => {
    await renderPage();
    const inBoard = within(board());
    expect(
      screen.getByRole("link", { name: "Stacks" }).getAttribute("href")
    ).toBe("/stacks");
    expect(screen.getByText("stacks/web/docker-compose.yml")).toBeTruthy();
    expect(screen.getByTitle("Runs on this machine")).toBeTruthy();
    for (const text of [
      "Running",
      "Nothing to apply",
      "Running commit",
      "3f2a1c4",
      "Deployed 6 days ago",
    ]) {
      expect(inBoard.getByText(text)).toBeTruthy();
    }
    expect(await inBoard.findByText("Follows trunk")).toBeTruthy();
    expect(
      screen.queryByRole("group", { name: "Pending changes" })
    ).toBeNull();
    expect(screen.queryByText(/View diff/)).toBeNull();
  });

  it("lists the pending changes but not the unsynced commits", async () => {
    stack = makeStack({ state: pendingState });
    await renderPage();
    const pending = within(
      screen.getByRole("group", { name: "Pending changes" })
    );
    expect(
      within(board()).getByText(
        "1 commit behind, compose, env and secrets changed"
      )
    ).toBeTruthy();
    expect(pending.getAllByRole("listitem")).toHaveLength(1);
    for (const text of [
      "bump web",
      "docker-compose.yml",
      "TZ",
      "db_password",
    ]) {
      expect(pending.getByText(text)).toBeTruthy();
    }
    expect(
      pending.queryByRole("button", { name: "View diff" })
    ).toBeNull();
  });

  it("shows why the last deploy failed", async () => {
    stack = makeStack({ status: "error" });
    detail = {
      logs: [
        {
          id: "1",
          action: "redeploy",
          status: "error",
          createdAt: null,
          output: "Error: no such image\nCompose pull failed for web",
        },
      ],
    };
    await renderPage();
    expect(within(board()).getByText("Deploy failed")).toBeTruthy();
    expect(within(board()).getByText("Error: no such image")).toBeTruthy();
  });

  it("names a commit that is missing", async () => {
    const none = { deployedCommit: null, deployedShortSha: null };
    stack = makeStack({
      status: "stopped",
      state: stackState({ ...none, deployedAt: null }),
    });
    await renderPage();
    expect(within(board()).getByText("Last commit")).toBeTruthy();
    expect(within(board()).getByText("Not recorded")).toBeTruthy();
    expect(within(board()).queryByText(/^Deployed \d/)).toBeNull();
  });
});

describe("StackDetailPage actions", () => {
  it.each([
    ["discovered", stackState(), "Deploy web"],
    ["deployed", stackState(), "Restart web"],
    ["deployed", pendingState, "Redeploy web"],
    ["stopped", stackState(), "Start web"],
    ["stopped", pendingState, "Redeploy web"],
    ["error", stackState(), "Redeploy web"],
  ] as const)("offers one action for %s", async (status, state, label) => {
    stack = makeStack({ status, state });
    await renderPage();
    expect(button(label).disabled).toBe(false);
    expect(
      screen.queryAllByRole("button", {
        name: /^(Deploy|Redeploy|Start|Restart|Stop|Pull)( web)?$/,
      })
    ).toHaveLength(1);
  });

  it("confirms a redeploy and shows it as busy", async () => {
    let finish!: (response: Response) => void;
    respond = () => new Promise((resolve) => (finish = resolve));
    stack = makeStack({ state: pendingState });
    await renderPage();
    fireEvent.click(button("Redeploy web"));
    const dialog = screen.getByRole("dialog", { name: "Redeploy web" });
    expect(dialog.textContent).toContain("from origin");
    expect(requests).toEqual([]);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Redeploy" })
    );
    await waitFor(() =>
      expect(button("Redeploying… web").disabled).toBe(true)
    );
    expect(button("Pin a commit").disabled).toBe(true);
    expect(button("More actions for web").disabled).toBe(true);
    finish(Response.json({ output: "" }));
    await waitFor(() =>
      expect(button("Redeploy web").disabled).toBe(false)
    );
    expect(requests).toEqual([
      { path: "/api/stacks/web/redeploy", body: null },
    ]);
  });

  it("disables the controls when the state is missing", async () => {
    stack = { ...makeStack(), state: undefined as never };
    await renderPage();
    expect(within(board()).getByText("State unknown")).toBeTruthy();
    expect(button("Restart web").disabled).toBe(true);
    expect(button("Pin a commit").disabled).toBe(true);
  });

  it("offers no way to open the stack that is already open", async () => {
    await renderPage();
    const items = within(openMenu()).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Pin a commit",
      "Change hostStop the stack first",
      "Stop",
    ]);
    expect(document.activeElement).toBe(items[0]);
  });

  it("changes the host from the menu", async () => {
    stack = makeStack({ status: "stopped" });
    respond = () => {
      stack = {
        ...stack,
        hostId: "h1",
        hostName: "nas",
        hostIsLocal: false,
      };
      return Response.json(stack);
    };
    await renderPage();
    fireEvent.click(
      within(openMenu()).getByRole("menuitem", { name: "Change host" })
    );
    const dialog = screen.getByRole("dialog");
    await within(dialog).findByRole("option", { name: "nas" });
    fireEvent.change(within(dialog).getByLabelText("Host"), {
      target: { value: "h1" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Change host" })
    );
    expect(await screen.findByTitle("Runs on nas over SSH")).toBeTruthy();
    expect(requests).toEqual([
      { path: "/api/stacks/web/host", body: { hostId: "h1" } },
    ]);
  });

  it("changes the pin from the board", async () => {
    stack = makeStack({ pinnedCommit: testSha("3f2a1c4") });
    respond = () => {
      stack = { ...stack, pinnedCommit: null };
      return Response.json(stack);
    };
    await renderPage();
    expect(board().textContent).toContain("Pinned to 3f2a1c4");
    fireEvent.click(button("Change pin"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Follow trunk" })
    );
    expect(await screen.findByText("Follows trunk")).toBeTruthy();
    expect(document.activeElement).toBe(button("Pin a commit"));
    expect(requests).toEqual([
      { path: "/api/stacks/web/pin", body: { commit: null } },
    ]);
  });
});

describe("StackDetailPage tabs", () => {
  it("opens the compose changes from the board and toggles the file", async () => {
    stack = makeStack({ state: pendingState });
    detail = { composeDiff: DIFF };
    await renderPage();
    fireEvent.click(button("View diff"));
    const tab = screen.getByRole("tab", { name: "Compose" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab);
    const panel = within(screen.getByRole("tabpanel"));
    expect(
      panel.getByText(/, changes since the last deploy/)
    ).toBeTruthy();
    expect(panel.getByText("+ image: web:2")).toBeTruthy();

    fireEvent.click(panel.getByRole("button", { name: "Full file" }));
    expect(panel.queryByText(/changes since the last deploy/)).toBeNull();
    expect(panel.getByText(/^services:/)).toBeTruthy();
    expect(panel.getByRole("button", { name: "Changes" })).toBeTruthy();

    fireEvent.click(button("View diff"));
    expect(panel.getByText("+ image: web:2")).toBeTruthy();
  });

  it.each([
    ["env", "Value for TZ"],
    ["secrets", "Value for db_password"],
  ] as const)("marks what changed under %s", async (tab, label) => {
    stack = makeStack({ state: pendingState });
    await renderPage(tab);
    const panel = within(screen.getByRole("tabpanel"));
    const notes = panel.getAllByText("Changed since the last deploy");
    expect(notes).toHaveLength(1);
    const input = panel.getByLabelText(label);
    const next = panel.getByLabelText(
      tab === "env" ? "Value for PUID" : "Value for api_key"
    );
    const follows = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(input.compareDocumentPosition(notes[0]) & follows).toBeTruthy();
    expect(notes[0].compareDocumentPosition(next) & follows).toBeTruthy();
  });
});
