import { useState } from "react";
import type {
  PinMode,
  UpdateState,
  VersionStatus,
} from "@laber/api-client";
import { Button, Card, CardHeader } from "@laber/ui";
import ConfirmDialog from "@/components/ConfirmDialog";
import { toErrorMessage } from "@/lib/queries/actions";
import {
  isUpdateInFlight,
  isUpdateRejection,
  useReloadOnVersion,
  useStartUpdate,
  useSystemUpdate,
  useUpdatePin,
  useUpdateProgress,
  type UpdateAttempt,
} from "@/lib/queries/system";
import { timeAgo } from "@/lib/utils";

const COMPOSE_FILE = "laber/docker-compose.yaml";
const COMMIT_HINT = `leaves ${COMPOSE_FILE} with an uncommitted change. Commit the one-line bump in simpros/homelab.`;

const PIN_TARGET: Record<PinMode, string> = {
  literal: `the image pin in ${COMPOSE_FILE}`,
  env: "LABER_VERSION in laber's env file",
};

const STATUS_TEXT: Record<UpdateState["status"], string> = {
  pulling: "pulling the image",
  restarting: "restarting the container",
  succeeded: "finished",
  failed: "failed",
};

function HostChecks({
  title,
  detail,
  helper,
  logPath,
}: {
  title: string;
  detail: string;
  helper?: string;
  logPath?: string;
}) {
  return (
    <div role="alert" className="space-y-2">
      <p className="text-danger font-medium">{title}</p>
      <p className="text-text-secondary">{detail}</p>
      <p className="text-text-secondary">
        Check on the host. The helper container is removed when it exits;
        the log file stays.
      </p>
      <pre className="bg-surface-3 rounded-lg p-3 font-mono text-xs whitespace-pre-wrap">
        {helper
          ? `docker logs ${helper}`
          : "docker ps --filter name=laber-update-"}
        {logPath && `\ncat ${logPath}`}
      </pre>
    </div>
  );
}

export default function SystemUpdate({
  version,
}: {
  version: VersionStatus;
}) {
  const start = useStartUpdate();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<UpdateAttempt | null>(null);
  const [timedOut, setTimedOut] = useState<string | null>(null);
  // After the timeout nothing else notices that the update ended.
  const { data } = useSystemUpdate({ pollInFlight: timedOut !== null });
  const update = data?.update;

  const inFlight = isUpdateInFlight(update);
  // An update started before this page was opened is followed as well.
  const watched =
    timedOut !== null
      ? null
      : (attempt ?? (update && inFlight ? { to: update.to } : null));

  useUpdateProgress(watched, {
    onUpdated: () => window.location.reload(),
    onFailed: () => setAttempt(null),
    onTimeout: () => {
      setTimedOut(watched?.to ?? null);
      setAttempt(null);
    },
  });

  const finishedLate =
    timedOut !== null &&
    update?.to === timedOut &&
    update.status === "succeeded";
  useReloadOnVersion(finishedLate ? timedOut : null);

  function confirm(to: string) {
    setConfirming(null);
    setTimedOut(null);
    setAttempt({ to, previousStartedAt: update?.startedAt });
    start.mutate(to, {
      onError: (error) => {
        if (isUpdateRejection(error)) setAttempt(null);
      },
    });
  }

  const target = version.updateAvailable ? version.latest : null;
  const { data: pin } = useUpdatePin({ enabled: target !== null });
  const pinMode = pin?.pinMode;
  const failed =
    update?.status === "failed" && update.to !== version.current
      ? update
      : null;
  const installed =
    update?.status === "succeeded" && update.to === version.current
      ? update
      : null;

  if (!target && !watched && !timedOut && !failed && !installed) {
    return null;
  }

  function renderBody() {
    if (watched) {
      const pulling =
        update?.to === watched.to && update.status === "pulling";
      return (
        <p role="status" className="font-medium">
          {pulling
            ? `Pulling ghcr.io/simpros/laber:${watched.to}…`
            : `Restarting laber → ${watched.to}…`}
        </p>
      );
    }
    if (timedOut) {
      const known = update?.to === timedOut ? update : null;
      return (
        <HostChecks
          title={`laber ${timedOut} has not come up yet`}
          detail={
            known
              ? `Last known state: ${STATUS_TEXT[known.status]}${known.error ? ` (${known.error})` : ""}.`
              : "laber did not report the state of the update."
          }
          helper={known?.helper}
          logPath={data?.logPath}
        />
      );
    }
    if (isUpdateRejection(start.error)) {
      return (
        <p role="alert" className="text-danger">
          {toErrorMessage(start.error, "Update failed")}
        </p>
      );
    }
    if (failed) {
      return (
        <HostChecks
          title={`The update to ${failed.to} failed`}
          detail={failed.error ?? "No reason was recorded."}
          helper={failed.helper}
          logPath={data?.logPath}
        />
      );
    }
    if (installed) {
      return (
        <p className="text-text-secondary">
          Updated from {installed.from} to {installed.to}{" "}
          {timeAgo(new Date(installed.startedAt).toISOString())}.{" "}
          {installed.pinMode === "env"
            ? `The new version is pinned as ${PIN_TARGET.env}.`
            : `The new image pin ${COMMIT_HINT}`}
        </p>
      );
    }
    return (
      <p className="text-text-secondary">
        The UI disconnects briefly while laber restarts.
        {pinMode === "env" && ` The update changes ${PIN_TARGET.env}.`}
        {pinMode === "literal" && ` The update ${COMMIT_HINT}`}
      </p>
    );
  }

  return (
    <Card>
      <CardHeader
        title="Update"
        actions={
          target && (
            <Button
              size="sm"
              variant="primary"
              disabled={watched !== null || inFlight || finishedLate}
              onClick={() => setConfirming(target)}
            >
              Update to {target}
            </Button>
          )
        }
      />
      <div className="px-5 py-4 text-sm wrap-anywhere">{renderBody()}</div>
      {confirming && (
        <ConfirmDialog
          title={`Update to ${confirming}?`}
          message={`laber will pull ghcr.io/simpros/laber:${confirming}, rewrite ${pinMode ? PIN_TARGET[pinMode] : "its version pin"} and restart. The UI disconnects briefly.`}
          confirmLabel="Update laber"
          pendingLabel="Updating..."
          pending={false}
          onConfirm={() => confirm(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </Card>
  );
}
