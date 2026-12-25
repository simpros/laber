import type { ReactNode } from "react";
import type { StackWire } from "@laber/api-client";
import { cn } from "@laber/ui";
import StackChanges from "@/components/StackChanges";
import StateBadge from "@/components/StateBadge";
import {
  pendingChanges,
  stackHeadline,
  stackIsUp,
  stackLine,
} from "@/lib/stack-state";
import { longAge } from "@/lib/utils";

function Cell({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "border-border grid min-w-0 content-start justify-items-start gap-1.5 px-4 py-3.5",
        className
      )}
    >
      {children}
    </div>
  );
}

const Label = ({ children }: { children: ReactNode }) => (
  <span className="text-text-secondary text-xs">{children}</span>
);

export default function StackStateBoard({
  stack,
  branch,
  error,
  pinDisabled,
  onPin,
  onViewDiff,
}: {
  stack: StackWire;
  // Undefined until the repository is known.
  branch: string | undefined;
  error: string | null;
  pinDisabled: boolean;
  onPin: (anchor: HTMLElement) => void;
  onViewDiff?: () => void;
}) {
  // An older server may not send a state.
  const state = stack.state as typeof stack.state | undefined;
  const changes = pendingChanges(stack);
  return (
    <section
      aria-label="Stack state"
      className="bg-surface-1 border-border rounded-[10px] border"
    >
      <div className="grid grid-cols-2 @min-[680px]:grid-cols-[1.5fr_1fr_1fr]">
        <Cell className="col-span-full border-b @min-[680px]:col-auto @min-[680px]:border-b-0">
          <StateBadge headline={stackHeadline(stack)} />
          <p className="text-[13px] leading-[18px] wrap-anywhere">
            {stackLine(stack)}
          </p>
        </Cell>
        <Cell className="@min-[680px]:border-l">
          <Label>
            {stackIsUp(stack) ? "Running commit" : "Last commit"}
          </Label>
          <span className="font-mono text-sm font-medium">
            {state?.deployedShortSha ??
              (stack.status === "discovered" ? "None" : "Not recorded")}
          </span>
          {state?.deployedAt && (
            <Label>Deployed {longAge(state.deployedAt)}</Label>
          )}
        </Cell>
        <Cell className="border-l">
          <Label>Source</Label>
          <span className="text-[13px] leading-[18px] wrap-anywhere">
            {stack.pinnedCommit ? (
              <>
                Pinned to{" "}
                <span className="font-mono text-xs">
                  {stack.pinnedCommit.slice(0, 7)}
                </span>
              </>
            ) : (
              `Follows ${branch ?? "the repository"}`
            )}
          </span>
          <button
            type="button"
            aria-haspopup="dialog"
            disabled={pinDisabled}
            onClick={(event) => onPin(event.currentTarget)}
            className="decoration-border-hover rounded text-left text-[13px] leading-[18px] underline underline-offset-[3px] hover:decoration-current disabled:opacity-50 max-lg:-my-3 max-lg:min-h-11"
          >
            {stack.pinnedCommit ? "Change pin" : "Pin a commit"}
          </button>
        </Cell>
      </div>
      {changes && (
        <div
          role="group"
          aria-label="Pending changes"
          className="border-border border-t px-4 pt-2.5 pb-3 wrap-anywhere"
        >
          <div className="max-w-[720px]">
            <StackChanges
              changes={changes}
              composeFile={stack.composeFile}
              onViewDiff={onViewDiff}
            />
          </div>
        </div>
      )}
      {stack.status === "error" && error && (
        <p className="border-border text-danger border-t px-4 pt-2.5 pb-3 text-[13px] leading-[18px] wrap-anywhere">
          <span className="sr-only">Last deploy error: </span>
          {error}
        </p>
      )}
    </section>
  );
}
