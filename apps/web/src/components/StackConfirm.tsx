import { useId, useState, type ReactNode } from "react";
import type { StackCommitWire } from "@laber/api-client";
import { Button } from "@laber/ui";
import AnchoredOverlay from "@/components/AnchoredOverlay";
import { useStackDetail, type StackListItem } from "@/lib/queries/stacks";
import {
  listing,
  plural,
  redeployPlan,
  stackIsUp,
} from "@/lib/stack-state";
import { longAge } from "@/lib/utils";

const COLLAPSED_COMMITS = 4;

export type ConfirmedAction = "deploy" | "redeploy" | "stop";

const hostPhrase = (stack: StackListItem) =>
  stack.hostIsLocal ? "this machine" : stack.hostName;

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

function redeployContent(stack: StackListItem, branch: string) {
  const { state } = stack;
  const plan = redeployPlan(stack, state, branch);
  const facts = [
    plan.goesBackBy > 0 && (
      <Fact key="pin" label="Pin">
        Goes back {plural(plan.goesBackBy, "commit")} to{" "}
        <Code>{state.targetShortSha}</Code>
      </Fact>
    ),
    plan.sourceUnknown && (
      <Fact key="source" label="Source">
        laber has no commit on record for the running version. Redeploy
        applies the current source.
      </Fact>
    ),
    plan.compose && (
      <Fact key="compose" label="Compose">
        <Code>{stack.composeFile}</Code>
      </Fact>
    ),
    state.envChanged.length > 0 && (
      <Fact key="env" label="Env">
        <Code>{state.envChanged.join(", ")}</Code>
      </Fact>
    ),
    state.secretsChanged.length > 0 && (
      <Fact key="secrets" label="Secrets">
        <Code>{state.secretsChanged.join(", ")}</Code>
      </Fact>
    ),
    state.newerImages.length > 0 && (
      <Fact key="image" label="Image">
        Newer image for {listing(state.newerImages)}
      </Fact>
    ),
  ].filter(Boolean);
  return {
    lead: plan.lead,
    changes: (plan.commits.length > 0 || facts.length > 0) && (
      <>
        {plan.commits.length > 0 && <CommitList commits={plan.commits} />}
        {facts.length > 0 && <dl className="grid gap-1">{facts}</dl>}
      </>
    ),
    note: `Pulls the images, then recreates the containers on ${hostPhrase(stack)}. ${
      stackIsUp(stack)
        ? "The stack is briefly unavailable."
        : "The stack starts again."
    }`,
  };
}

const TITLE: Record<ConfirmedAction, string> = {
  deploy: "Deploy",
  redeploy: "Redeploy",
  stop: "Stop",
};

export default function StackConfirm({
  stack,
  action,
  branch,
  anchor,
  restoreFocus,
  onConfirm,
  onClose,
}: {
  stack: StackListItem;
  action: ConfirmedAction;
  branch: string;
  anchor: HTMLElement;
  restoreFocus: () => HTMLElement | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  // The list does not carry service and container counts.
  const detail = useStackDetail(stack.name, action !== "redeploy").data;
  const host = hostPhrase(stack);

  let lead: ReactNode;
  let changes: ReactNode = null;
  let note: string | null = null;
  if (action === "stop") {
    lead = `Stops and removes ${
      detail ? plural(detail.containers.length, "container") : "containers"
    } on ${host}. Volumes and settings stay.`;
  } else if (action === "deploy") {
    lead = (
      <>
        Start{" "}
        {detail ? plural(detail.services.length, "service") : "services"}{" "}
        from{" "}
        {stack.state.targetShortSha ? (
          <span className="font-mono text-[13px]">
            {stack.state.targetShortSha}
          </span>
        ) : (
          "the current source"
        )}{" "}
        on {host}.
      </>
    );
    note = "Pulls the images, then creates the containers.";
  } else {
    ({ lead, changes, note } = redeployContent(stack, branch));
  }

  return (
    <AnchoredOverlay
      anchor={anchor}
      restoreFocus={restoreFocus}
      onClose={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div className="grid gap-3 p-4 wrap-anywhere max-sm:pt-5">
        <div>
          <h2 id={titleId} className="text-[15px] leading-5 font-semibold">
            {TITLE[action]} {stack.name}
          </h2>
          <p className="mt-1 text-sm">{lead}</p>
        </div>
        {changes && (
          <div className="border-border max-h-80 overflow-y-auto overscroll-contain border-y py-1.5">
            {changes}
          </div>
        )}
        {note && (
          <p className="text-text-secondary text-[13px] leading-[18px]">
            {note}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            className="h-8 text-[13px] max-lg:h-11"
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant={action === "stop" ? "danger" : "primary"}
            className="h-8 text-[13px] max-lg:h-11"
            data-initial-focus
            onClick={onConfirm}
          >
            {TITLE[action]}
          </Button>
        </div>
      </div>
    </AnchoredOverlay>
  );
}
