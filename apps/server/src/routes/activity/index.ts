import { Elysia } from "elysia";
import { streamActivity } from "./service";

export const activityRoutes = new Elysia().get(
  "/api/activity/stream",
  () => streamActivity()
);
