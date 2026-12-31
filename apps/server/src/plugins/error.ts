import { Elysia } from "elysia";
import { errorDetails, getLogger } from "@laber/logging";

const logger = getLogger("server");

export const errorLogging = new Elysia({
  name: "error-logging",
}).onError("global", ({ error, request }) => {
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number" && status < 500) return;
  logger.error("Request failed: {method} {path}: {error}", {
    method: request.method,
    path: new URL(request.url).pathname,
    error: errorDetails(error),
  });
});
