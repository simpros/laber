import { useState, type ReactNode } from "react";
import type { StackCommitWire } from "@laber/api-client";
import { listing, plural, type StackChangeSet } from "@/lib/stack-state";
import { longAge } from "@/lib/utils";

const COLLAPSED_COMMITS = 4;

function CommitList({ commits }: { commits: StackCommitWire[] }) {
  const [showAll, setShowAll] = useState(false);
  const collapsed = !showAll && commits.length > COLLAPSED_COMMITS;
  return (
    <>
      <ul aria-label="Commits">
        {(collapsed ? commits.slice(0, COLLAPSED_COMMITS) : commits).map(
          (commit) => (
            <li
              key={commit.sha}
              className="grid grid-cols-[56px_minmax(0,1fr)_auto] items-baseline gap-3 py-[5px] text-[13px] leading-[18px]"
            >
              <code className="text-text-secondary font-mono text-xs">
                {commit.shortSha}
              </code>
              <span>{commit.subject || "No commit subject"}</span>
              <span className="text-text-secondary text-xs whitespace-nowrap">
                {longAge(commit.date)}
              </span>
            </li>
          )
        )}
      </ul>
      {collapsed && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="decoration-border-hover rounded text-xs underline underline-offset-[3px] hover:decoration-current max-lg:min-h-11"
        >
          Show all {commits.length.toLocaleString("en-US")} commits
        </button>
      )}
    </>
  );
}

function Fact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-3 text-[13px] leading-5">
      <dt className="text-text-secondary w-14 shrink-0 whitespace-nowrap">
        {label}
      </dt>
      <dd className="min-w-0 flex-1">{children}</dd>
    </div>
  );
}

const Code = ({ children }: { children: ReactNode }) => (
  <span className="font-mono text-xs">{children}</span>
);

/** What a redeploy applies: the commits, then one line per kind of change. */
export default function StackChanges({
  changes,
  composeFile,
  onViewDiff,
}: {
  changes: StackChangeSet;
  composeFile: string;
  onViewDiff?: () => void;
}) {
  return (
    <>
      {changes.commits.length > 0 && (
        <CommitList commits={changes.commits} />
      )}
      <dl className="grid gap-1 empty:hidden">
        {changes.goesBackBy > 0 && (
          <Fact label="Pin">
            Goes back {plural(changes.goesBackBy, "commit")} to{" "}
            <Code>{changes.targetShortSha}</Code>
          </Fact>
        )}
        {changes.sourceUnknown && (
          <Fact label="Source">
            laber has no commit on record for the running version. Redeploy
            applies the current source.
          </Fact>
        )}
        {changes.compose && (
          <Fact label="Compose">
            <Code>{composeFile}</Code>
            {onViewDiff && (
              <button
                type="button"
                onClick={onViewDiff}
                className="decoration-border-hover ml-2 rounded underline underline-offset-[3px] hover:decoration-current max-lg:-my-3 max-lg:min-h-11"
              >
                View diff
              </button>
            )}
          </Fact>
        )}
        {changes.env.length > 0 && (
          <Fact label="Env">
            <Code>{changes.env.join(", ")}</Code>
          </Fact>
        )}
        {changes.secrets.length > 0 && (
          <Fact label="Secrets">
            <Code>{changes.secrets.join(", ")}</Code>
          </Fact>
        )}
        {changes.images.length > 0 && (
          <Fact label="Image">
            Newer image for {listing(changes.images)}
          </Fact>
        )}
      </dl>
    </>
  );
}
