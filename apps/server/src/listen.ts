import type { AnyElysia } from "elysia";

// Slow deploy/sync responses and quiet SSE streams must outlive Bun's 10s default.
export const SERVER_IDLE_TIMEOUT_SECONDS = 30;

export function listen(app: AnyElysia, port: number) {
  app.listen({ port, idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS });
}
