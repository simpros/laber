import { problem } from "elysia";
import * as v from "valibot";
import { sseResponse, encodeEvent, cancelQuietly } from "../libs/sse";

export const logsQuerySchema = v.object({
  follow: v.optional(v.string()),
  tail: v.optional(v.string()),
});

export async function respondWithLogs(options: {
  request: Request;
  query: v.InferOutput<typeof logsQuerySchema>;
  snapshot: (tail: number) => Promise<{ logs: string }>;
  follow: (tail: number) => Promise<ReadableStream<string>>;
}) {
  const { request, query } = options;
  const seen = new Set<string>();
  for (const key of new URL(request.url).searchParams.keys()) {
    if (seen.has(key)) {
      return problem(400, {
        type: "INVALID_REQUEST",
        code: "INVALID_REQUEST",
        detail: "Invalid request",
      });
    }
    seen.add(key);
  }

  const tail = parseInt(query.tail ?? "100", 10);
  if (query.follow !== "true") {
    return options.snapshot(tail);
  }

  const stream = await options.follow(tail);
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
