import { Elysia, status } from "elysia";
import * as v from "valibot";
import { getStackLogSnapshot, followStackLogs } from "../lib/stack-logs";
import { sseResponse, encodeEvent, cancelQuietly } from "../lib/sse";

const logsQuerySchema = v.object({
  follow: v.optional(v.string()),
  tail: v.optional(v.string()),
});

export const logRoutes = new Elysia().get(
  "/api/stacks/:name/logs",
  { query: logsQuerySchema },
  async ({ params, query, request }) => {
    const seen = new Set<string>();
    for (const key of new URL(request.url).searchParams.keys()) {
      if (seen.has(key)) return status(400, { error: "Invalid request" });
      seen.add(key);
    }

    const tail = parseInt(query.tail ?? "100", 10);
    if (query.follow !== "true") {
      return getStackLogSnapshot(params.name, tail);
    }

    const stream = await followStackLogs(params.name, tail);
    return sseResponse(async (controller, onCleanup) => {
      const reader = stream.getReader();
      onCleanup(() => {
        cancelQuietly(reader);
      });
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(encodeEvent(JSON.stringify(value)));
        }
        controller.close();
      } catch {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      } finally {
        reader.releaseLock();
      }
    });
  }
);
