import type { ReactNode } from "react";
import type { VersionStatus } from "@laber/api-client";
import { Button, Card, CardHeader } from "@laber/ui";
import QueryStatus from "@/components/QueryStatus";
import StableLabel from "@/components/StableLabel";
import SystemUpdate from "@/components/SystemUpdate";
import { toErrorMessage } from "@/lib/queries/actions";
import {
  useCheckForUpdates,
  useSystemVersion,
} from "@/lib/queries/system";
import { timeAgo } from "@/lib/utils";

function VersionField({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note: string;
}) {
  return (
    <div className="min-w-0 wrap-anywhere">
      <dt className="text-text-secondary text-xs">{label}</dt>
      <dd className="mt-1">
        <span className="font-mono text-xl font-semibold tabular-nums">
          {value}
        </span>
        <span className="text-text-muted mt-1 block text-xs">{note}</span>
      </dd>
    </div>
  );
}

function updateMessage(status: VersionStatus): ReactNode {
  if (status.error) {
    return (
      <span className="text-warning">
        Could not check for updates: {status.error}
      </span>
    );
  }
  if (status.updateAvailable) {
    return (
      <span className="text-accent font-medium">
        Update available: {status.current} → {status.latest}
      </span>
    );
  }
  return <span className="text-success">Up to date</span>;
}

export default function SystemPage() {
  const query = useSystemVersion();
  const check = useCheckForUpdates();

  return (
    <QueryStatus query={query} failedMessage="Failed to load the version">
      {(status) => (
        <div className="space-y-6">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              System
            </h1>
            <p className="text-text-secondary mt-1 text-sm">
              The laber version you run and the latest one published
            </p>
          </div>

          <Card>
            <CardHeader
              title="Version"
              actions={
                <Button
                  size="sm"
                  disabled={check.isPending}
                  onClick={() => check.mutate()}
                >
                  <StableLabel
                    active={check.isPending}
                    idle="Check again"
                    alternate="Checking..."
                  />
                </Button>
              }
            />
            <dl className="grid grid-cols-1 gap-5 px-5 py-4 sm:grid-cols-2">
              <VersionField
                label="Running"
                value={status.current}
                note="Installed on this machine"
              />
              <VersionField
                label="Latest published"
                value={status.latest ?? "Unknown"}
                note={`Checked ${timeAgo(new Date(status.checkedAt).toISOString())}`}
              />
            </dl>
            {/* Last in the card, so a longer message moves nothing. */}
            <p
              role="status"
              className="border-border border-t px-5 py-3 text-sm wrap-anywhere"
            >
              {check.isError ? (
                <span className="text-danger">
                  {toErrorMessage(check.error, "Update check failed")}
                </span>
              ) : (
                updateMessage(status)
              )}
            </p>
          </Card>

          <SystemUpdate version={status} />
        </div>
      )}
    </QueryStatus>
  );
}
