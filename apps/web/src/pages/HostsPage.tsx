import { useCallback, useState } from "react";
import type { HostWire } from "@laber/api-client";
import { Button, Icon } from "@laber/ui";
import ConfirmDialog from "@/components/ConfirmDialog";
import HostDrawer from "@/components/HostDrawer";
import QueryStatus from "@/components/QueryStatus";
import StableLabel from "@/components/StableLabel";
import { toErrorMessage } from "@/lib/queries/actions";
import { useDeleteHost, useHosts, useTestHost } from "@/lib/queries/hosts";
import { useStacks } from "@/lib/queries/stacks";

function StackCount({ count }: { count: number | undefined }) {
  return (
    <span className="tabular-nums">
      {count === undefined
        ? "– stacks"
        : `${count.toLocaleString()} stack${count === 1 ? "" : "s"}`}
    </span>
  );
}

function LocalHostRow({
  name,
  stackCount,
}: {
  name: string;
  stackCount: number | undefined;
}) {
  return (
    <li className="px-5 py-4">
      <h2 className="font-mono text-sm font-semibold">{name}</h2>
      <p className="text-text-muted mt-0.5 text-xs">
        The machine laber runs on
      </p>
      <p className="text-text-secondary mt-2 text-xs">
        <StackCount count={stackCount} />
      </p>
    </li>
  );
}

function SshHostRow({
  host,
  onEdit,
  onDelete,
}: {
  host: HostWire;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const test = useTestHost();
  // A result from before an edit says nothing about the new settings.
  const current = test.variables?.updatedAt === host.updatedAt;

  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_18rem] wrap-anywhere">
          <h2 className="font-mono text-sm font-semibold">{host.name}</h2>
          <p className="text-text-muted mt-0.5 font-mono text-xs">
            {host.sshUser}@{host.sshHost}:{host.sshPort}
          </p>
          <div className="text-text-secondary mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <StackCount count={host.stackCount} />
            <span>
              Remote root:{" "}
              <span className="font-mono">{host.remoteRoot}</span>
            </span>
            <span>
              {host.hasPrivateKey ? "SSH key stored" : "No SSH key stored"}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            disabled={test.isPending}
            onClick={() =>
              test.mutate({ id: host.id, updatedAt: host.updatedAt })
            }
          >
            <StableLabel
              active={test.isPending}
              idle="Test connection"
              alternate="Testing..."
            />
          </Button>
          <Button
            size="sm"
            aria-label={`Edit host ${host.name}`}
            onClick={onEdit}
          >
            Edit
          </Button>
          <button
            type="button"
            className="text-text-muted hover:text-danger hover:bg-danger/10 rounded-md p-1.5 active:scale-[0.96]"
            title="Delete host"
            aria-label={`Delete host ${host.name}`}
            onClick={onDelete}
          >
            <Icon>
              <path d="M2.5 4.5h11M5.5 4.5V3a1 1 0 011-1h3a1 1 0 011 1v1.5M6.5 7v4M9.5 7v4M3.5 4.5l.5 8.5a1 1 0 001 1h6a1 1 0 001-1l.5-8.5" />
            </Icon>
          </button>
        </div>
      </div>
      {/* Always rendered so a result does not push the rows below. */}
      <p role="status" className="mt-2 text-xs wrap-anywhere">
        {test.isPending ? (
          <span className="text-text-muted">Testing connection...</span>
        ) : current && test.isError ? (
          <span className="text-danger">
            {toErrorMessage(test.error, "Connection test failed")}
          </span>
        ) : current && test.data ? (
          <span className="text-success">
            Connected: Docker {test.data.dockerVersion}, Compose{" "}
            {test.data.composeVersion}
          </span>
        ) : (
          <span className="text-text-muted">Connection not tested</span>
        )}
      </p>
    </li>
  );
}

export default function HostsPage() {
  const query = useHosts();
  const stacksQuery = useStacks();
  const deleteMutation = useDeleteHost();
  const [editing, setEditing] = useState<HostWire | "new" | null>(null);
  const [deleting, setDeleting] = useState<HostWire | null>(null);

  const closeEditor = useCallback(() => setEditing(null), []);
  const deletePending = deleteMutation.isPending;
  // Stay open while deleting, or a rejected delete would fail silently.
  const closeDelete = useCallback(() => {
    if (!deletePending) setDeleting(null);
  }, [deletePending]);

  function openDelete(host: HostWire) {
    deleteMutation.reset();
    setDeleting(host);
  }

  return (
    <>
      <div inert={editing !== null}>
        <QueryStatus query={query} failedMessage="Failed to load hosts">
          {(hosts) => (
            <div className="space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h1 className="text-2xl font-semibold tracking-tight">
                    Hosts
                  </h1>
                  <p className="text-text-secondary mt-1 text-sm">
                    Machines your stacks run on, controlled over SSH
                  </p>
                </div>
                <Button
                  variant="primary"
                  onClick={() => setEditing("new")}
                >
                  Add host
                </Button>
              </div>

              <ul
                aria-label="Hosts"
                className="bg-surface-2 border-border divide-border divide-y rounded-xl border shadow-sm shadow-black/5"
              >
                {hosts.map((host) =>
                  host.isLocal ? (
                    <LocalHostRow
                      key={host.id}
                      name={host.name}
                      stackCount={
                        stacksQuery.data?.filter(
                          (stack) => stack.hostIsLocal
                        ).length
                      }
                    />
                  ) : (
                    <SshHostRow
                      key={host.id}
                      host={host}
                      onEdit={() => setEditing(host)}
                      onDelete={() => openDelete(host)}
                    />
                  )
                )}
              </ul>
            </div>
          )}
        </QueryStatus>
      </div>

      {editing !== null && (
        <HostDrawer
          host={editing === "new" ? null : editing}
          onClose={closeEditor}
        />
      )}

      {deleting && (
        <ConfirmDialog
          title="Delete host?"
          message={`laber will forget “${deleting.name}” and its SSH key. Files on the host are left alone.`}
          confirmLabel="Delete host"
          pendingLabel="Deleting..."
          pending={deletePending}
          error={
            deleteMutation.isError
              ? toErrorMessage(
                  deleteMutation.error,
                  "Failed to delete host"
                )
              : undefined
          }
          onConfirm={() =>
            deleteMutation.mutate(deleting.id, {
              onSuccess: () => setDeleting(null),
            })
          }
          onCancel={closeDelete}
        />
      )}
    </>
  );
}
