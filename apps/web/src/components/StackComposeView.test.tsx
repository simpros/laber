import { afterEach, describe, expect, it } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import StackComposeView from "./StackComposeView";

const originalClipboard = navigator.clipboard;

afterEach(() => {
  cleanup();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
});

function renderComposeView() {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <StackComposeView
        content="services: {}\n"
        fileName="compose.yaml"
        stackName="demo"
      />
    </QueryClientProvider>
  );
}

describe("StackComposeView", () => {
  it("shows copy failure feedback when the clipboard rejects", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("clipboard denied");
        },
      },
    });

    renderComposeView();
    fireEvent.click(screen.getByRole("button", { name: /copy/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Could not copy"
      );
    });
    expect(screen.getByText("Failed")).toBeTruthy();
  });
});
