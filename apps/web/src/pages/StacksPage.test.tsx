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
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { RepositoryWire } from "@laber/api-client";
import type { StackListItem } from "@/lib/queries/stacks";
import {
  makeStack,
  stackState,
  testCommit,
  testSha,
} from "@/lib/stack-fixtures";
import StacksPage from "./StacksPage";

const originalFetch = globalThis.fetch;
const timestamps = {
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const pendingStack = makeStack({
  state: stackState({
    pendingCommits: [1, 2, 3, 4].map((n) =>
      testCommit(`000000${n}`, `local ${n}`)
    ),
    composeChanged: true,
    envChanged: ["TZ", "PUID"],
    secretsChanged: ["db_password"],
    newerImages: ["web"],
    incomingCommits: [testCommit("ccccccc", "from origin")],
  }),
});

let repo: RepositoryWire;
let stacks: StackListItem[];
let requests: { path: string; body: unknown }[];
let respond: (path: string) => Response | Promise<Response>;

beforeEach(() => {
  repo = {
    ...timestamps,
    id: "repo",
    name: "homelab",
    url: "git@example.com:homelab.git",
    branch: "main",
    stacksPath: "stacks",
    hasSshKey: false,
    lastSyncedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
    headCommit: testSha("8d10e77"),
    originCommit: testSha("e41b6d3"),
    behindOrigin: 2,
    checkedAt: new Date().toISOString(),
  };
  stacks = [makeStack()];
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
      return respond(path);
    }
    if (path === "/api/stacks") return Response.json(stacks);
    if (path === "/api/repositories") {
      return Response.json({ repositories: [repo], stacks });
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
      return Response.json({
        commits: [
          testCommit("3f2a1c4", "deployed one"),
          testCommit("d07e6b8", "older one"),
        ],
      });
    }
    return Response.json({
      containers: [{}, {}],
      services: [{}, {}, {}],
    });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

async function renderPage() {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/stacks",
        component: StacksPage,
      }),
      createRoute({
        getParentRoute: () => root,
        path: "/stacks/$name",
        component: () => <p>detail page</p>,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/stacks"] }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>
  );
  await screen.findByRole("heading", { name: "Stacks" });
}

const button = (name: string | RegExp) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const row = (name = "web") => screen.getByRole("article", { name });
const primary = (name = "web") =>
  within(row(name)).getAllByRole<HTMLButtonElement>("button")[0];
const openMenu = (name = "web") => {
  fireEvent.click(button(`More actions for ${name}`));
  return screen.getByRole("menu", { name: `Actions for ${name}` });
};
const choose = (name: string) =>
  fireEvent.click(screen.getByRole("menuitem", { name }));

describe("StacksPage list", () => {
  it("shows state, commit, host and the matching action per stack", async () => {
    stacks = [
      makeStack({
        name: "new",
        status: "discovered",
        state: stackState({
          deployedCommit: null,
          deployedShortSha: null,
          deployedAt: null,
        }),
      }),
      makeStack({ name: "broken", status: "error" }),
      makeStack({ name: "off", status: "stopped" }),
      { ...pendingStack, id: "old", name: "old", status: "stopped" },
      makeStack({
        name: "remote",
        hostId: "h1",
        hostName: "nas",
        hostIsLocal: false,
      }),
    ];
    await renderPage();
    const labels = ["new", "broken", "off", "old", "remote"].map(
      (name) =>
        primary(name).querySelector('[aria-hidden="false"]')?.textContent
    );
    expect(labels).toEqual([
      "Deploy",
      "Redeploy",
      "Start",
      "Redeploy",
      "Restart",
    ]);
    expect(within(row("new")).getByText("None")).toBeTruthy();
    expect(
      within(row("remote")).getByText("Deployed 6 days ago")
    ).toBeTruthy();
    expect(
      within(row("remote")).getByTitle("Runs on nas over SSH").textContent
    ).toBe("Host: nas");
    expect(within(row("off")).getByText("local")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /pull/i })).toBeNull();
    expect(
      screen.getByRole("link", { name: "off" }).getAttribute("href")
    ).toBe("/stacks/off");
  });

  it("disables the controls when the state is missing", async () => {
    stacks = [makeStack({ state: undefined })];
    await renderPage();
    expect(within(row()).getByText("State unknown")).toBeTruthy();
    expect(primary().disabled).toBe(true);
    expect(button("More actions for web").disabled).toBe(true);
  });
});

