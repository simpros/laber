import { useState } from "react";
import { Alert, Card, Icon } from "@laber/ui";
import QueryStatus from "@/components/QueryStatus";
import RepositoryStrip from "@/components/RepositoryStrip";
import StackRow, { StackTableHead } from "@/components/StackRow";
import { toErrorMessage } from "@/lib/queries/actions";
import { useRepositories } from "@/lib/queries/repositories";
import { useStacks } from "@/lib/queries/stacks";

export default function StacksPage() {
  const query = useStacks();
  const repositoriesQuery = useRepositories();
  const repositories = repositoriesQuery.data?.repositories;
  const [announcement, setAnnouncement] = useState("");

  return (
    <QueryStatus query={query} failedMessage="Failed to load stacks">
      {(stacks) => (
        <div className="@container">
          <h1 className="text-2xl font-semibold tracking-tight">Stacks</h1>
          <p className="text-text-secondary mt-1 text-sm">
            Manage your deployed services
          </p>

          <div className="mt-6 mb-3 grid gap-3 empty:hidden">
            {repositories?.map((repo) => (
              <RepositoryStrip key={repo.id} repo={repo} />
            ))}
            {!repositories && repositoriesQuery.isPending && (
              <div aria-hidden className="skeleton h-[60px]" />
            )}
            {!repositories && repositoriesQuery.isError && (
              <Alert variant="error" className="wrap-anywhere">
                {toErrorMessage(
                  repositoriesQuery.error,
                  "Failed to load repositories"
                )}
              </Alert>
            )}
          </div>

          {stacks.length === 0 ? (
            <Card className="mt-6 px-6 py-16 text-center">
              <Icon size="lg" className="mx-auto h-12 w-12 opacity-20">
                <path d="M8 1.5L14.5 5.5L8 9.5L1.5 5.5Z" />
                <path d="M1.5 8L8 12L14.5 8" />
                <path d="M1.5 10.5L8 14.5L14.5 10.5" />
              </Icon>
              <p className="text-text-secondary mt-4 text-sm">
                No stacks discovered yet. Link a repository to get started.
              </p>
            </Card>
          ) : (
            <div className="border-border overflow-hidden rounded-[10px] border">
              <StackTableHead />
              {stacks.map((stack) => (
                <StackRow
                  key={stack.id}
                  stack={stack}
                  branch={
                    repositories?.find(
                      (repo) => repo.id === stack.repositoryId
                    )?.branch ?? "main"
                  }
                  onAnnounce={setAnnouncement}
                />
              ))}
            </div>
          )}
          <p role="status" className="sr-only">
            {announcement}
          </p>
        </div>
      )}
    </QueryStatus>
  );
}
