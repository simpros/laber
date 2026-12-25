import {
  useMutation,
  useQueryClient,
  type MutateOptions,
  type MutationKey,
  type QueryKey,
} from "@tanstack/react-query";
import { unwrap } from "@/lib/api";

export const queryKeys = {
  dashboard: ["dashboard"] as const,
  core: ["core"] as const,
  // Outside the "core" prefix so lifecycle actions do not refetch it.
  coreLogs: ["core-logs"] as const,
  coreDynamic: ["core", "dynamic"] as const,
  // Kept outside the "core" prefix so no invalidation refetches an open or
  // just-deleted file.
  coreDynamicFile: (name: string) => ["core-dynamic-file", name] as const,
  stacks: ["stacks"] as const,
  stackDetails: ["stack"] as const,
  stack: (name: string) => ["stack", name] as const,
  hosts: ["hosts"] as const,
  repositories: ["repositories"] as const,
  systemVersion: ["system", "version"] as const,
  systemUpdate: ["system", "update"] as const,
  systemUpdatePin: ["system", "update-pin"] as const,
  backupsJobs: ["backups", "jobs"] as const,
  backupsRuns: ["backups", "runs"] as const,
  backupsDestinations: ["backups", "destinations"] as const,
  backupsRestores: ["backups", "restores"] as const,
  backupsRecipes: ["backups", "recipes"] as const,
  backupsSchedulePreview: (expression: string) =>
    ["backups", "schedule-preview", expression] as const,
};

export function toErrorMessage(
  e: unknown,
  fallback = "Unknown error"
): string {
  return e instanceof Error ? e.message : fallback;
}

export type LifecycleActionItem<TAction extends string> = {
  action: TAction;
  label: string;
  pendingLabel: string;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
};

export function useApiMutation<TData, TVariables>(opts: {
  mutationFn: (variables: TVariables) => Promise<TData>;
  mutationKey?: MutationKey;
  invalidate?: readonly QueryKey[];
  // Also refetch after a failure, and stay pending until the refetch lands,
  // so controls never come back enabled on top of the old state.
  awaitRefetch?: boolean;
  onSuccess?: (data: TData, variables: TVariables) => void;
}) {
  const queryClient = useQueryClient();
  const refetch = () =>
    Promise.all(
      (opts.invalidate ?? []).map((queryKey) =>
        queryClient.invalidateQueries({ queryKey })
      )
    );
  const mutation = useMutation({
    mutationKey: opts.mutationKey,
    mutationFn: opts.mutationFn,
    onSuccess: async (data, variables) => {
      opts.onSuccess?.(data, variables);
      const refetched = refetch();
      if (opts.awaitRefetch) await refetched;
    },
    onError: async () => {
      if (opts.awaitRefetch) await refetch();
    },
  });
  type Options = MutateOptions<TData, unknown, TVariables> | undefined;
  return {
    ...mutation,
    mutate: (variables: TVariables, options?: Options) => {
      mutation.reset();
      return mutation.mutate(variables, options);
    },
    mutateAsync: (variables: TVariables, options?: Options) => {
      mutation.reset();
      return mutation.mutateAsync(variables, options);
    },
  };
}

type EdenResult = { data: unknown; error: unknown };

export function useLifecycleAction<TAction extends string>(opts: {
  endpoints: Record<TAction, () => Promise<EdenResult>>;
  labels: Record<TAction, string>;
  mutationKey?: MutationKey;
  invalidate?: readonly QueryKey[];
  awaitRefetch?: boolean;
}) {
  const mutation = useApiMutation({
    mutationFn: async (action: TAction) => {
      unwrap(await opts.endpoints[action]());
      return `${opts.labels[action]} finished — full log in Activity.`;
    },
    mutationKey: opts.mutationKey,
    invalidate: opts.invalidate,
    awaitRefetch: opts.awaitRefetch,
  });
  return {
    ...mutation,
    pendingAction: mutation.isPending ? mutation.variables : undefined,
  };
}
