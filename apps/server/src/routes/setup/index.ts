import { Elysia } from "elysia";
import { needsSetup } from "./service";

export const setupRoutes = new Elysia().get(
  "/api/setup/status",
  async () => {
    return { needsSetup: await needsSetup() };
  }
);
