import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { VersionStatus } from "@laber/api-client";
import { api, unwrap } from "@/lib/api";
import { queryKeys, useApiMutation } from "./actions";

export function useSystemVersion() {
  return useQuery({
    queryKey: queryKeys.systemVersion,
    queryFn: async () => unwrap(await api.api.system.version.get()),
  });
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