describe("StacksPage actions", () => {
  it("restarts with one click and stays busy until the list refetched", async () => {
    let finish!: (response: Response) => void;
    respond = () => new Promise((resolve) => (finish = resolve));
    await renderPage();
    fireEvent.click(primary());
    await waitFor(() =>
      expect(requests).toEqual([
        { path: "/api/stacks/web/restart", body: null },
      ])
    );
    expect(primary().disabled).toBe(true);
    expect(button("Restarting… web")).toBeTruthy();
    expect(button("More actions for web").disabled).toBe(true);
    finish(Response.json({ output: "" }));
    await waitFor(() => expect(primary().disabled).toBe(false));
    expect(screen.getByText("web: Restarted just now")).toBeTruthy();
  });

  it("starts a stopped stack through deploy", async () => {
    stacks = [makeStack({ status: "stopped" })];
    await renderPage();
    fireEvent.click(primary());
    await waitFor(() =>
      expect(requests[0]?.path).toBe("/api/stacks/web/deploy")
    );
  });

  it("lists everything a redeploy applies and runs it on the second click", async () => {
    stacks = [pendingStack];
    await renderPage();
    fireEvent.click(primary());
    const dialog = screen.getByRole("dialog", { name: "Redeploy web" });
    const inDialog = within(dialog);
    expect(
      inDialog.getByText(
        "Apply 5 commits from main and the newer image. Compose, env and secrets changed."
      )
    ).toBeTruthy();
    const list = inDialog.getByRole("list", { name: "Commits" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    expect(within(list).getAllByRole("listitem")[0].textContent).toContain(
      "from origin"
    );
    fireEvent.click(button("Show all 5 commits"));
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);
    for (const text of [
      "docker-compose.yml",
      "TZ, PUID",
      "db_password",
      "Newer image for web",
      "Pulls the images, then recreates the containers on this machine. The stack is briefly unavailable.",
    ]) {
      expect(inDialog.getByText(text)).toBeTruthy();
    }
    expect(inDialog.queryByRole("checkbox")).toBeNull();
    expect(requests).toEqual([]);

    fireEvent.click(inDialog.getByRole("button", { name: "Redeploy" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() =>
      expect(requests).toEqual([
        { path: "/api/stacks/web/redeploy", body: null },
      ])
    );
  });

  it("names the commit a pin goes back to", async () => {
    stacks = [
      makeStack({
        pinnedCommit: testSha("5c9d1aa"),
        state: stackState({
          targetBehindBy: 7,
          targetShortSha: "5c9d1aa",
          composeChanged: true,
        }),
      }),
    ];
    await renderPage();
    fireEvent.click(primary());
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Apply the pin, 7 commits back.");
    expect(dialog.textContent).toContain("Goes back 7 commits to 5c9d1aa");
  });

  it("deploys after a confirmation with the service count", async () => {
    stacks = [makeStack({ status: "discovered" })];
    await renderPage();
    fireEvent.click(primary());
    const dialog = screen.getByRole("dialog", { name: "Deploy web" });
    await waitFor(() =>
      expect(dialog.textContent).toContain(
        "Start 3 services from 3f2a1c4 on this machine."
      )
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Deploy" })
    );
    await waitFor(() =>
      expect(requests[0]?.path).toBe("/api/stacks/web/deploy")
    );
  });

  it("stops from the menu after a confirmation", async () => {
    await renderPage();
    openMenu();
    choose("Stop");
    const dialog = screen.getByRole("dialog", { name: "Stop web" });
    await waitFor(() =>
      expect(dialog.textContent).toContain(
        "Stops and removes 2 containers on this machine. Volumes and settings stay."
      )
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(requests[0]?.path).toBe("/api/stacks/web/stop")
    );
  });

  it("shows a failure and picks up the state it left behind", async () => {
    stacks = [pendingStack];
    respond = () => {
      stacks = [{ ...pendingStack, status: "error" }];
      return Response.json(
        {
          type: "ACTION_FAILED",
          code: "ACTION_FAILED",
          title: "Internal Server Error",
          status: 500,
          detail: "no such image",
        },
        { status: 500 }
      );
    };
    await renderPage();
    fireEvent.click(primary());
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Redeploy",
      })
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "no such image"
    );
    expect(within(row()).getByText("Deploy failed")).toBeTruthy();
  });
});

