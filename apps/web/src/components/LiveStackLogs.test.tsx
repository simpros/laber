import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { StackDeploymentLog } from "@/lib/queries/stacks";
import LiveStackLogs from "./LiveStackLogs";
import StackDeploymentLogs from "./StackDeploymentLogs";

class StubEventSource {
  static instances: StubEventSource[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    StubEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  open() {
    this.onopen?.();
  }

  emitData(data: string) {
    this.onmessage?.({ data } as MessageEvent);
  }

  fail() {
    this.onerror?.();
  }
}

const originalEventSource = globalThis.EventSource;

beforeEach(() => {
  StubEventSource.instances = [];
  globalThis.EventSource =
    StubEventSource as unknown as typeof EventSource;
});

afterEach(() => {
  cleanup();
  globalThis.EventSource = originalEventSource;
});

describe("LiveStackLogs", () => {
  it("appends streamed chunks, ignores malformed frames, and tracks connection state", async () => {
    render(<LiveStackLogs name="homelab stack" enabled />);

    expect(screen.getByText("Connecting")).toBeTruthy();
    expect(document.querySelector("pre")?.textContent).toBe(
      "Connecting to live logs..."
    );
    const source = StubEventSource.instances[0]!;
    expect(source.url).toBe(
      "/api/stacks/homelab%20stack/logs?follow=true&tail=100"
    );

    act(() => source.open());
    expect(screen.getByText("Streaming")).toBeTruthy();
    expect(document.querySelector("pre")?.textContent).toBe(
      "Waiting for log output..."
    );

    act(() => {
      source.emitData(JSON.stringify("deploy started\n"));
      source.emitData("not json");
      source.emitData(JSON.stringify({ chunk: "wrong shape\n" }));
      source.emitData(JSON.stringify("deploy finished\n"));
    });

    await waitFor(() => {
      const output = document.querySelector("pre")!;
      expect(output.textContent).toContain("deploy started");
      expect(output.textContent).toContain("deploy finished");
      expect(output.textContent).not.toContain("wrong shape");
    });
    expect(source.closed).toBe(false);
  });

  it("batches frames into one animation-frame flush and bounds output", async () => {
    const frames: FrameRequestCallback[] = [];
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    };
    globalThis.cancelAnimationFrame = () => {};
    try {
      render(<LiveStackLogs name="batched" enabled />);
      const source = StubEventSource.instances[0]!;
      act(() => source.open());
      act(() => {
        for (let i = 0; i < 50; i++) {
          source.emitData(JSON.stringify(`line-${i}\n`));
        }
      });
      expect(frames).toHaveLength(1);
      act(() => frames[0]!(0));
      await waitFor(() => {
        const text = document.querySelector("pre")!.textContent ?? "";
        expect(text).toContain("line-0");
        expect(text).toContain("line-49");
      });

      const big = "x".repeat(70_000);
      act(() => {
        source.emitData(JSON.stringify(big));
      });
      expect(frames).toHaveLength(2);
      act(() => frames[1]!(0));
      await waitFor(() => {
        const text = document.querySelector("pre")!.textContent ?? "";
        expect(text.length).toBeLessThanOrEqual(64_000);
        expect(text.endsWith("xxx")).toBe(true);
      });
    } finally {
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCancel;
    }
  });

  it("closes the stream on disable, stack change, and unmount", async () => {
    const { rerender, unmount } = render(
      <LiveStackLogs name="homelab" enabled />
    );
    const first = StubEventSource.instances[0]!;

    rerender(<LiveStackLogs name="homelab" enabled={false} />);
    expect(first.closed).toBe(true);
    expect(screen.queryByText("Live logs")).toBeNull();

    rerender(<LiveStackLogs name="other" enabled />);
    await waitFor(() => expect(StubEventSource.instances).toHaveLength(2));
    expect(StubEventSource.instances[1]!.url).toContain(
      "/api/stacks/other/logs"
    );

    const second = StubEventSource.instances[1]!;
    unmount();
    expect(second.closed).toBe(true);
  });

  it("falls back to the snapshot with a notice and retry when the stream errors", async () => {
    const snapshot: StackDeploymentLog = {
      id: "log-1",
      stackId: "stack-1",
      isCore: false,
      action: "deploy",
      status: "success",
      output: "previous deploy output",
      createdAt: "2026-12-20T10:00:00.000Z",
    };

    render(
      <>
        <LiveStackLogs name="homelab" enabled action="deploy" />
        <StackDeploymentLogs logs={[snapshot]} />
      </>
    );

    const source = StubEventSource.instances[0]!;
    act(() => source.fail());

    expect(source.closed).toBe(true);
    expect(screen.getByText("Closed")).toBeTruthy();
    expect(document.querySelector("pre")?.textContent).toBe(
      "Live stream closed"
    );
    expect(
      screen.getByText(
        /Live logs unavailable — showing deployment history/
      )
    ).toBeTruthy();
    expect(screen.getByText("previous deploy output")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Retry live logs" })
    );
    await waitFor(() => expect(StubEventSource.instances).toHaveLength(2));
    expect(screen.getByText("Connecting")).toBeTruthy();
  });

  it("falls back immediately when EventSource is unavailable", () => {
    globalThis.EventSource = undefined as unknown as typeof EventSource;

    render(<LiveStackLogs name="homelab" enabled />);

    expect(screen.getByText("Closed")).toBeTruthy();
    expect(
      screen.getByText(
        /Live logs unavailable — showing deployment history/
      )
    ).toBeTruthy();
  });
});
