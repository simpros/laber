import { useMutationState, useQuery } from "@tanstack/react-query";
import { api, unwrap } from "@/lib/api";
import {
  STACK_PENDING_LABEL,
  stackPrimaryAction,
  type StackAction,
  type StackLike,
} from "@/lib/stack-state";
import {
  queryKeys,
  useApiMutation,
  useLifecycleAction,
  type LifecycleActionItem,
} from "./actions";

export type { StackAction };

export function useStacks() {
  return useQuery({
    queryKey: queryKeys.stacks,
    queryFn: async () => unwrap(await api.api.stacks.get()),
  });
}

export function useStackDetail(name: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.stack(name),
    queryFn: async () => unwrap(await api.api.stacks({ name }).get()),
    enabled: enabled && name !== "",
  });
}

export type StackListItem = NonNullable<
  ReturnType<typeof useStacks>["data"]
>[number];

export type StackDeploymentLog = NonNullable<
  ReturnType<typeof useStackDetail>["data"]
>["logs"][number];

export type StackPinInfo = NonNullable<
  NonNullable<ReturnType<typeof useStackDetail>["data"]>["pin"]
>;

export type StackCommit = {
  sha: string;
  subject: string;
  date: string | null;
};

export function useStackCommits(name: string, enabled: boolean) {
  return useQuery({
    queryKey: [...queryKeys.stack(name), "commits"],
    queryFn: async () => {
      const res = await api.api.stacks({ name }).commits.get();
      return unwrap(res);
    },
    enabled,
  });
}

export function stackPinSave(name: string) {
  return {
    mutationFn: async (commit: string | null): Promise<string> => {
      const res = await api.api.stacks({ name }).pin.put({ commit });
      const stack = unwrap(res);
      return commit !== null
        ? `Fixiert auf ${stack.pinnedCommit?.slice(0, 7) ?? commit.slice(0, 7)}.`
        : "Fixierung gelöst.";
    },
    invalidate: [
      queryKeys.stack(name),
      queryKeys.stacks,
      queryKeys.dashboard,
    ],
  };
}

export function useSetStackPin(name: string) {
  return useApiMutation({
    mutationFn: async (commit: string | null) =>
      unwrap(await api.api.stacks({ name }).pin.put({ commit })),
    invalidate: [
      queryKeys.stacks,
      queryKeys.stack(name),
      queryKeys.dashboard,
    ],
    awaitRefetch: true,
  });
}

function stackEndpoints(name: string) {
  const stack = api.api.stacks({ name });
  return {
    deploy: () => stack.deploy.post(),
    redeploy: () => stack.redeploy.post(),
    // Stop removes the containers, so starting creates them again.
    start: () => stack.deploy.post(),
    restart: () => stack.restart.post(),
    stop: () => stack.stop.post(),
  } as const;
}

export const STACK_ACTION_LABEL: Record<StackAction, string> = {
  deploy: "Deploy",
  redeploy: "Redeploy",
  start: "Start",
  restart: "Restart",
  stop: "Stop",
};

const stackActionKey = (name: string) => ["stack-action", name] as const;

export function useStackAction(name: string) {
  const mutation = useLifecycleAction({
    endpoints: stackEndpoints(name),
    labels: STACK_ACTION_LABEL,
    mutationKey: stackActionKey(name),
    invalidate: [
      queryKeys.stack(name),
      queryKeys.stacks,
      queryKeys.repositories,
      queryKeys.dashboard,
    ],
    awaitRefetch: true,
  });
  // Read from the cache: an action outlives the page that started it.
  const [pendingAction] = useMutationState({
    filters: { mutationKey: stackActionKey(name), status: "pending" },
    select: (entry) => entry.state.variables as StackAction,
  });
  return {
    ...mutation,
    pendingAction,
    isPending: pendingAction !== undefined,
  };
}

export function stackLifecycleActions(
  stack: StackLike,
  live: { running: boolean; hasContainers: boolean }
): LifecycleActionItem<StackAction>[] {
  const disabled = !stack.state;
  return [
    { ...stackPrimaryAction(stack, live.running), disabled },
    // Exited containers still block a host change until stop removes them.
    ...(live.hasContainers
      ? [
          {
            action: "stop",
            label: "Stop",
            pendingLabel: STACK_PENDING_LABEL.stop,
            variant: "danger",
            disabled,
          } as const,
        ]
      : []),
  ];
}

export function stackIsRunning(detail: {
  containers: { state: string }[];
  stack: { status: string };
}): boolean {
  if (detail.containers.length > 0) {
    return detail.containers.some((c) => c.state === "running");
  }
  return detail.stack.status === "deployed";
}

export type StackEnvPayload = Array<{
  key: string;
  value: string | null;
  isSecret: boolean;
}>;

export function stackEnvSave(stackName: string) {
  return {
    mutationFn: async (entries: StackEnvPayload): Promise<null> => {
      const res = await api.api
        .stacks({ name: stackName })
        .env.put({ entries });
      unwrap(res);
      return null;
    },
    invalidate: [queryKeys.stack(stackName)],
  };
}

export type StackSecretPayload = Array<{
  name: string;
  value: string | null;
}>;

export function stackSecretsSave(stackName: string) {
  return {
    mutationFn: async (entries: StackSecretPayload): Promise<null> => {
      const res = await api.api
        .stacks({ name: stackName })
        .secrets.put({ entries });
      unwrap(res);
      return null;
    },
    invalidate: [queryKeys.stack(stackName)],
  };
}

export function stackComposeSave(stackName: string) {
  return {
    mutationFn: async (content: string): Promise<null> => {
      const res = await api.api
        .stacks({ name: stackName })
        .compose.put({ content });
      unwrap(res);
      return null;
    },
    invalidate: [queryKeys.stack(stackName)],
  };
}
