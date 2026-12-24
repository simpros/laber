import { useQuery } from "@tanstack/react-query";
import { api, unwrap } from "@/lib/api";
import { queryKeys, useApiMutation } from "./actions";

export function useBackupJobs() {
  return useQuery({
    queryKey: queryKeys.backupsJobs,
    queryFn: async () => unwrap(await api.api.backups.jobs.get()),
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.jobs.some((job) => job.lastRun?.status === "running")
        ? 1200
        : false;
    },
  });
}

export function useBackupRuns() {
  return useQuery({
    queryKey: queryKeys.backupsRuns,
    queryFn: async () => unwrap(await api.api.backups.runs.get()),
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.runs.some((run) => run.status === "running")
        ? 1200
        : false;
    },
  });
}

export function useBackupDestinations() {
  return useQuery({
    queryKey: queryKeys.backupsDestinations,
    queryFn: async () => unwrap(await api.api.backups.destinations.get()),
  });
}

export function useBackupRecipes() {
  return useQuery({
    queryKey: queryKeys.backupsRecipes,
    queryFn: async () => unwrap(await api.api.backups.recipes.get()),
  });
}

export function useBackupRestores(jobId: string | null) {
  return useQuery({
    queryKey: [...queryKeys.backupsRestores, jobId ?? ""] as const,
    queryFn: async () =>
      unwrap(
        await api.api.backups.restores.get({
          query: jobId ? { jobId } : {},
        })
      ),
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.restores.some((restore) => restore.status === "running")
        ? 1200
        : false;
    },
  });
}

export function useBackupSchedulePreview(expression: string) {
  return useQuery({
    queryKey: queryKeys.backupsSchedulePreview(expression),
    queryFn: async () =>
      unwrap(
        await api.api.backups.schedule.preview.get({
          query: { expression },
        })
      ),
    enabled: expression !== "",
    retry: false,
  });
}

export type BackupJobPayload = {
  name: string;
  stackId: string | null;
  destinationIds: string[];
  enabled: boolean;
  schedule: string | null;
  recipe: string;
  config: Record<string, unknown>;
  keepCount: number | null;
  keepDays: number | null;
  backupBeforeDeploy: boolean;
  backupContinueOnFailure: boolean;
};

export function useSaveBackupJob(jobId: string | null) {
  return useApiMutation({
    mutationFn: async (payload: BackupJobPayload) => {
      if (jobId) {
        const res = await api.api.backups.jobs({ id: jobId }).put(payload);
        return unwrap(res).job;
      }
      const res = await api.api.backups.jobs.post(payload);
      return unwrap(res).job;
    },
    invalidate: [
      queryKeys.backupsJobs,
      queryKeys.backupsRuns,
      queryKeys.backupsRestores,
    ],
  });
}

export function useDeleteBackupJob() {
  return useApiMutation({
    mutationFn: async (jobId: string): Promise<string> => {
      const res = await api.api.backups.jobs({ id: jobId }).delete();
      unwrap(res);
      return "Backup job deleted.";
    },
    invalidate: [
      queryKeys.backupsJobs,
      queryKeys.backupsRuns,
      queryKeys.backupsRestores,
    ],
  });
}

export function useRunBackupJob() {
  return useApiMutation({
    mutationFn: async (jobId: string) => {
      const res = await api.api.backups.jobs({ id: jobId }).run.post();
      return unwrap(res).run;
    },
    invalidate: [
      queryKeys.backupsJobs,
      queryKeys.backupsRuns,
      queryKeys.backupsRestores,
    ],
  });
}

export type BackupDestinationPayload = {
  kind: "local" | "s3";
  name: string;
  config: Record<string, unknown>;
};

export function useSaveBackupDestination(destinationId: string | null) {
  return useApiMutation({
    mutationFn: async (payload: BackupDestinationPayload) => {
      if (destinationId) {
        const res = await api.api.backups
          .destinations({ id: destinationId })
          .put(payload);
        return unwrap(res).destination;
      }
      const res = await api.api.backups.destinations.post(payload);
      return unwrap(res).destination;
    },
    invalidate: [
      queryKeys.backupsDestinations,
      queryKeys.backupsJobs,
      queryKeys.backupsRuns,
    ],
  });
}

export function useDeleteBackupDestination() {
  return useApiMutation({
    mutationFn: async (destinationId: string): Promise<string> => {
      const res = await api.api.backups
        .destinations({ id: destinationId })
        .delete();
      unwrap(res);
      return "Backup destination deleted.";
    },
    invalidate: [
      queryKeys.backupsDestinations,
      queryKeys.backupsJobs,
      queryKeys.backupsRuns,
    ],
  });
}

export function useTestBackupDestination() {
  return useApiMutation({
    mutationFn: async (destinationId: string) => {
      const res = await api.api.backups
        .destinations({ id: destinationId })
        .test.post();
      return unwrap(res);
    },
  });
}

export function useRestoreBackupArtifact() {
  return useApiMutation({
    mutationFn: async (input: { artifactId: string; force?: boolean }) => {
      const res = await api.api.backups
        .artifacts({ id: input.artifactId })
        .restore.post({ force: input.force ?? false });
      return unwrap(res).restore;
    },
    invalidate: [
      queryKeys.backupsRestores,
      queryKeys.backupsRuns,
      queryKeys.backupsJobs,
    ],
  });
}
