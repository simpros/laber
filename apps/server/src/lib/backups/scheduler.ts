import { backupJobs, db } from "@laber/db";
import { eq } from "drizzle-orm";
import { errorMessage, getLogger } from "@laber/logging";
import { ValidationError } from "../errors";
import { startScheduledBackupRun } from "./service";

const logger = getLogger("server", "backups");

export type CronHandle = {
  stop: () => void;
  ref?: () => void;
  unref?: () => void;
};

export type SchedulerRuntime = {
  cron: (expression: string, callback: () => void) => CronHandle;
  now: () => Date;
};

function createNativeCron(
  expression: string,
  callback: () => void
): CronHandle {
  return Bun.cron(expression, callback) as unknown as CronHandle;
}

const defaultRuntime: SchedulerRuntime = {
  cron: (expression, callback) => createNativeCron(expression, callback),
  now: () => new Date(),
};

let runtime: SchedulerRuntime = defaultRuntime;
const handles = new Map<string, CronHandle>();

export function setBackupSchedulerRuntime(next: SchedulerRuntime): void {
  stopAllBackupSchedules();
  runtime = next;
}

export function resetBackupSchedulerRuntime(): void {
  stopAllBackupSchedules();
  runtime = defaultRuntime;
}

export function getBackupSchedulerNow(): Date {
  return runtime.now();
}

export function getScheduledBackupJobIds(): string[] {
  return Array.from(handles.keys());
}

export type CronSchedulePreview = {
  expression: string;
  valid: boolean;
  nextRun: string | null;
  error: string | null;
  timezone: string;
};

export function getServerTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function previewCronSchedule(
  expression: string,
  from: Date = getBackupSchedulerNow()
): CronSchedulePreview {
  const trimmed = expression.trim();
  const timezone = getServerTimezone();
  if (trimmed === "") {
    return {
      expression: trimmed,
      valid: false,
      nextRun: null,
      error: "expression is empty",
      timezone,
    };
  }
  try {
    const next = Bun.cron.parse(
      trimmed as Parameters<typeof Bun.cron.parse>[0],
      from
    );
    if (next === null) {
      return {
        expression: trimmed,
        valid: false,
        nextRun: null,
        error: "expression has no future occurrences",
        timezone,
      };
    }
    return {
      expression: trimmed,
      valid: true,
      nextRun: next.toISOString(),
      error: null,
      timezone,
    };
  } catch (error) {
    return {
      expression: trimmed,
      valid: false,
      nextRun: null,
      error: errorMessage(error),
      timezone,
    };
  }
}

export function validateCronSchedule(expression: string): string {
  const preview = previewCronSchedule(expression);
  if (!preview.valid) {
    throw new ValidationError(
      `Invalid cron schedule ${JSON.stringify(expression)}: ${preview.error ?? "invalid expression"}`
    );
  }
  return preview.expression;
}

export async function syncJobSchedule(jobId: string): Promise<void> {
  const existing = handles.get(jobId);
  if (existing) {
    existing.stop();
    handles.delete(jobId);
  }
  const [job] = await db
    .select({
      id: backupJobs.id,
      enabled: backupJobs.enabled,
      schedule: backupJobs.schedule,
    })
    .from(backupJobs)
    .where(eq(backupJobs.id, jobId))
    .limit(1);
  if (!job || !job.enabled || job.schedule === null) return;
  const expression = job.schedule.trim();
  if (expression === "") return;
  try {
    const handle = runtime.cron(expression, () => {
      void startScheduledBackupRun(jobId).catch((error) => {
        logger.warn(
          "Scheduled backup run for job {jobId} could not start: {error}",
          { jobId, error: errorMessage(error) }
        );
      });
    });
    handles.set(jobId, handle);
  } catch (error) {
    logger.warn("Could not schedule backup job {jobId}: {error}", {
      jobId,
      error: errorMessage(error),
    });
  }
}

export async function startBackupScheduler(): Promise<void> {
  const jobs = await db
    .select({ id: backupJobs.id })
    .from(backupJobs)
    .where(eq(backupJobs.enabled, true));
  for (const job of jobs) {
    await syncJobSchedule(job.id);
  }
}

export function stopAllBackupSchedules(): void {
  for (const [jobId, handle] of handles) {
    try {
      handle.stop();
    } catch (error) {
      logger.warn(
        "Could not stop backup schedule for job {jobId}: {error}",
        {
          jobId,
          error: errorMessage(error),
        }
      );
    }
  }
  handles.clear();
}
