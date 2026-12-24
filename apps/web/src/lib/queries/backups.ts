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
  destinationId: string | null;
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
    invalidate: [queryKeys.backupsJobs, queryKeys.backupsRuns],
  });
}

export function useDeleteBackupJob() {
  return useApiMutation({
    mutationFn: async (jobId: string): Promise<string> => {
      const res = await api.api.backups.jobs({ id: jobId }).delete();
      unwrap(res);
      return "Backup job deleted.";
    },
    invalidate: [queryKeys.backupsJobs, queryKeys.backupsRuns],
  });
}

export function useRunBackupJob() {
  return useApiMutation({
    mutationFn: async (jobId: string) => {
      const res = await api.api.backups.jobs({ id: jobId }).run.post();
      return unwrap(res).run;
    },
    invalidate: [queryKeys.backupsJobs, queryKeys.backupsRuns],
  });
}
