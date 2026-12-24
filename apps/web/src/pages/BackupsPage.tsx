import { useCallback, useState } from "react";
import type {
  BackupArtifactWire,
  BackupDestinationWire,
  BackupJobWire,
  BackupRestoreWire,
  BackupRunWire,
} from "@laber/api-client";
import { Button, Card, Icon, StatusBadge } from "@laber/ui";
import BackupDestinationDrawer from "@/components/BackupDestinationDrawer";
import BackupJobDrawer from "@/components/BackupJobDrawer";
import BackupRestoreDialog, {
  artifactRecipe,
} from "@/components/BackupRestoreDialog";
import ConfirmDialog from "@/components/ConfirmDialog";
import StableLabel from "@/components/StableLabel";
import { logTone } from "@/lib/status-tone";
import { timeAgo } from "@/lib/utils";
import {
  useBackupDestinations,
  useBackupJobs,
  useBackupRecipes,
  useBackupRestores,
  useBackupRuns,
  useDeleteBackupDestination,
  useDeleteBackupJob,
  useRunBackupJob,
  useTestBackupDestination,
} from "@/lib/queries/backups";
import { useStacks } from "@/lib/queries/stacks";
import { toErrorMessage } from "@/lib/queries/actions";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

function runDuration(run: BackupRunWire): string | null {
  if (!run.finishedAt) return null;
  const start = new Date(run.startedAt).getTime();
  const finish = new Date(run.finishedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(finish)) return null;
  const ms = Math.max(0, finish - start);
  if (ms < 1000) return `${ms} ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function fileNameFromKey(key: string): string {
  const parts = key.split("/");
  return parts[parts.length - 1] || key;
}

export function destinationSummary(
  destination: BackupDestinationWire
): string {
  if (destination.kind !== "s3")
    return "Local files under the laber data directory";
  const config =
    typeof destination.config === "object" &&
    destination.config !== null &&
    !Array.isArray(destination.config)
      ? (destination.config as Record<string, unknown>)
      : {};
  const bucket =
    typeof config.bucket === "string" ? config.bucket : "bucket";
  const endpoint =
    typeof config.endpoint === "string" ? config.endpoint : "";
  const prefix =
    typeof config.prefix === "string" && config.prefix !== ""
      ? `/${config.prefix}`
      : "";
  return `${endpoint} · ${bucket}${prefix}`;
}

function LoadingSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)]">
      <div className="space-y-3">
        {[0, 1, 2].map((index) => (
          <div
            key={index}
            className="bg-surface-2 border-border rounded-xl border p-4"
          >
            <div className="skeleton h-4 w-32" />
            <div className="skeleton mt-2 h-3 w-24" />
            <div className="mt-4 flex items-center gap-2">
              <div className="skeleton h-3 w-20" />
              <div className="skeleton ml-auto h-7 w-24" />
            </div>
          </div>
        ))}
      </div>
      <div className="bg-surface-2 border-border rounded-xl border">
        <div className="border-border flex items-center gap-2 border-b px-5 py-3">
          <div className="skeleton h-4 w-28" />
        </div>
        <div className="space-y-4 p-5">
          {[0, 1, 2].map((index) => (
            <div key={index}>
              <div className="skeleton h-4 w-24" />
              <div className="skeleton mt-2 h-3 w-44" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function RunHistory({
  run,
  job,
  expanded,
  onToggle,
  onRestore,
}: {
  run: BackupRunWire;
  job: BackupJobWire | null;
  expanded: boolean;
  onToggle: () => void;
  onRestore: (
    artifact: BackupArtifactWire,
    job: BackupJobWire | null
  ) => void;
}) {
  const duration = runDuration(run);
  return (
    <div className="px-5 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={logTone(run.status)}>{run.status}</StatusBadge>
        <StatusBadge tone="neutral">{run.trigger}</StatusBadge>
        <span
          className="text-text-muted ml-auto text-xs tabular-nums"
          title={formatDateTime(run.startedAt)}
        >
          {timeAgo(run.startedAt)}
        </span>
      </div>
      <div className="text-text-muted mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span title={formatDateTime(run.startedAt)}>
          Started {formatDateTime(run.startedAt)}
        </span>
        {duration && (
          <span className="tabular-nums">Duration {duration}</span>
        )}
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={`run-log-${run.id}`}
          className="text-accent underline-offset-2 hover:underline"
        >
          {expanded ? "Hide log" : "Show log"}
        </button>
      </div>

      {run.error && (
        <p className="text-danger mt-2 text-xs wrap-anywhere">
          {run.error}
        </p>
      )}

      {run.artifacts.length > 0 && (
        <ul className="mt-3 space-y-1.5" aria-label="Artifacts">
          {run.artifacts.map((artifact) => {
            const recipe = artifactRecipe(artifact, job);
            const manualSqlite = recipe === "sqlite";
            return (
              <li
                key={artifact.id}
                className="bg-surface-1 border-border flex flex-col gap-2 rounded-lg border px-3 py-2 sm:flex-row sm:items-center sm:gap-3"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <Icon size="sm" className="text-text-muted shrink-0">
                    <path d="M2 4.5h12v2H2zM3 6.5v7h10v-7M6.5 9.5h3" />
                  </Icon>
                  <div className="min-w-0">
                    <span className="block min-w-0 font-mono text-xs wrap-anywhere">
                      {fileNameFromKey(artifact.key)}
                    </span>
                    <span className="text-text-muted mt-0.5 block text-[11px] wrap-anywhere">
                      {artifact.destinationName ?? "Unknown destination"}
                    </span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 sm:shrink-0 sm:justify-end">
                  <span className="text-text-muted text-[11px] tabular-nums">
                    {formatBytes(artifact.bytes)}
                  </span>
                  <span
                    className="text-text-muted font-mono text-[11px]"
                    title={`sha256: ${artifact.sha256}`}
                  >
                    {artifact.sha256.slice(0, 12)}
                  </span>
                  <a
                    href={artifact.downloadUrl}
                    download
                    className="border-border hover:bg-surface-3 text-text-primary rounded-md border px-2 py-1 text-xs font-medium active:scale-[0.97]"
                    aria-label={`Download ${fileNameFromKey(artifact.key)}`}
                  >
                    Download
                  </a>
                  {manualSqlite ? (
                    <span className="text-text-muted text-[11px] wrap-anywhere">
                      Restore is manual for laber&apos;s database.{" "}
                      <a
                        href="https://github.com/simpros/laber/blob/main/docs/backups.md#restoring-the-sqlite-archive"
                        target="_blank"
                        rel="noreferrer"
                        className="text-accent underline-offset-2 hover:underline"
                      >
                        Restore instructions
                      </a>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onRestore(artifact, job)}
                      className="border-border hover:bg-surface-3 text-text-primary rounded-md border px-2 py-1 text-xs font-medium active:scale-[0.97]"
                      title={`Restore ${fileNameFromKey(artifact.key)} from ${artifact.destinationName ?? "destination"}`}
                    >
                      Restore
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {expanded && (
        <pre
          id={`run-log-${run.id}`}
          className="bg-surface-0 border-border text-text-secondary mt-3 max-h-64 overflow-auto overscroll-contain rounded-lg border p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap"
        >
          {run.log ||
            (run.status === "running"
              ? "Run in progress — watch the Activity panel for live output."
              : "(no log)")}
        </pre>
      )}
    </div>
  );
}

function RestoreHistoryItem({
  restore,
  artifactsById,
}: {
  restore: BackupRestoreWire;
  artifactsById: Map<string, BackupArtifactWire>;
}) {
  const artifact = artifactsById.get(restore.artifactId);
  return (
    <div className="px-5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={logTone(restore.status)}>
          {restore.status}
        </StatusBadge>
        <span className="min-w-0 truncate font-mono text-xs">
          {artifact
            ? `${fileNameFromKey(artifact.key)} · ${artifact.destinationName ?? "destination"}`
            : restore.artifactId}
        </span>
        <span
          className="text-text-muted ml-auto text-xs tabular-nums"
          title={formatDateTime(restore.startedAt)}
        >
          {timeAgo(restore.startedAt)}
        </span>
      </div>
      {restore.error && (
        <p className="text-danger mt-1.5 text-xs wrap-anywhere">
          {restore.error}
        </p>
      )}
      {restore.log && (
        <pre className="bg-surface-0 border-border text-text-secondary mt-2 max-h-48 overflow-auto overscroll-contain rounded-lg border p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap">
          {restore.log}
        </pre>
      )}
    </div>
  );
}

function DestinationTestControl({
  destination,
}: {
  destination: BackupDestinationWire;
}) {
  const mutation = useTestBackupDestination();
  const [result, setResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        size="sm"
        disabled={mutation.isPending}
        onClick={() => {
          setResult(null);
          mutation.mutate(destination.id, {
            onSuccess: (data) => setResult(data),
          });
        }}
      >
        <StableLabel
          active={mutation.isPending}
          idle="Test connection"
          alternate="Testing..."
        />
      </Button>
      {result && (
        <span
          className={`text-xs wrap-anywhere ${
            result.ok ? "text-success" : "text-danger"
          }`}
          role="status"
        >
          {result.message}
        </span>
      )}
      {mutation.isError && (
        <span className="text-danger text-xs wrap-anywhere" role="status">
          {toErrorMessage(mutation.error, "Connection test failed")}
        </span>
      )}
    </div>
  );
}

export default function BackupsPage() {
  const jobsQuery = useBackupJobs();
  const runsQuery = useBackupRuns();
  const recipesQuery = useBackupRecipes();
  const destinationsQuery = useBackupDestinations();
  const stacksQuery = useStacks();
  const runMutation = useRunBackupJob();
  const deleteMutation = useDeleteBackupJob();
  const deleteDestinationMutation = useDeleteBackupDestination();
  const jobsData = jobsQuery.data?.jobs ?? [];

  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [editing, setEditing] = useState<BackupJobWire | "new" | null>(
    null
  );
  const [editingDestination, setEditingDestination] = useState<
    BackupDestinationWire | "new" | null
  >(null);
  const [confirmDelete, setConfirmDelete] = useState<BackupJobWire | null>(
    null
  );
  const [confirmDeleteDestination, setConfirmDeleteDestination] =
    useState<BackupDestinationWire | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<{
    artifact: BackupArtifactWire;
    job: BackupJobWire | null;
  } | null>(null);
  const [expandedRuns, setExpandedRuns] = useState<Set<string>>(
    () => new Set()
  );

  const selectedJob =
    jobsData.find((job) => job.id === selectedJobId) ??
    jobsData[0] ??
    null;
  const restoresQuery = useBackupRestores(selectedJob?.id ?? null);

  const closeEditor = useCallback(() => setEditing(null), []);
  const closeConfirm = useCallback(() => setConfirmDelete(null), []);
  const closeDestinationEditor = useCallback(
    () => setEditingDestination(null),
    []
  );
  const closeDestinationConfirm = useCallback(
    () => setConfirmDeleteDestination(null),
    []
  );
  const closeRestore = useCallback(() => setRestoreTarget(null), []);

  const recipes = recipesQuery.data?.recipes ?? [];
  const destinations = destinationsQuery.data?.destinations ?? [];
  const stacks = (stacksQuery.data ?? []).map((stack) => ({
    id: stack.id,
    name: stack.name,
  }));
  const recipesReady = recipesQuery.data !== undefined;
  const destinationsReady = destinationsQuery.data !== undefined;

  const jobs = jobsData;
  const runs = (runsQuery.data?.runs ?? []).filter(
    (run) => selectedJob && run.jobId === selectedJob.id
  );
  const restores = restoresQuery.data?.restores ?? [];
  const artifactsById = new Map<string, BackupArtifactWire>();
  for (const run of runs) {
    for (const artifact of run.artifacts) {
      artifactsById.set(artifact.id, artifact);
    }
  }
  const recipeLabel = (kind: string) =>
    recipes.find((recipe) => recipe.kind === kind)?.label ?? kind;

  function toggleRun(runId: string) {
    setExpandedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }

  function handleRun(job: BackupJobWire) {
    runMutation.mutate(job.id, {
      onSuccess: (run) => {
        setSelectedJobId(job.id);
        setExpandedRuns((prev) => new Set(prev).add(run.id));
      },
    });
  }

  function handleConfirmDelete() {
    if (!confirmDelete) return;
    const jobId = confirmDelete.id;
    deleteMutation.mutate(jobId, {
      onSuccess: () => {
        if (selectedJobId === jobId) setSelectedJobId(null);
      },
      onSettled: () => setConfirmDelete(null),
    });
  }

  function handleConfirmDeleteDestination() {
    if (!confirmDeleteDestination) return;
    deleteDestinationMutation.mutate(confirmDeleteDestination.id, {
      onSettled: () => setConfirmDeleteDestination(null),
    });
  }

  const editingJob = editing === "new" ? null : editing;
  const editingDestinationValue =
    editingDestination === "new" ? null : editingDestination;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            Backups
          </h1>
          <p className="text-text-secondary mt-1 text-sm">
            Capture stacks and laber data to local and S3-compatible
            storage
          </p>
        </div>
        <Button
          variant="primary"
          onClick={() => setEditing("new")}
          disabled={!recipesReady || !destinationsReady}
          title={
            !recipesReady || !destinationsReady
              ? "Loading recipes and destinations..."
              : undefined
          }
        >
          New backup job
        </Button>
      </div>

      <section
        aria-label="Backup destinations"
        className="bg-surface-2 border-border rounded-xl border shadow-sm shadow-black/5"
      >
        <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
          <div>
            <h2 className="text-sm font-semibold">Destinations</h2>
            <p className="text-text-muted mt-0.5 text-xs">
              Local storage and S3-compatible buckets for backup archives
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setEditingDestination("new")}
          >
            New destination
          </Button>
        </div>
        {destinationsQuery.data === undefined ? (
          destinationsQuery.isPending ? (
            <div className="space-y-3 p-5" role="status">
              <div className="skeleton h-4 w-32" />
              <div className="skeleton h-3 w-48" />
            </div>
          ) : (
            <p className="text-danger p-5 text-sm wrap-anywhere">
              {toErrorMessage(
                destinationsQuery.error,
                "Failed to load backup destinations"
              )}
            </p>
          )
        ) : (
          <ul className="divide-border divide-y">
            {destinations.map((destination) => (
              <li
                key={destination.id}
                className="flex flex-wrap items-center gap-3 px-5 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-medium wrap-anywhere">
                      {destination.name}
                    </span>
                    <StatusBadge tone="neutral">
                      {destination.kind === "s3" ? "S3" : "Local"}
                    </StatusBadge>
                    {destination.name === "local" && (
                      <span className="text-text-muted text-[11px]">
                        Built-in
                      </span>
                    )}
                    {destination.kind === "s3" &&
                      destination.hasSecret && (
                        <span className="text-text-muted text-[11px]">
                          Secret stored
                        </span>
                      )}
                  </div>
                  <p className="text-text-muted mt-0.5 text-xs wrap-anywhere">
                    {destinationSummary(destination)}
                  </p>
                </div>
                {destination.kind === "s3" && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <DestinationTestControl destination={destination} />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setEditingDestination(destination)}
                    >
                      Edit
                    </Button>
                    <button
                      type="button"
                      className="text-text-muted hover:text-danger hover:bg-danger/10 rounded-md p-1.5 active:scale-[0.96]"
                      title="Delete backup destination"
                      aria-label={`Delete backup destination ${destination.name}`}
                      onClick={() =>
                        setConfirmDeleteDestination(destination)
                      }
                    >
                      <Icon>
                        <path d="M2.5 4.5h11M5.5 4.5V3a1 1 0 011-1h3a1 1 0 011 1v1.5M6.5 7v4M9.5 7v4M3.5 4.5l.5 8.5a1 1 0 001 1h6a1 1 0 001-1l.5-8.5" />
                      </Icon>
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {jobsQuery.isPending ? (
        <LoadingSkeleton />
      ) : jobsQuery.data === undefined ? (
        <div
          role="alert"
          className="bg-danger/5 border-danger/20 text-danger rounded-xl border p-4 text-sm wrap-anywhere"
        >
          {jobsQuery.error instanceof Error
            ? jobsQuery.error.message
            : "Failed to load backup jobs"}
        </div>
      ) : jobs.length === 0 ? (
        <Card className="px-6 py-16 text-center">
          <Icon size="lg" className="mx-auto h-12 w-12 opacity-20">
            <path d="M2 4.5h12v2H2zM3 6.5v7h10v-7M6.5 9.5h3" />
          </Icon>
          <p className="text-text-secondary mt-4 text-sm">
            No backup jobs yet. Create a job to capture a stack or
            laber&apos;s database.
          </p>
          <Button
            variant="primary"
            className="mt-4"
            onClick={() => setEditing("new")}
            disabled={!recipesReady || !destinationsReady}
          >
            New backup job
          </Button>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)]">
          <section aria-label="Backup jobs" className="space-y-3">
            {jobs.map((job) => {
              const selected = job.id === selectedJob?.id;
              const running = job.lastRun?.status === "running";
              const starting =
                runMutation.isPending && runMutation.variables === job.id;
              return (
                <div
                  key={job.id}
                  className={`rounded-xl border p-4 shadow-sm shadow-black/5 ${
                    selected
                      ? "border-accent/40 bg-accent/5"
                      : "border-border bg-surface-2"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedJobId(job.id)}
                      aria-pressed={selected}
                      className="min-w-0 flex-1 text-left"
                    >
                      <h3 className="font-mono text-sm font-semibold wrap-anywhere">
                        {job.name}
                      </h3>
                      <p className="text-text-muted mt-0.5 text-xs wrap-anywhere">
                        {job.stackName ?? "Laber core"} ·{" "}
                        {recipeLabel(job.recipe)}
                      </p>
                    </button>
                    <StatusBadge
                      tone={
                        job.lastRun
                          ? logTone(job.lastRun.status)
                          : "neutral"
                      }
                      className="shrink-0 rounded-full px-2"
                    >
                      {job.lastRun?.status ?? "not run"}
                    </StatusBadge>
                  </div>

                  {job.lastRun?.error && (
                    <p className="text-danger mt-2 text-xs wrap-anywhere">
                      {job.lastRun.error}
                    </p>
                  )}

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="text-text-muted text-xs">
                      {job.lastRun
                        ? `Last run ${timeAgo(job.lastRun.startedAt)}`
                        : "Never run"}
                    </span>
                    <div className="ml-auto flex items-center gap-1.5">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={running || starting || !job.enabled}
                        onClick={() => handleRun(job)}
                        title={
                          !job.enabled
                            ? "Enable this job to run it"
                            : running
                              ? "A run is already in progress"
                              : undefined
                        }
                      >
                        <StableLabel
                          active={starting || running}
                          idle="Run now"
                          alternate={
                            starting ? "Starting..." : "Running..."
                          }
                        />
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!recipesReady || !destinationsReady}
                        onClick={() => setEditing(job)}
                      >
                        Edit
                      </Button>
                      <button
                        type="button"
                        className="text-text-muted hover:text-danger hover:bg-danger/10 rounded-md p-1.5 active:scale-[0.96]"
                        title="Delete backup job"
                        aria-label={`Delete backup job ${job.name}`}
                        onClick={() => setConfirmDelete(job)}
                      >
                        <Icon>
                          <path d="M2.5 4.5h11M5.5 4.5V3a1 1 0 011-1h3a1 1 0 011 1v1.5M6.5 7v4M9.5 7v4M3.5 4.5l.5 8.5a1 1 0 001 1h6a1 1 0 001-1l.5-8.5" />
                        </Icon>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </section>

          <div className="min-w-0 space-y-4">
            <section
              aria-label="Run history"
              className="bg-surface-2 border-border rounded-xl border shadow-sm shadow-black/5"
            >
              <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold">Run history</h2>
                  {selectedJob && (
                    <p className="text-text-muted mt-0.5 truncate font-mono text-xs">
                      {selectedJob.name}
                    </p>
                  )}
                </div>
                {selectedJob && (
                  <span className="text-text-muted text-xs">
                    {runs.length} run{runs.length === 1 ? "" : "s"}
                  </span>
                )}
              </div>

              {runsQuery.data === undefined ? (
                runsQuery.isPending ? (
                  <div
                    className="space-y-4 p-5"
                    role="status"
                    aria-label="Loading runs"
                  >
                    {[0, 1].map((index) => (
                      <div key={index}>
                        <div className="skeleton h-4 w-24" />
                        <div className="skeleton mt-2 h-3 w-44" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <p
                    role="alert"
                    className="text-danger p-5 text-sm wrap-anywhere"
                  >
                    {runsQuery.error instanceof Error
                      ? runsQuery.error.message
                      : "Failed to load backup runs"}
                  </p>
                )
              ) : runs.length === 0 ? (
                <p className="text-text-muted p-5 text-sm">
                  No runs yet for this job. Use Run now to create the first
                  archive.
                </p>
              ) : (
                <div className="divide-border divide-y">
                  {runs.map((run) => (
                    <RunHistory
                      key={run.id}
                      run={run}
                      job={selectedJob}
                      expanded={expandedRuns.has(run.id)}
                      onToggle={() => toggleRun(run.id)}
                      onRestore={(artifact, job) =>
                        setRestoreTarget({ artifact, job })
                      }
                    />
                  ))}
                </div>
              )}
            </section>

            {selectedJob && (
              <section
                aria-label="Restore history"
                className="bg-surface-2 border-border rounded-xl border shadow-sm shadow-black/5"
              >
                <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold">
                      Restore history
                    </h2>
                    <p className="text-text-muted mt-0.5 truncate font-mono text-xs">
                      {selectedJob.name}
                    </p>
                  </div>
                  <span className="text-text-muted text-xs">
                    {restores.length} restore
                    {restores.length === 1 ? "" : "s"}
                  </span>
                </div>
                {restoresQuery.data === undefined ? (
                  restoresQuery.isPending ? (
                    <div className="space-y-3 p-5" role="status">
                      <div className="skeleton h-4 w-28" />
                      <div className="skeleton h-3 w-44" />
                    </div>
                  ) : (
                    <p className="text-danger p-5 text-sm wrap-anywhere">
                      {toErrorMessage(
                        restoresQuery.error,
                        "Failed to load restore history"
                      )}
                    </p>
                  )
                ) : restores.length === 0 ? (
                  <p className="text-text-muted p-5 text-sm">
                    No restores yet for this job. Use Restore on an
                    artifact to start one.
                  </p>
                ) : (
                  <div className="divide-border divide-y">
                    {restores.map((restore) => (
                      <RestoreHistoryItem
                        key={restore.id}
                        restore={restore}
                        artifactsById={artifactsById}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>
      )}

      {editing !== null && recipesReady && destinationsReady && (
        <BackupJobDrawer
          key={editingJob?.id ?? "new"}
          job={editingJob}
          recipes={recipes}
          destinations={destinations}
          stacks={stacks}
          onClose={closeEditor}
          onSaved={(saved) => {
            setSelectedJobId(saved.id);
            setEditing(null);
          }}
        />
      )}

      {editingDestination !== null && (
        <BackupDestinationDrawer
          key={
            editingDestination === "new" ? "new" : editingDestination.id
          }
          destination={editingDestinationValue}
          onClose={closeDestinationEditor}
          onSaved={(saved) => {
            setEditingDestination(null);
            void saved;
          }}
        />
      )}

      {(runMutation.isError ||
        deleteMutation.isError ||
        deleteDestinationMutation.isError) && (
        <div className="fixed inset-x-4 bottom-4 z-30 flex flex-col gap-2 sm:inset-x-auto sm:right-4 sm:w-[min(24rem,calc(100vw-2rem))]">
          {runMutation.isError && (
            <div
              role="alert"
              className="bg-danger/10 border-danger/20 text-danger rounded-xl border p-4 text-sm wrap-anywhere shadow-xl"
            >
              {toErrorMessage(
                runMutation.error,
                "Failed to start backup run"
              )}
            </div>
          )}
          {deleteMutation.isError && (
            <div
              role="alert"
              className="bg-danger/10 border-danger/20 text-danger rounded-xl border p-4 text-sm wrap-anywhere shadow-xl"
            >
              {toErrorMessage(
                deleteMutation.error,
                "Failed to delete backup job"
              )}
            </div>
          )}
          {deleteDestinationMutation.isError && (
            <div
              role="alert"
              className="bg-danger/10 border-danger/20 text-danger rounded-xl border p-4 text-sm wrap-anywhere shadow-xl"
            >
              {toErrorMessage(
                deleteDestinationMutation.error,
                "Failed to delete backup destination"
              )}
            </div>
          )}
        </div>
      )}

      {confirmDelete && (
        <ConfirmDialog
          title="Delete backup job?"
          message={`“${confirmDelete.name}” and its run history will be removed. Existing archive files on disk are not deleted.`}
          confirmLabel="Delete job"
          pendingLabel="Deleting..."
          pending={
            deleteMutation.isPending &&
            deleteMutation.variables === confirmDelete.id
          }
          onConfirm={handleConfirmDelete}
          onCancel={closeConfirm}
        />
      )}

      {confirmDeleteDestination && (
        <ConfirmDialog
          title="Delete backup destination?"
          message={`“${confirmDeleteDestination.name}” will be removed. Destinations still referenced by backup jobs or stored artifacts cannot be deleted.`}
          confirmLabel="Delete destination"
          pendingLabel="Deleting..."
          pending={
            deleteDestinationMutation.isPending &&
            deleteDestinationMutation.variables ===
              confirmDeleteDestination.id
          }
          onConfirm={handleConfirmDeleteDestination}
          onCancel={closeDestinationConfirm}
        />
      )}

      {restoreTarget && (
        <BackupRestoreDialog
          artifact={restoreTarget.artifact}
          job={restoreTarget.job}
          onClose={closeRestore}
          onStarted={() => {
            setRestoreTarget(null);
          }}
        />
      )}
    </div>
  );
}
