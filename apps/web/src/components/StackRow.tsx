import { useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button, Icon, StatusBadge, cn } from "@laber/ui";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";
import StackActionsMenu, {
  type StackMenuChoice,
} from "@/components/StackActionsMenu";
import StackConfirm, {
  type ConfirmedAction,
} from "@/components/StackConfirm";
import StackHostDialog from "@/components/StackHostDialog";
import StackPinDialog from "@/components/StackPinDialog";
import { useStackAction, type StackListItem } from "@/lib/queries/stacks";
import {
  STACK_PENDING_LABEL,
  stackHeadline,
  stackIsUp,
  stackLine,
  stackPrimaryAction,
  type StackAction,
  type StackHeadline,
} from "@/lib/stack-state";
import { longAge } from "@/lib/utils";

const DONE: Record<StackAction, string> = {
  deploy: "Deployed",
  redeploy: "Redeployed",
  start: "Started",
  restart: "Restarted",
  stop: "Stopped",
};

const ROW_GRID =
  "@min-[680px]:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_132px_156px] @min-[680px]:gap-4";

type Overlay = {
  kind: "menu" | "pin" | "host" | ConfirmedAction;
  anchor: HTMLElement;
};

function StateBadge({ headline }: { headline: StackHeadline }) {
  const markers = {
    dot: undefined,
    ring: (
      <span
        aria-hidden
        className="h-1.5 w-1.5 rounded-full border-[1.5px] border-current"
      />
    ),
    pin: (
      <Icon size="sm">
        <path d="M5.5 2h5M6.5 2v4.2L4.5 9h7l-2-2.8V2M8 9v5" />
      </Icon>
    ),
  };
  return (
    <StatusBadge
      tone={headline.tone}
      marker={markers[headline.marker]}
      className={cn(
        "rounded-full px-2 whitespace-nowrap",
        "col-start-1 row-start-2 justify-self-start @min-[680px]:col-auto @min-[680px]:row-auto",
        headline.marker === "pin" && "text-text-primary"
      )}
    >
      {headline.label}
    </StatusBadge>
  );
}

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
  const moreButton = useRef<HTMLButtonElement>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const action = useStackAction(name);

  // An older server may not send a state.
  const state = stack.state as typeof stack.state | undefined;
  const primary = stackPrimaryAction(stack);
  const { pendingAction } = action;
  const disabled = !state || action.isPending;
  const sha = state?.deployedShortSha;

  const close = () => setOverlay(null);
  const overlayProps = overlay && {
    anchor: overlay.anchor,
    restoreFocus: () => nameLink.current,
    onClose: close,
  };

  function run(kind: StackAction) {
    close();
    onAnnounce(`${STACK_PENDING_LABEL[kind]} ${name}`);
    action.mutate(kind, {
      onSuccess: () => onAnnounce(`${name}: ${DONE[kind]} just now`),
    });
  }

  function choose(choice: StackMenuChoice) {
    if (choice === "open") {
      close();
      void navigate({
        to: "/stacks/$name",
        params: { name },
        search: { tab: undefined },
      });
      return;
    }
    if (moreButton.current) {
      setOverlay({ kind: choice, anchor: moreButton.current });
    }
  }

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
        <div
          title={
            stack.hostIsLocal
              ? "Runs on this machine"
              : `Runs on ${stack.hostName} over SSH`
          }
          className="text-text-secondary flex min-w-0 items-start gap-1.5 text-xs"
        >
          <Icon size="sm">
            <rect x="2" y="2.5" width="12" height="4.5" rx="1" />
            <rect x="2" y="9" width="12" height="4.5" rx="1" />
            <path d="M4.5 4.75h.01M4.5 11.25h.01" />
          </Icon>
          <span className="sr-only">Host: </span>
          <span className="wrap-anywhere">
            {stack.hostIsLocal ? "local" : stack.hostName}
          </span>
        </div>
      </div>

      <div className="contents min-w-0 justify-items-start gap-[3px] @min-[680px]:grid">
        <StateBadge headline={stackHeadline(stack)} />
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

      <div className="relative z-1 col-start-2 row-start-1 row-end-3 flex items-center justify-end gap-1.5 self-start @min-[680px]:col-auto @min-[680px]:row-auto @min-[680px]:self-center">
        <Button
          type="button"
          size="sm"
          variant={primary.variant}
          className={cn(
            "h-8 min-w-23 flex-1 px-2.5 text-[13px] max-lg:h-11",
            action.isPending && "disabled:opacity-100"
          )}
          disabled={disabled}
          aria-haspopup={
            primary.variant === "primary" ? "dialog" : undefined
          }
          onClick={(event) => {
            const kind = primary.action;
            if (kind === "deploy" || kind === "redeploy") {
              setOverlay({ kind, anchor: event.currentTarget });
            } else {
              run(kind);
            }
          }}
        >
          <StableLabel
            active={action.isPending}
            idle={primary.label}
            alternate={
              pendingAction
                ? STACK_PENDING_LABEL[pendingAction]
                : primary.pendingLabel
            }
          />
          <span className="sr-only"> {name}</span>
        </Button>
        <button
          ref={moreButton}
          type="button"
          aria-haspopup="menu"
          aria-expanded={overlay?.kind === "menu"}
          aria-label={`More actions for ${name}`}
          disabled={disabled}
          onClick={(event) =>
            setOverlay({ kind: "menu", anchor: event.currentTarget })
          }
          className="border-border text-text-secondary hover:bg-surface-3 hover:text-text-primary inline-flex size-8 shrink-0 items-center justify-center rounded-lg border disabled:pointer-events-none disabled:opacity-50 max-lg:size-11"
        >
          <Icon>
            <path
              d="M3 8h.01M8 8h.01M13 8h.01"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
          </Icon>
        </button>
      </div>

      {action.isError && (
        <div role="alert" className="relative z-1 col-span-full">
          <MutationNotice
            mutation={action}
            errorFallback="Action failed"
          />
        </div>
      )}

      {overlayProps && overlay.kind === "menu" && (
        <StackActionsMenu
          {...overlayProps}
          name={name}
          pinned={stack.pinnedCommit !== null}
          running={stackIsUp(stack)}
          onChoose={choose}
        />
      )}
      {overlayProps && overlay.kind === "pin" && (
        <StackPinDialog
          {...overlayProps}
          stack={stack}
          branch={branch}
          onSaved={(commit) => {
            close();
            onAnnounce(
              commit
                ? `${name}: Pinned to ${commit.slice(0, 7)}`
                : `${name}: Follows ${branch}`
            );
          }}
        />
      )}
      {overlayProps && overlay.kind === "host" && (
        <StackHostDialog
          {...overlayProps}
          stack={stack}
          onSaved={(hostName) => {
            close();
            onAnnounce(`${name}: Moved to ${hostName}`);
          }}
        />
      )}
      {overlayProps &&
        (overlay.kind === "deploy" ||
          overlay.kind === "redeploy" ||
          overlay.kind === "stop") && (
          <StackConfirm
            {...overlayProps}
            stack={stack}
            action={overlay.kind}
            branch={branch}
            onConfirm={() => run(overlay.kind as ConfirmedAction)}
          />
        )}
    </article>
  );
}
