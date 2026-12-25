import type { KeyboardEvent, ReactNode } from "react";
import AnchoredOverlay from "@/components/AnchoredOverlay";
import { cn } from "@laber/ui";

export type StackMenuChoice = "open" | "pin" | "host" | "stop";

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      '[role="menuitem"]'
    ),
  ];
  const current = items.findIndex((item) => item === event.target);
  const next = {
    ArrowDown: (current + 1) % items.length,
    ArrowUp: (current + items.length - 1) % items.length,
    Home: 0,
    End: items.length - 1,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  items[next]?.focus();
}

function Item({
  onChoose,
  disabled = false,
  initialFocus = false,
  danger = false,
  children,
}: {
  onChoose: () => void;
  disabled?: boolean;
  initialFocus?: boolean;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      // Stays focusable, so the reason it is unavailable can be read.
      aria-disabled={disabled || undefined}
      data-initial-focus={initialFocus || undefined}
      onClick={disabled ? undefined : onChoose}
      className={cn(
        "flex min-h-[34px] w-full flex-col justify-center rounded-lg px-2.5 py-1.5 text-left text-[13px] leading-[18px] max-lg:min-h-11",
        disabled
          ? "text-text-secondary cursor-default!"
          : "hover:bg-surface-3",
        danger && "text-danger"
      )}
    >
      {children}
    </button>
  );
}

export default function StackActionsMenu({
  name,
  canOpen,
  pinned,
  running,
  anchor,
  restoreFocus,
  onChoose,
  onClose,
}: {
  name: string;
  canOpen: boolean;
  pinned: boolean;
  running: boolean;
  anchor: HTMLElement;
  restoreFocus: () => HTMLElement | null;
  onChoose: (choice: StackMenuChoice) => void;
  onClose: () => void;
}) {
  return (
    <AnchoredOverlay
      anchor={anchor}
      restoreFocus={restoreFocus}
      onClose={onClose}
      role="menu"
      aria-label={`Actions for ${name}`}
      className="w-58 p-1 max-sm:px-2 max-sm:pt-2 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      onKeyDown={(event) => {
        if (event.key === "Tab") {
          event.preventDefault();
          onClose();
        }
        moveFocus(event);
      }}
    >
      {canOpen && (
        <Item initialFocus onChoose={() => onChoose("open")}>
          Open stack
        </Item>
      )}
      <Item initialFocus={!canOpen} onChoose={() => onChoose("pin")}>
        {pinned ? "Change pin" : "Pin a commit"}
      </Item>
      <Item disabled={running} onChoose={() => onChoose("host")}>
        Change host
        {running && (
          <small className="text-xs leading-4">Stop the stack first</small>
        )}
      </Item>
      {running && (
        <>
          <div role="separator" className="bg-border mx-1.5 my-1 h-px" />
          <Item danger onChoose={() => onChoose("stop")}>
            Stop
          </Item>
        </>
      )}
    </AnchoredOverlay>
  );
}
