import { useId, useState, type FormEvent } from "react";
import { Button } from "@laber/ui";
import AnchoredOverlay from "@/components/AnchoredOverlay";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";
import { toErrorMessage } from "@/lib/queries/actions";
import {
  LOCAL_HOST_ID,
  useHosts,
  useSetStackHost,
} from "@/lib/queries/hosts";
import type { StackListItem } from "@/lib/queries/stacks";

export default function StackHostDialog({
  stack,
  anchor,
  restoreFocus,
  onSaved,
  onClose,
}: {
  stack: StackListItem;
  anchor: HTMLElement;
  restoreFocus: () => HTMLElement | null;
  onSaved: (hostName: string) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const hostsQuery = useHosts();
  const hostMutation = useSetStackHost(stack.name);
  const currentId = stack.hostId ?? LOCAL_HOST_ID;
  const [selectedId, setSelectedId] = useState(currentId);
  // The assigned host stays selectable while the list loads or fails.
  const loaded = hostsQuery.data ?? [];
  const hosts = loaded.some((host) => host.id === currentId)
    ? loaded
    : [
        {
          id: currentId,
          name: stack.hostName,
          isLocal: stack.hostIsLocal,
        },
        ...loaded,
      ];
  const label = (host: (typeof hosts)[number]) =>
    host.isLocal ? "local" : host.name;

  function requestClose() {
    if (!hostMutation.isPending) onClose();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (hostMutation.isPending) return;
    const host = hosts.find((entry) => entry.id === selectedId);
    if (!host || host.id === currentId) return onClose();
    hostMutation.mutate(host.isLocal ? null : host.id, {
      onSuccess: () => onSaved(label(host)),
    });
  }

  return (
    <AnchoredOverlay
      variant="dialog"
      anchor={anchor}
      restoreFocus={restoreFocus}
      onClose={requestClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <form onSubmit={submit} className="grid gap-4 p-5 wrap-anywhere">
        <div>
          <h2 id={titleId} className="text-[15px] leading-5 font-semibold">
            Change host for {stack.name}
          </h2>
          <p className="text-text-secondary mt-1 text-[13px] leading-[18px]">
            Changing the host does not move volumes or data. Start the
            stack again afterwards.
          </p>
        </div>
        <select
          aria-label="Host"
          data-initial-focus
          value={selectedId}
          onChange={(event) => setSelectedId(event.target.value)}
          className="w-full min-w-0 max-lg:min-h-11"
        >
          {hosts.map((host) => (
            <option key={host.id} value={host.id}>
              {label(host)}
            </option>
          ))}
        </select>
        <div role="alert" className="empty:hidden">
          {hostsQuery.isError && !hostsQuery.data && (
            <p className="text-danger text-[13px]">
              Could not load hosts:{" "}
              {toErrorMessage(hostsQuery.error, "Request failed")}
            </p>
          )}
          {hostMutation.isError && (
            <MutationNotice
              mutation={hostMutation}
              errorFallback="Failed to change host"
            />
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            className="h-8 text-[13px] max-lg:h-11"
            disabled={hostMutation.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            className="h-8 text-[13px] max-lg:h-11"
            disabled={hostMutation.isPending}
          >
            <StableLabel
              active={hostMutation.isPending}
              idle="Change host"
              alternate="Changing…"
            />
          </Button>
        </div>
      </form>
    </AnchoredOverlay>
  );
}
