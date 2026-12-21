import { runMigrations } from "@laber/db";
import { errorDetails, getLogger } from "@laber/logging";
import { app } from "./app";
import { migrateAllStackSecrets } from "./lib/stack-secret-migration";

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
  await migrateAllStackSecrets((warning) =>
    logger.warn("{warning}", { warning })
  );
} catch (err) {
  logger.error("Failed to migrate legacy stack secrets: {error}", {
    error: errorDetails(err),
  });
}

const port = Number(process.env.PORT ?? 3001);

app.listen(port);

logger.info(`laber API listening on http://localhost:${port}`);
