import { useQuery } from "@tanstack/react-query";
import type { CoreKey } from "@laber/api-client";
import { api, unwrap } from "@/lib/api";
import { LOG_TAIL } from "@/lib/use-live-logs";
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

export function useCoreLogSnapshot(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.coreLogs,
    queryFn: async () => {
      const data = unwrap(
        await api.api.core.logs.get({ query: { tail: String(LOG_TAIL) } })
      );
      // The route's type also covers its SSE response, which needs follow=true.
      if (!("logs" in data)) throw new Error("Unexpected log response");
      return data.logs;
    },
    enabled,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

export type CoreAction = "deploy" | "start" | "stop" | "restart" | "pull";

const CORE_ACTIONS = {
  deploy: () => api.api.core.deploy.post(),
  start: () => api.api.core.start.post(),
  stop: () => api.api.core.stop.post(),
  restart: () => api.api.core.restart.post(),
  pull: () => api.api.core.pull.post(),
} as const;

export const CORE_ACTION_LABEL: Record<CoreAction, string> = {
  deploy: "Deploy",
  start: "Start",
  stop: "Stop",
  restart: "Restart",
  pull: "Pull",
};

export function useCoreAction() {
  return useLifecycleAction({
    endpoints: CORE_ACTIONS,
    labels: CORE_ACTION_LABEL,
    invalidate: [queryKeys.core, queryKeys.dashboard],
  });
}

export function coreStatusActions(core: {
  coreServices: { state: string }[];
  isConfigured: boolean;
  hasComposeFile: boolean;
}): LifecycleActionItem<CoreAction>[] {
  const actions: LifecycleActionItem<CoreAction>[] = [
    {
      action: "pull",
      label: "Pull image",
      pendingLabel: "Pulling...",
      disabled: !core.hasComposeFile,
    },
  ];
  if (!core.coreServices.some((svc) => svc.state === "running")) {
    actions.push({
      action: "start",
      label: "Start",
      pendingLabel: "Starting...",
      variant: "primary",
      disabled: !core.isConfigured || !core.hasComposeFile,
    });
  }
  // A crash-looping container is not "running" but must stay stoppable.
  if (core.coreServices.length > 0) {
    actions.push(
      {
        action: "restart",
        label: "Restart",
        pendingLabel: "Restarting...",
      },
      {
        action: "stop",
        label: "Stop",
        pendingLabel: "Stopping...",
        variant: "danger",
      }
    );
  }
  return actions;
}

export const CORE_DEPLOY_ACTION: LifecycleActionItem<CoreAction> = {
  action: "deploy",
  label: "Deploy Traefik",
  pendingLabel: "Deploying...",
  variant: "primary",
};
