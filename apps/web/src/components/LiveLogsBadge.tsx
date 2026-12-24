import { StatusBadge, type Tone } from "@laber/ui";
import type { LiveLogsStatus } from "@/lib/use-live-logs";

const STATUS_LABEL: Record<LiveLogsStatus, string> = {
  connecting: "Connecting",
  streaming: "Streaming",
  closed: "Closed",
};

const STATUS_TONE: Record<LiveLogsStatus, Tone> = {
  connecting: "warning",
  streaming: "success",
  closed: "danger",
};

export default function LiveLogsBadge({
  status,
}: {
  status: LiveLogsStatus;
}) {
  return (
    <StatusBadge tone={STATUS_TONE[status]}>
      {STATUS_LABEL[status]}
    </StatusBadge>
  );
}
