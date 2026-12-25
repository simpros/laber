import {
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import type { UpdateState, VersionStatus } from "@laber/api-client";
import { api, ApiError, unwrap } from "@/lib/api";
import { queryKeys, useApiMutation } from "./actions";

const systemVersionQuery = queryOptions({
  queryKey: queryKeys.systemVersion,
  queryFn: async () => unwrap(await api.api.system.version.get()),
});

export function useSystemVersion() {
  return useQuery(systemVersionQuery);
}

export function useReloadOnVersion(expected: string | null) {
  const { data } = useQuery({
    ...systemVersionQuery,
    enabled: expected !== null,
    refetchInterval: updatePolling.intervalMs,
  });
  const isUp = expected !== null && data?.current === expected;
  useEffect(() => {
    if (isUp) window.location.reload();
  }, [isUp]);
}

export function useCheckForUpdates() {
  const queryClient = useQueryClient();
  return useApiMutation<VersionStatus, void>({
    mutationFn: async () =>
      unwrap(
        await api.api.system.version.get({ query: { refresh: "1" } })
      ),
    onSuccess: (status) => {
      queryClient.setQueryData(queryKeys.systemVersion, status);
    },
  });
}

type SystemUpdate = { update: UpdateState | null; logPath: string };

export function useSystemUpdate({
  pollInFlight,
}: {
  pollInFlight: boolean;
}) {
  return useQuery({
    queryKey: queryKeys.systemUpdate,
    queryFn: async (): Promise<SystemUpdate> =>
      unwrap(await api.api.system.update.get()),
    refetchInterval: (query) =>
      pollInFlight && isUpdateInFlight(query.state.data?.update)
        ? updatePolling.intervalMs
        : false,
  });
}

export function useUpdatePin({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: queryKeys.systemUpdatePin,
    queryFn: async () => unwrap(await api.api.system.update.pin.get()),
    enabled,
  });
}

export function useStartUpdate() {
  return useApiMutation({
    mutationFn: async (version: string) =>
      unwrap(await api.api.system.update.post({ version })),
    invalidate: [queryKeys.systemUpdate],
  });
}

// The server is replaced while it handles the update, so a dropped connection
// or a proxy's gateway error says nothing about the outcome.
export function isUpdateRejection(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status !== undefined &&
    error.status < 502
  );
}

export const isUpdateInFlight = (update: UpdateState | null | undefined) =>
  update?.status === "pulling" || update?.status === "restarting";

export type UpdateAttempt = {
  to: string;
  // Tells this attempt's state from one left by an earlier attempt.
  previousStartedAt?: number;
};

export const updatePolling = {
  intervalMs: 2_000,
  timeoutMs: 120_000,
  requestTimeoutMs: 10_000,
};

export function useUpdateProgress(
  attempt: UpdateAttempt | null,
  handlers: {
    onUpdated: () => void;
    onFailed: () => void;
    onTimeout: () => void;
  }
) {
  const queryClient = useQueryClient();
  const onUpdated = useEffectEvent(handlers.onUpdated);
  const onFailed = useEffectEvent(handlers.onFailed);
  const onTimeout = useEffectEvent(handlers.onTimeout);
  const to = attempt?.to;
  const previousStartedAt = attempt?.previousStartedAt;

  useEffect(() => {
    if (to === undefined) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let deadline = Date.now() + updatePolling.timeoutMs;

    const poll = async () => {
      const fetchOptions = {
        fetch: {
          signal: AbortSignal.any([
            stop.signal,
            AbortSignal.timeout(updatePolling.requestTimeoutMs),
          ]),
        },
      };
      const [version, state] = await Promise.all([
        api.api.system.version.get(fetchOptions).catch(() => null),
        api.api.system.update.get(fetchOptions).catch(() => null),
      ]);
      if (stop.signal.aborted) return;
      if (version?.data?.current === to) return onUpdated();

      const update = state?.data?.update;
      if (update?.to === to && update.startedAt !== previousStartedAt) {
        queryClient.setQueryData<SystemUpdate>(
          queryKeys.systemUpdate,
          state?.data ?? undefined
        );
        if (update.status === "failed") return onFailed();
        // A slow pull is progress; only the restart is on the clock.
        if (update.status === "pulling") {
          deadline = Date.now() + updatePolling.timeoutMs;
        }
      }
      if (Date.now() >= deadline) return onTimeout();
      timer = setTimeout(poll, updatePolling.intervalMs);
    };

    timer = setTimeout(poll, updatePolling.intervalMs);
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [to, previousStartedAt, queryClient]);
}
