import { Fragment } from "react";
import type { RepositoryWire } from "@laber/api-client";
import { Button } from "@laber/ui";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";
import { useSyncStackSource } from "@/lib/queries/repositories";
import { plural } from "@/lib/stack-state";
import { longAge } from "@/lib/utils";

const separator = (index: number, count: number) => {
  if (index === 0) return "";
  return index === count - 1 ? " and " : ", ";
};

// Null when origin could not be compared.
function originText(repo: RepositoryWire): string | null {
  if (repo.behindOrigin === null) return null;
  return repo.behindOrigin > 0
    ? `${plural(repo.behindOrigin, "new commit")} available.`
    : "Up to date.";
}

export default function RepositoryStrip({
  repo,
}: {
  repo: RepositoryWire;
}) {
  const sync = useSyncStackSource();
  const affected = sync.data?.affectedStacks;
  const origin = originText(repo);

  return (
    <section
      aria-label={`Repository ${repo.name}`}
      className="border-border bg-surface-1 rounded-[10px] border py-2.5 pr-3 pl-4"
    >
      <div className="flex items-start gap-4 @min-[680px]:items-center">
        <div className="min-w-0 flex-1 wrap-anywhere">
          <p className="text-sm">
            <span className="font-mono font-semibold">{repo.name}</span>{" "}
            <span className="text-text-secondary">on {repo.branch}</span>
          </p>
          <p
            role="status"
            className="text-text-secondary text-[13px] leading-[18px]"
          >
            {origin && (
              <b
                className="text-text-primary font-normal"
                title={
                  repo.checkedAt
                    ? `Origin checked ${longAge(repo.checkedAt)}`
                    : undefined
                }
              >
                {origin}
              </b>
            )}{" "}
            {affected === undefined ? (
              `Last synced ${longAge(repo.lastSyncedAt) || "never"}`
            ) : affected.length === 0 ? (
              "Synced just now, no stack affected"
            ) : (
              <>
                Synced just now, updates for{" "}
                {affected.map((name, index) => (
                  <Fragment key={name}>
                    {separator(index, affected.length)}
                    <b className="text-text-primary font-medium">{name}</b>
                  </Fragment>
                ))}
              </>
            )}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          className="h-8 shrink-0 text-[13px] disabled:opacity-100 max-lg:h-11"
          disabled={sync.isPending}
          onClick={() => sync.mutate(repo.id)}
        >
          <StableLabel
            active={sync.isPending}
            idle="Sync"
            alternate="Syncing…"
          />
        </Button>
      </div>
      {sync.isError && (
        <div role="alert">
          <MutationNotice
            mutation={sync}
            errorFallback="Failed to sync repository"
          />
        </div>
      )}
    </section>
  );
}
