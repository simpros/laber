import type { ActivityStatus } from "@laber/api-client";
import type { Tone } from "@laber/ui";

const LOG_TONE: Record<ActivityStatus, Tone> = {
  running: "warning",
  success: "success",
  error: "danger",
};

export const logTone = (status: ActivityStatus): Tone => LOG_TONE[status];
