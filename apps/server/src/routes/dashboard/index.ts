import { Elysia } from "elysia";
import { getDashboard } from "./service";

export const dashboardRoutes = new Elysia().get(
  "/api/dashboard",
  async () => {
    return getDashboard();
  }
);
