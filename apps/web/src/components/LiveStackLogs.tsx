import { Alert, Button, StatusBadge, type Tone } from "@laber/ui";
import {
  STACK_ACTION_LABEL,
  type StackAction,
} from "@/lib/queries/stacks";
import { useStackLogs, type StackLogsStatus } from "@/lib/use-stack-logs";

const STATUS_LABEL: Record<StackLogsStatus, string> = {
  connecting: "Connecting",
  streaming: "Streaming",
  closed: "Closed",
};

const STATUS_TONE: Record<StackLogsStatus, Tone> = {
  connecting: "warning",
  streaming: "success",
  closed: "danger",
};

const STATUS_PLACEHOLDER: Record<StackLogsStatus, string> = {
  connecting: "Connecting to live logs...",
  streaming: "Waiting for log output...",
  closed: "Live stream closed",
};

export default function LiveStackLogs({
  name,
  enabled,
  action,
}: {
  name: string;
  enabled: boolean;
  action?: StackAction;
}) {
  const { output, status, unavailable, retry } = useStackLogs(name, {
    enabled,
  });

  if (!enabled) return null;

  return (
    <section
      aria-label="Live logs"
      className="bg-surface-2 border-border space-y-2 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-medium">Live logs</h2>
        <StatusBadge tone={STATUS_TONE[status]}>
          {STATUS_LABEL[status]}
        </StatusBadge>
        {action && (
          <span className="text-text-muted font-mono text-xs">
            {STACK_ACTION_LABEL[action]}
          </span>
        )}
      </div>
      {unavailable && (
        <Alert variant="warning">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>Live logs unavailable — showing deployment history</span>
            <Button size="sm" variant="secondary" onClick={retry}>
              Retry live logs
            </Button>
          </div>
        </Alert>
      )}
      <pre className="text-text-secondary bg-surface-0 max-h-72 overflow-auto rounded p-2 font-mono text-xs break-words whitespace-pre-wrap">
        {output || STATUS_PLACEHOLDER[status]}
      </pre>
    </section>
  );
}
