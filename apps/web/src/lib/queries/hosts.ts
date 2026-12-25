import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, unwrap } from "@/lib/api";
import { queryKeys, useApiMutation } from "./actions";
import type { useStackDetail } from "./stacks";

export const LOCAL_HOST_ID = "local";

export function useHosts() {
  return useQuery({
    queryKey: queryKeys.hosts,
    queryFn: async () => unwrap(await api.api.hosts.get()).hosts,
  });
}

export type HostPayload = {
  name: string;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  remoteRoot: string;
  // Omitted keeps the stored key, an empty string removes it.
  sshPrivateKey?: string;
};

export function useSaveHost(hostId: string | null) {
  return useApiMutation({
    mutationFn: async (payload: HostPayload) => {
      const res = hostId
        ? await api.api.hosts({ id: hostId }).put(payload)
        : await api.api.hosts.post(payload);
      return unwrap(res).host;
    },
    invalidate: [
      queryKeys.hosts,
      queryKeys.stacks,
      queryKeys.stackDetails,
    ],
  });
}

export function useDeleteHost() {
  return useApiMutation({
    mutationFn: async (hostId: string) =>
      unwrap(await api.api.hosts({ id: hostId }).delete()),
    invalidate: [queryKeys.hosts],
  });
}

export function useTestHost() {
  return useApiMutation({
    mutationFn: async ({ id }: { id: string; updatedAt: string }) =>
      unwrap(await api.api.hosts({ id }).test.post()),
  });
}

export function useSetStackHost(stackName: string) {
  const queryClient = useQueryClient();
  return useApiMutation({
    mutationFn: async (hostId: string | null) =>
      unwrap(
        await api.api.stacks({ name: stackName }).host.put({ hostId })
      ),
    // Show the new host before the refetch, which may wait on SSH.
    onSuccess: (stack) => {
      queryClient.setQueryData<ReturnType<typeof useStackDetail>["data"]>(
        queryKeys.stack(stackName),
        (detail) => detail && { ...detail, stack }
      );
    },
    invalidate: [
      queryKeys.stack(stackName),
      queryKeys.stacks,
      queryKeys.hosts,
    ],
    awaitRefetch: true,
  });
}
