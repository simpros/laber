import { backupJobs, db } from "@laber/db";
import { and, eq } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import { DomainError } from "../errors";
import { runBackupJobToCompletion } from "./service";

const logger = getLogger("server", "backups");

// A plain DomainError keeps the specific pre-deploy message: runLoggedAction
// rewrites ActionFailedError messages to the action's generic failure message.
function preDeployFailure(message: string): DomainError {
  return new DomainError(message, "action_failed");
}

export async function runPreDeployBackups(options: {
  stackId: string;
  stackName: string;
  log: (chunk: string) => void;
}): Promise<void> {
  const jobs = await db
    .select()
    .from(backupJobs)
    .where(
      and(
        eq(backupJobs.stackId, options.stackId),
        eq(backupJobs.enabled, true),
        eq(backupJobs.backupBeforeDeploy, true)
      )
    )
    .orderBy(backupJobs.createdAt);
  for (const job of jobs) {
    options.log(`Running pre-deploy backup job ${job.name}...\n`);
    let run;
    try {
      run = await runBackupJobToCompletion(job.id, "pre-deploy");
    } catch (error) {
      const message = `Pre-deploy backup job "${job.name}" failed: ${errorMessage(error)}`;
      if (job.backupContinueOnFailure) {
        logger.warn("{warning}", { warning: message });
        options.log(`Warning: ${message}; continuing deploy.\n`);
        continue;
      }
      throw preDeployFailure(message);
    }
    if (run.status !== "success") {
      const detail =
        run.error ?? `run ${run.id} ended with status ${run.status}`;
      const message = `Pre-deploy backup job "${job.name}" failed (run ${run.id}): ${detail}`;
      if (job.backupContinueOnFailure) {
        logger.warn("{warning}", { warning: message });
        options.log(`Warning: ${message}; continuing deploy.\n`);
        continue;
      }
      throw preDeployFailure(message);
    }
    options.log(
      `Pre-deploy backup job ${job.name} completed (run ${run.id})\n`
    );
  }
}
