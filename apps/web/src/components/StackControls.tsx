import { useRef } from "react";
import type { StackWire } from "@laber/api-client";
import { Button, Icon, cn } from "@laber/ui";
import StableLabel from "@/components/StableLabel";
import StackActionsMenu, {
  type StackMenuChoice,
} from "@/components/StackActionsMenu";
import StackConfirm, {
  type ConfirmedAction,
} from "@/components/StackConfirm";
import StackHostDialog from "@/components/StackHostDialog";
import StackPinDialog from "@/components/StackPinDialog";
import type { useStackAction } from "@/lib/queries/stacks";
import {
  STACK_PENDING_LABEL,
  stackIsUp,
  stackPrimaryAction,
  type StackAction,
} from "@/lib/stack-state";

const DONE: Record<StackAction, string> = {
  deploy: "Deployed",
  redeploy: "Redeployed",
  start: "Started",
  restart: "Restarted",
  stop: "Stopped",
};

export type StackOverlay = {
  kind: "menu" | "pin" | "host" | ConfirmedAction;
  anchor: HTMLElement;
};

export const stackControlsDisabled = (
  stack: StackWire,
  action: Pick<ReturnType<typeof useStackAction>, "isPending">
) =>
  // An older server may not send a state.
  !(stack.state as StackWire["state"] | undefined) || action.isPending;

/** The contextual action, the More menu and every dialog they open. */
export default function StackControls({
  stack,
  branch,
  action,
  overlay,
  onOverlayChange,
  restoreFocus,
  onAnnounce,
  onOpen,
  className,
}: {
  stack: StackWire;
  branch: string;
  action: ReturnType<typeof useStackAction>;
  overlay: StackOverlay | null;
  onOverlayChange: (overlay: StackOverlay | null) => void;
  restoreFocus: () => HTMLElement | null;
  onAnnounce: (message: string) => void;
  // Omitted where the stack is already open.
  onOpen?: () => void;
  className?: string;
}) {
  const { name } = stack;
  const moreButton = useRef<HTMLButtonElement>(null);
  const primary = stackPrimaryAction(stack);
  const { pendingAction } = action;
  const disabled = stackControlsDisabled(stack, action);

  const close = () => onOverlayChange(null);
  const overlayProps = overlay && {
    anchor: overlay.anchor,
    restoreFocus,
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
      onOpen?.();
      return;
    }
    if (moreButton.current) {
      onOverlayChange({ kind: choice, anchor: moreButton.current });
    }
  }

  return (
    <>
      <div className={cn("flex items-center gap-1.5", className)}>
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
              onOverlayChange({ kind, anchor: event.currentTarget });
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
            onOverlayChange({ kind: "menu", anchor: event.currentTarget })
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

      {overlayProps && overlay.kind === "menu" && (
        <StackActionsMenu
          {...overlayProps}
          name={name}
          canOpen={onOpen !== undefined}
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
    </>
  );
}