describe("StacksPage overlays", () => {
  it("closes on Escape and gives focus back to the opener", async () => {
    stacks = [pendingStack];
    await renderPage();
    primary().focus();
    fireEvent.click(primary());
    expect(document.activeElement?.textContent).toBe("Redeploy");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(primary());
    expect(requests).toEqual([]);
  });

  it("moves through the menu with the arrow keys", async () => {
    await renderPage();
    const menu = openMenu();
    const focused = () => document.activeElement?.textContent;
    expect(focused()).toBe("Open stack");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(focused()).toBe("Pin a commit");
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(focused()).toBe("Stop");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(focused()).toBe("Open stack");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(document.activeElement).toBe(button("More actions for web"));
  });

  it("opens the stack from the menu", async () => {
    await renderPage();
    openMenu();
    choose("Open stack");
    expect(await screen.findByText("detail page")).toBeTruthy();
  });

  it("locks the host while the stack runs", async () => {
    await renderPage();
    openMenu();
    const item = screen.getByRole("menuitem", { name: /Change host/ });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.textContent).toContain("Stop the stack first");
    fireEvent.click(item);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("changes the host of a stopped stack", async () => {
    stacks = [makeStack({ status: "stopped" })];
    respond = () => Response.json(stacks[0]);
    await renderPage();
    openMenu();
    expect(screen.queryByRole("menuitem", { name: "Stop" })).toBeNull();
    choose("Change host");
    const dialog = screen.getByRole("dialog", {
      name: "Change host for web",
    });
    await within(dialog).findByRole("option", { name: "nas" });
    fireEvent.change(within(dialog).getByLabelText("Host"), {
      target: { value: "h1" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Change host" })
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requests).toEqual([
      { path: "/api/stacks/web/host", body: { hostId: "h1" } },
    ]);
  });

  it("pins a listed commit and marks the running one", async () => {
    respond = () => Response.json(stacks[0]);
    await renderPage();
    openMenu();
    choose("Pin a commit");
    const dialog = screen.getByRole("dialog", { name: "Source for web" });
    const running = await within(dialog).findByRole("button", {
      name: /deployed one/,
    });
    expect(running.textContent).toContain("running");
    expect(
      within(dialog)
        .getByRole("button", { name: "Follow main" })
        .getAttribute("aria-current")
    ).toBe("true");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /older one/ })
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requests).toEqual([
      {
        path: "/api/stacks/web/pin",
        body: { commit: testSha("d07e6b8") },
      },
    ]);
  });

  it("asks for a full SHA and keeps a rejected pin open", async () => {
    respond = () =>
      Response.json(
        {
          type: "VALIDATION",
          code: "VALIDATION",
          title: "Bad Request",
          status: 400,
          detail: "Unknown commit",
        },
        { status: 400 }
      );
    await renderPage();
    openMenu();
    choose("Pin a commit");
    const input = screen.getByLabelText("Commit SHA, all 40 characters");
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.click(button("Pin commit"));
    expect(
      screen.getByText("Enter all 40 characters of the commit SHA.")
    ).toBeTruthy();
    expect(requests).toEqual([]);
    fireEvent.change(input, { target: { value: testSha("abc") } });
    fireEvent.click(button("Pin commit"));
    expect(await screen.findByText("Unknown commit")).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("StacksPage repository strip", () => {
  const strip = () =>
    screen.getByRole("region", { name: "Repository homelab" });

  it("syncs with one click and names the affected stacks", async () => {
    let finish!: () => void;
    const syncing = new Promise<void>((resolve) => (finish = resolve));
    respond = async () => {
      await syncing;
      repo = {
        ...repo,
        behindOrigin: 0,
        lastSyncedAt: new Date().toISOString(),
      };
      stacks = [pendingStack];
      return Response.json({
        affectedStacks: ["arr-stack", "paperless", "web"],
      });
    };
    await renderPage();
    await waitFor(() =>
      expect(strip().textContent).toContain(
        "homelab on main2 new commits available. Last synced 12 min ago"
      )
    );
    fireEvent.click(button("Sync"));
    const busy = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Syncing…",
    });
    expect(busy.disabled).toBe(true);
    finish();
    await waitFor(() =>
      expect(strip().textContent).toContain(
        "Up to date. Synced just now, updates for arr-stack, paperless and web"
      )
    );
    expect(requests[0]?.path).toBe("/api/repositories/repo/sync");
    expect(within(row()).getByText("Update available")).toBeTruthy();
  });

  it("says when a sync affects nothing and surfaces a failed one", async () => {
    respond = () => Response.json({ affectedStacks: [] });
    await renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Sync" }));
    expect(
      await screen.findByText(/Synced just now, no stack affected/)
    ).toBeTruthy();
    respond = () =>
      Response.json(
        {
          type: "ACTION_FAILED",
          code: "ACTION_FAILED",
          title: "Bad Gateway",
          status: 502,
          detail: "Sync failed: offline",
        },
        { status: 502 }
      );
    await waitFor(() => expect(button("Sync").disabled).toBe(false));
    fireEvent.click(button("Sync"));
    expect(await screen.findByText("Sync failed: offline")).toBeTruthy();
  });

  it("claims nothing about origin when it could not be checked", async () => {
    repo = { ...repo, behindOrigin: null, checkedAt: null };
    await renderPage();
    await waitFor(() =>
      expect(strip().textContent).toContain("Last synced 12 min ago")
    );
    expect(strip().textContent).not.toContain("Up to date");
  });
});
