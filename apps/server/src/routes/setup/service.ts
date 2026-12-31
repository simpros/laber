import { count } from "drizzle-orm";
import { db, user } from "@laber/db";

export async function needsSetup(): Promise<boolean> {
  const [result] = await db.select({ count: count() }).from(user);
  return result.count === 0;
}
