import { useEffect, useRef, useState } from "react";
import type {
  BackupArtifactWire,
  BackupJobWire,
  BackupRestoreWire,
} from "@laber/api-client";
import { Alert, Button, Icon } from "@laber/ui";
import StableLabel from "@/components/StableLabel";
import { useRestoreBackupArtifact } from "@/lib/queries/backups";
import { toErrorMessage } from "@/lib/queries/actions";

function manifestRecord(manifest: unknown): Record<string, unknown> {
  return typeof manifest === "object" &&
    manifest !== null &&
    !Array.isArray(manifest)
    ? (manifest as Record<string, unknown>)
    : {};
}

export function artifactRecipe(
  artifact: BackupArtifactWire,
  job?: BackupJobWire | null
): string {
  const manifest = manifestRecord(artifact.manifest);
  if (typeof manifest.recipe === "string") return manifest.recipe;
  return job?.recipe ?? "";
}

function formatArchiveTime(artifact: BackupArtifactWire): string {
  const manifest = manifestRecord(artifact.manifest);
  const raw =
    typeof manifest.createdAt === "string"
      ? manifest.createdAt
      : artifact.createdAt;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? raw : date.toLocaleString();
}

function fileNameFromKey(key: string): string {
  const parts = key.split("/");
  return parts[parts.length - 1] || key;
}

export default function BackupRestoreDialog({
  artifact,
  job,
  onClose,
  onStarted,
}: {
  artifact: BackupArtifactWire;
  job: BackupJobWire | null;
  onClose: () => void;
  onStarted: (restore: BackupRestoreWire) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const checkboxRef = useRef<HTMLInputElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  const restoreMutation = useRestoreBackupArtifact();
  const jobName = job?.name ?? "(deleted job)";
  const stackName = job?.stackName ?? "Laber core";
  const destinationName =
    artifact.destinationName ?? artifact.destinationId;
  const archiveTime = formatArchiveTime(artifact);

  useEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    checkboxRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !restoreMutation.isPending) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, [onClose, restoreMutation.isPending]);

  function handleRestore() {
    if (!confirmed || restoreMutation.isPending) return;
    restoreMutation.mutate(
      { artifactId: artifact.id, force: false },
      {
        onSuccess: (restore) => {
          onStarted(restore);
          onClose();
        },
      }
    );
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <button
        type="button"
        className="drawer-backdrop absolute inset-0 bg-black/50"
        aria-label="Cancel restore"
        tabIndex={-1}
        onClick={() => {
          if (!restoreMutation.isPending) onClose();
        }}
      />
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="backup-restore-dialog-title"
        className="bg-surface-1 border-border relative z-10 flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col overflow-hidden rounded-xl border shadow-2xl"
      >
        <div className="border-border flex items-center justify-between border-b px-5 py-4">
          <h2
            id="backup-restore-dialog-title"
            className="text-sm font-semibold"
          >
            Restore backup archive?
          </h2>
          <button
            type="button"
            className="text-text-muted hover:bg-surface-2 hover:text-text-primary rounded-md p-1.5 active:scale-[0.96]"
            aria-label="Close restore dialog"
            disabled={restoreMutation.isPending}
            onClick={onClose}
          >
            <Icon>
              <path d="M4 4l8 8M12 4l-8 8" />
            </Icon>
          </button>
        </div>
        <div className="space-y-4 overflow-y-auto overscroll-contain px-5 py-5">
          <div className="bg-surface-2 border-border space-y-1.5 rounded-lg border p-3 text-xs">
            <p className="wrap-anywhere">
              <span className="text-text-muted">Job: </span>
              <span className="font-mono font-medium">{jobName}</span>
            </p>
            <p className="wrap-anywhere">
              <span className="text-text-muted">Stack: </span>
              <span className="font-mono font-medium">{stackName}</span>
            </p>
            <p className="wrap-anywhere">
              <span className="text-text-muted">Archive: </span>
              <span className="font-mono">{archiveTime}</span>
            </p>
            <p className="wrap-anywhere">
              <span className="text-text-muted">Destination: </span>
              <span className="font-mono font-medium">
                {destinationName}
              </span>
            </p>
            <p className="text-text-muted font-mono wrap-anywhere">
              {fileNameFromKey(artifact.key)}
            </p>
          </div>
          <p className="text-text-secondary text-sm">
            Restoring replaces files or volume data in the target
            containers. The recipe stops affected containers, restores the
            archived content, and starts them again. This cannot be undone
            automatically.
          </p>
          <label
            htmlFor="backup-restore-confirm-checkbox"
            className="text-text-secondary flex items-start gap-2 text-xs"
          >
            <input
              ref={checkboxRef}
              id="backup-restore-confirm-checkbox"
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
              disabled={restoreMutation.isPending}
              className="mt-0.5"
            />
            <span>
              I confirm restoring <strong>{jobName}</strong> from{" "}
              <strong>{destinationName}</strong> into{" "}
              <strong>{stackName}</strong>.
            </span>
          </label>
          {restoreMutation.isError && (
            <Alert variant="error" className="wrap-anywhere">
              {toErrorMessage(
                restoreMutation.error,
                "Failed to start restore"
              )}
            </Alert>
          )}
        </div>
        <div className="border-border flex justify-end gap-2 border-t px-5 py-4">
          <Button
            type="button"
            variant="secondary"
            disabled={restoreMutation.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={!confirmed || restoreMutation.isPending || !job}
            onClick={handleRestore}
          >
            <StableLabel
              active={restoreMutation.isPending}
              idle="Restore archive"
              alternate="Starting restore..."
            />
          </Button>
        </div>
      </div>
    </div>
  );
}
