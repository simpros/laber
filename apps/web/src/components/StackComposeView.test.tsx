import type { ComponentProps } from "react";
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

function renderComposeView(
  props: Partial<ComponentProps<typeof StackComposeView>> = {}
) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <StackComposeView
        content="services: {}\n"
        fileName="compose.yaml"
        stackName="demo"
        {...props}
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

  it("keeps a pinned file readable but not editable", () => {
    renderComposeView({ readOnly: true });
    const edit = screen.getByRole<HTMLButtonElement>("button", {
      name: "Edit",
    });
    expect(edit.disabled).toBe(true);
    expect(
      screen.getByText(
        "Pinned stacks can't be edited. Unpin to edit this file."
      ).id
    ).toBe(edit.getAttribute("aria-describedby")!);
  });

  it("shows a diff without git's file headers", () => {
    renderComposeView({
      diff: {
        text: "diff --git a/c b/c\n--- a/c\n+++ b/c\n@@ -1,2 +1,2 @@\n web:\n-  image: a\n+  image: b\n",
        runningSha: "3f2a1c4",
        targetSha: "e41b6d3",
      },
    });
    const pre = document.querySelector("pre")!;
    expect(pre.textContent).toBe(
      "  running 3f2a1c4, target e41b6d3\n@@ -1,2 +1,2 @@\n web:\n-  image: a\n+  image: b"
    );
    expect(screen.getByText("- image: a").className).toBe("text-danger");
    expect(screen.getByText("+ image: b").className).toBe("text-success");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(
      screen.getByLabelText<HTMLTextAreaElement>("Edit compose.yaml").value
    ).toContain("services: {}");
    expect(screen.queryByRole("button", { name: "Full file" })).toBeNull();
  });
});
