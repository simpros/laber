import { problem, t } from "elysia";
import type { UnwrapSchema } from "elysia";
import { sseResponse, encodeEvent, cancelQuietly } from "../libs/sse";

export const logsQuerySchema = t.Object(
  {
    follow: t.Optional(t.Union([t.Literal("true"), t.Literal("false")])),
    tail: t.Optional(t.Integer({ minimum: 0 })),
  },
  { additionalProperties: true }
);

export type LogsQuery = UnwrapSchema<typeof logsQuerySchema>;

export async function respondWithLogs(options: {
  request: Request;
  query: LogsQuery;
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

  const tail = query.tail ?? 100;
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
