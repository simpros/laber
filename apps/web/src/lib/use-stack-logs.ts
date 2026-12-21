import { useCallback, useEffect, useState } from "react";
import { getLogger } from "@laber/logging";

const logger = getLogger("web", "stack-logs");

export type StackLogsStatus = "connecting" | "streaming" | "closed";

const MAX_LOG_CHARS = 64_000;
const DEFAULT_TAIL = 100;

export function stackLogsUrl(name: string, tail = DEFAULT_TAIL): string {
  return `/api/stacks/${encodeURIComponent(name)}/logs?follow=true&tail=${tail}`;
}

export interface StackLogsState {
  output: string;
  status: StackLogsStatus;
  unavailable: boolean;
  retry: () => void;
}

export function useStackLogs(
  name: string,
  { enabled, tail = DEFAULT_TAIL }: { enabled: boolean; tail?: number }
): StackLogsState {
  const [output, setOutput] = useState("");
  const [status, setStatus] = useState<StackLogsStatus>("closed");
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    setOutput("");
    setStatus("connecting");
    setUnavailable(false);

    if (typeof EventSource === "undefined") {
      setStatus("closed");
      setUnavailable(true);
      return;
    }

    let stopped = false;
    const source = new EventSource(stackLogsUrl(name, tail));

    source.onopen = () => {
      if (!stopped) setStatus("streaming");
    };
    source.onmessage = (event: MessageEvent) => {
      if (stopped) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        logger.warn("Ignoring malformed stack log frame: {data}", {
          data: event.data,
        });
        return;
      }
      if (typeof parsed !== "string") {
        logger.warn("Ignoring non-string stack log frame: {data}", {
          data: event.data,
        });
        return;
      }
      setStatus("streaming");
      setOutput((prev) => (prev + parsed).slice(-MAX_LOG_CHARS));
    };
    // Any error (404 before a container exists, network drop, server close) ends the
    // subscription so the UI can fall back to the snapshot instead of spinning.
    source.onerror = () => {
      if (stopped) return;
      stopped = true;
      source.close();
      setStatus("closed");
      setUnavailable(true);
    };

    return () => {
      stopped = true;
      source.close();
    };
  }, [name, enabled, tail, attempt]);

  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  return {
    output: enabled ? output : "",
    status: enabled ? status : "closed",
    unavailable: enabled && unavailable,
    retry,
  };
}
