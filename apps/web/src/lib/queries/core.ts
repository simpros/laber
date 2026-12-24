import { useQuery } from "@tanstack/react-query";
import type { CoreKey } from "@laber/api-client";
import { api, unwrap } from "@/lib/api";
import { queryKeys, useApiMutation, useLifecycleAction } from "./actions";
import type { LifecycleActionItem } from "./actions";

export function useCore() {
  return useQuery({
    queryKey: queryKeys.core,
    queryFn: async () => unwrap(await api.api.core.get()),
  });
}

export function coreConfigSave() {
  return {
    mutationFn: async (
      values: Partial<Record<CoreKey, string | null>>
    ): Promise<string> => {
      const res = await api.api.core.config.put(values);
      return unwrap(res).message;
    },
    invalidate: [queryKeys.core, queryKeys.dashboard],
  };
}

export function useCoreDynamicFiles() {
  return useQuery({
    queryKey: queryKeys.coreDynamic,
    queryFn: async () => unwrap(await api.api.core.dynamic.get()).files,
    // The page waits for this query, so an unreadable directory must fail fast.
    retry: false,
  });
}

export function useCoreDynamicFile(name: string) {
  return useQuery({
    queryKey: queryKeys.coreDynamicFile(name),
    queryFn: async () =>
      unwrap(await api.api.core.dynamic({ name }).get()).file,
    // The editor seeds its draft once: load fresh on open, then leave it alone.
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

export function useSaveCoreDynamicFile() {
  return useApiMutation({
    mutationFn: async (input: { name: string; content: string }) => {
      const res = await api.api.core
        .dynamic({ name: input.name })
        .put({ content: input.content });
      return unwrap(res).file;
    },
    invalidate: [queryKeys.coreDynamic],
  });
}

export function useDeleteCoreDynamicFile() {
  return useApiMutation({
    mutationFn: async (name: string) =>
      unwrap(await api.api.core.dynamic({ name }).delete()),
    invalidate: [queryKeys.coreDynamic],
  });
}

export type CoreAction = "deploy" | "stop" | "restart";

const CORE_ACTIONS = {
  deploy: () => api.api.core.deploy.post(),
  stop: () => api.api.core.stop.post(),
  restart: () => api.api.core.restart.post(),
} as const;

export const CORE_ACTION_LABEL: Record<CoreAction, string> = {
  deploy: "Deploy",
  stop: "Stop",
  restart: "Restart",
};

export function useCoreAction() {
  return useLifecycleAction({
    endpoints: CORE_ACTIONS,
    labels: CORE_ACTION_LABEL,
    invalidate: [queryKeys.core, queryKeys.dashboard],
  });
}

export const CORE_STATUS_ACTIONS: LifecycleActionItem<CoreAction>[] = [
  { action: "restart", label: "Restart", pendingLabel: "Restarting..." },
  {
    action: "stop",
    label: "Stop",
    pendingLabel: "Stopping...",
    variant: "danger",
  },
];

export const CORE_DEPLOY_ACTION: LifecycleActionItem<CoreAction> = {
  action: "deploy",
  label: "Deploy Traefik",
  pendingLabel: "Deploying...",
  variant: "primary",
};
