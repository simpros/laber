import { useState } from "react";
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ActivityProvider } from "@/lib/activity";
import ActivityPanel from "./ActivityPanel";
import { ActivityLauncher } from "./AppSidebar";

type Listener = (event: MessageEvent) => void;

class StubEventSource {
  static last: StubEventSource | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Listener[]>();

  constructor() {
    StubEventSource.last = this;
  }

  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  close() {}

  emit(type: string, payload: unknown) {
    const event = { data: JSON.stringify(payload) } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const originalEventSource = globalThis.EventSource;

beforeEach(() => {
  StubEventSource.last = null;
  globalThis.EventSource =
    StubEventSource as unknown as typeof EventSource;
});

afterEach(() => {
  cleanup();
  globalThis.EventSource = originalEventSource;
});

function renderShell() {
  render(
    <ActivityProvider>
      <ActivityLauncher />
      <ActivityLauncher iconOnly />
      <ActivityPanel />
    </ActivityProvider>
  );
}

describe("ActivityPanel", () => {
  it("does not move focus or open on mount", () => {
    renderShell();
    const dialog = document.getElementById("activity-panel")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).not.toBe(dialog);
    expect(
      screen
        .getByRole("button", { name: "Activity" })
        .getAttribute("aria-expanded")
    ).toBe("false");
  });

  it("focuses the dialog on open, reflects active state, and restores focus on Escape", async () => {
    renderShell();
    const desktop = screen.getByRole("button", { name: "Activity" });
    const mobile = screen.getByRole("button", {
      name: "Open activity panel",
    });
    const dialog = document.getElementById("activity-panel")!;

    desktop.focus();
    fireEvent.click(desktop);

    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(desktop.getAttribute("aria-expanded")).toBe("true");
    expect(mobile.getAttribute("aria-expanded")).toBe("true");
    expect(desktop.className).toContain("bg-accent/10");

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(document.activeElement).toBe(desktop));
    expect(desktop.getAttribute("aria-expanded")).toBe("false");
    expect(dialog.hasAttribute("inert")).toBe(true);
  });

  it("opens from the mobile launcher and restores focus after closing", async () => {
    renderShell();
    const mobile = screen.getByRole("button", {
      name: "Open activity panel",
    });
    const dialog = document.getElementById("activity-panel")!;

    mobile.focus();
    fireEvent.click(mobile);

    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(mobile.className).toContain("bg-accent/10");

    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));

    await waitFor(() => expect(document.activeElement).toBe(mobile));
  });

  it("focuses the visible launcher when the opening launcher unmounted", async () => {
    function Shell() {
      const [showOpening, setShowOpening] = useState(true);
      return (
        <ActivityProvider>
          {showOpening && <ActivityLauncher />}
          <ActivityLauncher iconOnly />
          <ActivityPanel />
          <button type="button" onClick={() => setShowOpening(false)}>
            Dismiss drawer
          </button>
        </ActivityProvider>
      );
    }

    render(<Shell />);
    const opening = screen.getByRole("button", { name: "Activity" });
    const visible = screen.getByRole("button", {
      name: "Open activity panel",
    });
    const dialog = document.getElementById("activity-panel")!;

    opening.focus();
    fireEvent.click(opening);
    await waitFor(() => expect(document.activeElement).toBe(dialog));

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss drawer" })
    );
    expect(screen.queryByRole("button", { name: "Activity" })).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => expect(document.activeElement).toBe(visible));
  });

  it("wraps log output at word boundaries", () => {
    renderShell();
    const source = StubEventSource.last!;

    act(() => {
      source.emit("start", {
        type: "start",
        activity: {
          id: "activity-1",
          title: "Cloning demo",
          status: "running",
          output: "",
          startedAt: Date.now(),
        },
      });
      source.emit("output", {
        type: "output",
        id: "activity-1",
        chunk: "Cloning file:///repo (branch: main)\nClone failed: boom\n",
      });
      source.emit("finish", {
        type: "finish",
        id: "activity-1",
        status: "error",
        finishedAt: Date.now(),
      });
    });

    const log = document.querySelector("pre")!;
    expect(log.textContent).toContain("Clone failed: boom");
    expect(log.className).toContain("break-words");
    expect(log.className).not.toContain("break-all");
  });
});
