import { useCallback, useState } from "react";
import { Button, Card, CardHeader } from "@laber/ui";
import CoreDynamicDrawer from "@/components/CoreDynamicDrawer";
import { toErrorMessage } from "@/lib/queries/actions";
import type { useCoreDynamicFiles } from "@/lib/queries/core";
import { formatBytes, timeAgo } from "@/lib/utils";

type FilesQuery = Pick<
  ReturnType<typeof useCoreDynamicFiles>,
  "data" | "error"
>;

export default function CoreDynamicConfig({
  query,
}: {
  query: FilesQuery;
}) {
  // null: closed; { name: null }: creating a new file.
  const [editing, setEditing] = useState<{ name: string | null } | null>(
    null
  );
  const close = useCallback(() => setEditing(null), []);
  const files = query.data;

  return (
    <section aria-label="Dynamic configuration">
      <Card>
        <CardHeader
          title="Dynamic configuration"
          actions={
            <Button
              size="sm"
              disabled={files === undefined}
              onClick={() => setEditing({ name: null })}
            >
              New file
            </Button>
          }
        />
        {query.error && (
          <p
            role="alert"
            className="text-danger p-5 text-sm wrap-anywhere"
          >
            {toErrorMessage(
              query.error,
              "Failed to load dynamic configuration"
            )}
          </p>
        )}
        {files?.length === 0 && (
          <div className="px-5 py-8 text-center">
            <p className="text-sm">No dynamic configuration files yet</p>
            <p className="text-text-muted mx-auto mt-1 max-w-md text-xs">
              Traefik&apos;s file provider serves this directory. Add
              routers, middlewares or TLS options as YAML; changes apply
              without a restart.
            </p>
          </div>
        )}
        {files && files.length > 0 && (
          <ul className="divide-border divide-y">
            {files.map((file) => (
              <li
                key={file.name}
                className="flex items-center gap-3 px-5 py-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-mono text-sm wrap-anywhere">
                    {file.name}
                  </p>
                  <p className="text-text-muted mt-0.5 text-xs tabular-nums">
                    <time
                      dateTime={file.updatedAt}
                      title={new Date(file.updatedAt).toLocaleString()}
                    >
                      Modified {timeAgo(file.updatedAt)}
                    </time>{" "}
                    · {formatBytes(file.size)}
                  </p>
                </div>
                <Button
                  size="sm"
                  aria-label={`Edit ${file.name}`}
                  onClick={() => setEditing({ name: file.name })}
                >
                  Edit
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {editing && (
        <CoreDynamicDrawer
          name={editing.name}
          existingNames={files?.map((file) => file.name) ?? []}
          onClose={close}
        />
      )}
    </section>
  );
}
