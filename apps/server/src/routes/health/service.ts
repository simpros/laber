import { count } from "drizzle-orm";
import { db, user } from "@laber/db";
import { errorDetails, getLogger } from "@laber/logging";

const logger = getLogger("server");

export async function isDatabaseAvailable(): Promise<boolean> {
  try {
    await db.select({ count: count() }).from(user);
    return true;
  } catch (err) {
    logger.error("Health check failed: {error}", {
      error: errorDetails(err),
    });
    return false;
  }
}
