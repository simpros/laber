import { runMigrations } from "@laber/db";
import { errorDetails, getLogger } from "@laber/logging";
import { app } from "./app";
import { env } from "./env";
import { listen } from "./listen";
import { migrateAllStackSecrets } from "./libs/stack-secret-migration";
import { pruneOrphanStackSecrets } from "./routes/repositories/service";
import { pruneOrphanPinTrees } from "./libs/stack-pins";
import { recoverInterruptedBackupRuns } from "./routes/backups/service";
import { startBackupScheduler } from "./routes/backups/scheduler";

const logger = getLogger("server");

try {
  runMigrations();
} catch (err) {
  logger.error("Failed to run database migrations: {error}", {
    error: errorDetails(err),
  });
  process.exit(1);
}

try {
  await recoverInterruptedBackupRuns();
} catch (err) {
  logger.error("Failed to recover interrupted backup runs: {error}", {
    error: errorDetails(err),
  });
}

const port = env.PORT;

listen(app, port);

try {
  await startBackupScheduler();
} catch (err) {
  logger.error("Failed to register backup schedules: {error}", {
    error: errorDetails(err),
  });
}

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
