import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCoreDynamicFiles } from "@/lib/queries/core";
import CoreDynamicConfig from "./CoreDynamicConfig";

const originalFetch = globalThis.fetch;
let files: Map<string, string>;
let requests: Array<{ method: string; path: string; body: string }>;
let putError: string | null;
let listError: string | null;

function entry(name: string) {
  return {
    name,
    size: files.get(name)!.length,
    updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  };
}

beforeEach(() => {
  files = new Map();
  requests = [];
  putError = null;
  listError = null;
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = await request.text();
    requests.push({ method: request.method, path, body });
    if (path === "/api/core/dynamic") {
      return listError
        ? Response.json(
            {
              type: "INTERNAL_ERROR",
              code: "INTERNAL_ERROR",
              title: "Internal Server Error",
              status: 500,
              detail: listError,
            },
            { status: 500 }
          )
        : Response.json({ files: [...files.keys()].map(entry) });
    }
    const name = decodeURIComponent(path.split("/").pop()!);
    if (request.method === "PUT") {
      if (putError) {
        return Response.json(
          {
            type: "VALIDATION",
            code: "VALIDATION",
            title: "Bad Request",
            status: 400,
            detail: putError,
          },
          { status: 400 }
        );
      }
      files.set(name, (JSON.parse(body) as { content: string }).content);
      return Response.json({ file: entry(name) });
    }
    if (request.method === "DELETE") {
      files.delete(name);
      return Response.json({ success: true });
    }
    return Response.json({
      file: { ...entry(name), content: files.get(name) },
    });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function Harness() {
  return <CoreDynamicConfig query={useCoreDynamicFiles()} />;
}

function renderSection() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>
  );
}

const textarea = () =>
  screen.getByLabelText<HTMLTextAreaElement>("YAML", { exact: true });
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const writes = () => requests.filter((r) => r.method !== "GET");

async function openNew(name: string, content: string) {
  await screen.findByText(/No dynamic configuration files|Modified/);
  click("New file");
  fireEvent.change(screen.getByLabelText("File name"), {
    target: { value: name },
  });
  fireEvent.change(textarea(), { target: { value: content } });
}

describe("CoreDynamicConfig", () => {
  it("explains the directory when it is empty", async () => {
    renderSection();
    await screen.findByText("No dynamic configuration files yet");
    expect(screen.getByText(/file provider/).textContent).toContain(
      "without a restart"
    );
  });

  it("shows the load error and blocks creating", async () => {
    listError = "Cannot access the dynamic configuration directory";
    renderSection();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Cannot access"
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "New file" })
        .disabled
    ).toBe(true);
  });

  it("creates a file and lists it with time and size", async () => {
    renderSection();
    await openNew("routes.yml", "http: {}");
    click("Save");
    await screen.findByText("routes.yml");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(/Modified 5m ago/)).toBeTruthy();
    expect(screen.getByText(/8 B/)).toBeTruthy();
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: "/api/core/dynamic/routes.yml",
        body: JSON.stringify({ content: "http: {}" }),
      },
    ]);
  });

  it("does not overwrite a listed file or send a wrong extension", async () => {
    files.set("routes.yml", "http: {}");
    renderSection();
    await openNew("routes.yml", "tcp: {}");
    click("Save");
    expect(screen.getByRole("alert").textContent).toContain(
      "already exists"
    );
    fireEvent.change(screen.getByLabelText("File name"), {
      target: { value: ".." },
    });
    click("Save");
    expect(screen.getByRole("alert").textContent).toContain(
      ".yml or .yaml"
    );
    expect(writes()).toEqual([]);
  });

  it("keeps the draft and shows server validation errors inline", async () => {
    putError = "Invalid YAML: bad indentation at line 1";
    renderSection();
    await openNew("a/b.yml", "a: b: c");
    click("Save");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Invalid YAML"
    );
    expect(textarea().value).toBe("a: b: c");
    expect(writes()[0]?.path).toBe("/api/core/dynamic/a%2Fb.yml");
  });

  it("loads the current content on every edit", async () => {
    files.set("routes.yml", "http: {}");
    renderSection();
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit routes.yml" })
    );
    await waitFor(() => expect(textarea().value).toBe("http: {}"));
    fireEvent.change(textarea(), { target: { value: "tcp: {}" } });
    click("Save");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(files.get("routes.yml")).toBe("tcp: {}");

    click("Edit routes.yml");
    await waitFor(() => expect(textarea().value).toBe("tcp: {}"));
  });

  it("deletes only after confirmation, and Escape closes one layer", async () => {
    files.set("routes.yml", "http: {}");
    renderSection();
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit routes.yml" })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "routes.yml"
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(writes()).toEqual([]);

    click("Delete");
    click("Delete file");
    await screen.findByText("No dynamic configuration files yet");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes()[0]?.method).toBe("DELETE");
  });
});
