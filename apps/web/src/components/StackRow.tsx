import { useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "@laber/ui";
import HostBadge from "@/components/HostBadge";
import MutationNotice from "@/components/MutationNotice";
import StackControls, {
  type StackOverlay,
} from "@/components/StackControls";
import StateBadge from "@/components/StateBadge";
import { useStackAction, type StackListItem } from "@/lib/queries/stacks";
import { stackHeadline, stackLine } from "@/lib/stack-state";
import { longAge } from "@/lib/utils";

const ROW_GRID =
  "@min-[680px]:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_132px_156px] @min-[680px]:gap-4";

export function StackTableHead() {
  return (
    <div
      aria-hidden
      className={cn(
        "bg-surface-1 border-border text-text-secondary hidden border-b py-2 pr-3 pl-4 text-xs @min-[680px]:grid",
        ROW_GRID
      )}
    >
      <span>Stack</span>
      <span>State</span>
      <span>Commit</span>
    </div>
  );
}

export default function StackRow({
  stack,
  branch,
  onAnnounce,
}: {
  stack: StackListItem;
  branch: string;
  onAnnounce: (message: string) => void;
}) {
  const { name } = stack;
  const navigate = useNavigate();
  const nameLink = useRef<HTMLAnchorElement>(null);
  const [overlay, setOverlay] = useState<StackOverlay | null>(null);
  const action = useStackAction(name);

  // An older server may not send a state.
  const state = stack.state as typeof stack.state | undefined;
  const sha = state?.deployedShortSha;

  return (
    <article
      aria-label={name}
      className={cn(
        "border-border hover:bg-surface-1 relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 border-t pt-2.5 pr-3 pb-3 pl-4 @min-[680px]:min-h-[60px] @min-[680px]:items-center @min-[680px]:py-[9px] [&:nth-child(2)]:border-t-0",
        ROW_GRID
      )}
    >
      <div className="col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-3 @min-[680px]:col-auto @min-[680px]:row-auto @min-[680px]:block">
        <Link
          ref={nameLink}
          to="/stacks/$name"
          params={{ name }}
          search={{ tab: undefined }}
          className="inline-flex min-h-0! max-w-full scale-none! items-center rounded font-mono text-sm font-semibold wrap-anywhere after:absolute after:inset-0 max-lg:min-h-7!"
        >
          {name}
        </Link>
        <HostBadge name={stack.hostName} isLocal={stack.hostIsLocal} />
      </div>

      <div className="contents min-w-0 justify-items-start gap-[3px] @min-[680px]:grid">
        <StateBadge
          headline={stackHeadline(stack)}
          className="col-start-1 row-start-2 justify-self-start @min-[680px]:col-auto @min-[680px]:row-auto"
        />
        <p className="text-text-secondary col-span-full row-start-3 mt-1.5 text-[13px] leading-[18px] wrap-anywhere @min-[680px]:col-auto @min-[680px]:row-auto @min-[680px]:mt-0">
          {sha && (
            <span className="text-text-primary mr-2.5 font-mono text-xs @min-[680px]:hidden">
              <span className="sr-only">Commit </span>
              {sha}
            </span>
          )}
          {stackLine(stack)}
        </p>
      </div>

      <div className="hidden min-w-0 @min-[680px]:block">
        {sha ? (
          <p className="font-mono text-[13px] leading-[18px]">{sha}</p>
        ) : (
          <p className="text-text-secondary text-[13px] leading-[18px]">
            {stack.status === "discovered" ? "None" : "Not recorded"}
          </p>
        )}
        {state?.deployedAt && (
          <p className="text-text-secondary text-xs">
            Deployed {longAge(state.deployedAt)}
          </p>
        )}
      </div>

      <StackControls
        stack={stack}
        branch={branch}
        action={action}
        overlay={overlay}
        onOverlayChange={setOverlay}
        restoreFocus={() => nameLink.current}
        onAnnounce={onAnnounce}
        onOpen={() =>
          void navigate({
            to: "/stacks/$name",
            params: { name },
            search: { tab: undefined },
          })
        }
        className="relative z-1 col-start-2 row-start-1 row-end-3 justify-end self-start @min-[680px]:col-auto @min-[680px]:row-auto @min-[680px]:self-center"
      />

      {action.isError && (
        <div role="alert" className="relative z-1 col-span-full">
          <MutationNotice
            mutation={action}
            errorFallback="Action failed"
          />
        </div>
      )}
    </article>
  );
}
