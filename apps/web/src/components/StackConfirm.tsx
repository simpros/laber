import { useId, type ReactNode } from "react";
import type { StackWire } from "@laber/api-client";
import { Button } from "@laber/ui";
import AnchoredOverlay from "@/components/AnchoredOverlay";
import StackChanges from "@/components/StackChanges";
import { useStackDetail } from "@/lib/queries/stacks";
import {
  hasChanges,
  plural,
  redeployPlan,
  stackIsUp,
} from "@/lib/stack-state";

export type ConfirmedAction = "deploy" | "redeploy" | "stop";

const hostPhrase = (stack: StackWire) =>
  stack.hostIsLocal ? "this machine" : stack.hostName;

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
  stack: StackWire;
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
    const plan = redeployPlan(stack, stack.state, branch);
    lead = plan.lead;
    if (hasChanges(plan.changes)) {
      changes = (
        <StackChanges
          changes={plan.changes}
          composeFile={stack.composeFile}
        />
      );
    }
    note = `Pulls the images, then recreates the containers on ${host}. ${
      stackIsUp(stack)
        ? "The stack is briefly unavailable."
        : "The stack starts again."
    }`;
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
