import { runMigrations } from "@laber/db";
import { errorDetails, getLogger } from "@laber/logging";
import { app } from "./app";
import { listen } from "./listen";
import { migrateAllStackSecrets } from "./lib/stack-secret-migration";
import { pruneOrphanStackSecrets } from "./lib/repositories";
import { pruneOrphanPinTrees } from "./lib/stack-pins";

const logger = getLogger("server");

try {
  runMigrations();
} catch (err) {
  logger.error("Failed to run database migrations: {error}", {
    error: errorDetails(err),
  });
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3001);

listen(app, port);

logger.info(`laber API listening on http://localhost:${port}`);

void (async () => {
  try {
    for (const warning of await pruneOrphanStackSecrets()) {
      logger.warn("{warning}", { warning });
    }
  } catch (err) {
    logger.error("Failed to sweep orphaned stack secrets: {error}", {
      error: errorDetails(err),
    });
  }
  try {
    for (const warning of await pruneOrphanPinTrees()) {
      logger.warn("{warning}", { warning });
    }
  } catch (err) {
    logger.error("Failed to sweep orphaned pin trees: {error}", {
      error: errorDetails(err),
    });
  }
  try {
    await migrateAllStackSecrets((warning) =>
      logger.warn("{warning}", { warning })
    );
  } catch (err) {
    logger.error("Failed to migrate legacy stack secrets: {error}", {
      error: errorDetails(err),
    });
  }
})();
