import type { AnyElysia } from "elysia";

// Deploy/sync responses stay silent until `docker compose up -d` returns
// (image pulls, `service_healthy` waits) and SSE streams can idle; a reset
// makes the client fail a deploy that keeps running. Bun's finite maximum
// (255s) is shorter than a slow pull, so `0` disables the timeout and the
// fronting proxy (nginx `proxy_read_timeout 1h`) bounds idle connections.
export const SERVER_IDLE_TIMEOUT_SECONDS = 0;

export function listen(app: AnyElysia, port: number) {
  app.listen({ port, idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS });
}
