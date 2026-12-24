import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as auth from "@/lib/auth";
import AppSidebar from "./AppSidebar";

// The auth client keeps the fetch it was created with, so stubbing the global
// one would not stop its session request.
let session: { mockRestore: () => void };

beforeEach(() => {
  session = spyOn(auth, "useSession").mockReturnValue({
    data: null,
  } as ReturnType<typeof auth.useSession>);
});

afterEach(() => {
  cleanup();
  session.mockRestore();
});

it("links to the System page next to Repository", async () => {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <AppSidebar /> }),
    history: createMemoryHistory({ initialEntries: ["/settings/system"] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>
  );
  const link = await screen.findByRole("link", { name: "System" });
  expect(link.getAttribute("href")).toBe("/settings/system");
  expect(link.getAttribute("aria-current")).toBe("page");
  const repository = screen.getByRole("link", { name: "Repository" });
  expect(repository.nextElementSibling).toBe(link);
  expect(repository.getAttribute("aria-current")).toBeNull();
});
