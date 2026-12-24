import { useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import type { StackWire } from "@laber/api-client";
import { Button } from "@laber/ui";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";
import { toErrorMessage } from "@/lib/queries/actions";
import {
  LOCAL_HOST_ID,
  useHosts,
  useSetStackHost,
} from "@/lib/queries/hosts";

export default function StackHostControl({
  stack,
  containerCount,
  actionPending,
}: {
  stack: Pick<StackWire, "name" | "hostId" | "hostName">;
  containerCount: number;
  actionPending: boolean;
}) {
  const hostsQuery = useHosts();
  const hostMutation = useSetStackHost(stack.name);
  const [draft, setDraft] = useState<string | null>(null);

  const currentId = stack.hostId ?? LOCAL_HOST_ID;
  const hosts = hostsQuery.data ?? [];
  // The assigned host stays selectable while the list loads or fails.
  const options = hosts.some((host) => host.id === currentId)
    ? hosts
    : [{ id: currentId, name: stack.hostName }, ...hosts];
  const selectedId =
    draft !== null && options.some((host) => host.id === draft)
      ? draft
      : currentId;

  const hasContainers = containerCount > 0;
  const locked =
    hasContainers ||
    actionPending ||
    hostMutation.isPending ||
    hostsQuery.data === undefined;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || selectedId === currentId) return;
    hostMutation.mutate(selectedId === LOCAL_HOST_ID ? null : selectedId, {
      onSuccess: () => setDraft(null),
    });
  }

  return (
    <section
      aria-label="Stack host"
      className="bg-surface-2 border-border rounded-xl border px-4 py-3"
    >
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="min-w-0">
          <label
            htmlFor="stack-host"
            className="text-text-primary text-sm font-medium"
          >
            Host
          </label>
          <p
            id="stack-host-hint"
            className="text-text-muted mt-0.5 text-xs wrap-anywhere"
          >
            {hasContainers ? (
              `Stop the stack to change its host. It still has ${containerCount} container${containerCount === 1 ? "" : "s"} on ${stack.hostName}.`
            ) : hostsQuery.data === undefined && hostsQuery.isError ? (
              <span className="text-danger" role="alert">
                Could not load hosts:{" "}
                {toErrorMessage(hostsQuery.error, "Request failed")}
              </span>
            ) : hostsQuery.data?.length === 1 && stack.hostId === null ? (
              <>
                No external hosts yet.{" "}
                <Link
                  to="/hosts"
                  className="text-accent underline-offset-2 hover:underline"
                >
                  Add a host
                </Link>
              </>
            ) : (
              "Changing the host does not move volumes or data. Deploy again afterwards."
            )}
          </p>
        </div>
        <div className="flex min-w-0 items-center gap-2 sm:shrink-0">
          <select
            id="stack-host"
            aria-describedby="stack-host-hint"
            value={selectedId}
            disabled={locked}
            onChange={(event) => setDraft(event.target.value)}
            className="min-w-0 flex-1 text-sm disabled:opacity-50 sm:w-52 sm:flex-none"
          >
            {options.map((host) => (
              <option key={host.id} value={host.id}>
                {host.name}
              </option>
            ))}
          </select>
          <Button
            type="submit"
            size="sm"
            className="shrink-0 max-sm:min-h-11"
            disabled={locked || selectedId === currentId}
          >
            <StableLabel
              active={hostMutation.isPending}
              idle="Change host"
              alternate="Changing..."
            />
          </Button>
        </div>
      </form>
      <div role="alert">
        <MutationNotice
          mutation={hostMutation}
          errorFallback="Failed to change host"
        />
      </div>
    </section>
  );
}
