import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { StackWire } from "@laber/api-client";
import { Button, Icon, cn } from "@laber/ui";
import AnchoredOverlay from "@/components/AnchoredOverlay";
import MutationNotice from "@/components/MutationNotice";
import { useSetStackPin, useStackCommits } from "@/lib/queries/stacks";
import { stackIsUp } from "@/lib/stack-state";
import { longAge } from "@/lib/utils";

const FULL_SHA = /^[0-9a-f]{40}$/;

function Choice({
  selected,
  disabled,
  initialFocus,
  onChoose,
  children,
}: {
  selected: boolean;
  disabled: boolean;
  initialFocus?: boolean;
  onChoose: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-current={selected || undefined}
      disabled={disabled}
      data-initial-focus={initialFocus}
      onClick={onChoose}
      className="hover:bg-surface-3 grid w-full grid-cols-[16px_minmax(0,1fr)] items-baseline gap-2.5 rounded-lg px-2 py-[7px] text-left text-[13px] leading-[18px] focus-visible:-outline-offset-2 disabled:opacity-50 max-lg:min-h-11 max-lg:items-center"
    >
      {selected ? (
        <Icon className="m-0! self-center">
          <path d="M3 8.5l3.2 3.2L13 5" />
        </Icon>
      ) : (
        <span />
      )}
      {children}
    </button>
  );
}

export default function StackPinDialog({
  stack,
  branch,
  anchor,
  restoreFocus,
  onSaved,
  onClose,
}: {
  stack: StackWire;
  branch: string;
  anchor: HTMLElement;
  restoreFocus: () => HTMLElement | null;
  onSaved: (commit: string | null) => void;
  onClose: () => void;
}) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [sha, setSha] = useState("");
  const [invalid, setInvalid] = useState(false);
  const commits = useStackCommits(stack.name, true);
  const pin = useSetStackPin(stack.name);
  const pinned = stack.pinnedCommit;
  const loaded = commits.data !== undefined;

  useLayoutEffect(() => {
    const box = list.current;
    const current = box?.querySelector<HTMLElement>("[aria-current]");
    if (!box || !current) return;
    box.scrollTop =
      current.offsetTop - (box.clientHeight - current.offsetHeight) / 2;
    if (box.contains(document.activeElement)) {
      current.focus({ preventScroll: true });
    }
  }, [loaded]);

  function save(commit: string | null) {
    if (commit === pinned) return onClose();
    pin.mutate(commit, { onSuccess: () => onSaved(commit) });
  }

  function submitSha(event: FormEvent) {
    event.preventDefault();
    if (pin.isPending) return;
    const commit = sha.trim().toLowerCase();
    setInvalid(!FULL_SHA.test(commit));
    if (FULL_SHA.test(commit)) save(commit);
  }

  function requestClose() {
    if (!pin.isPending) onClose();
  }

  return (
    <AnchoredOverlay
      anchor={anchor}
      restoreFocus={restoreFocus}
      onClose={requestClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      aria-busy={pin.isPending}
    >
      <div className="grid gap-3 p-4 wrap-anywhere max-sm:pt-5">
        <div>
          <h2
            id={`${id}-title`}
            className="text-[15px] leading-5 font-semibold"
          >
            Source for {stack.name}
          </h2>
          <p className="text-text-secondary mt-1 text-[13px] leading-[18px]">
            Changes what the next redeploy applies. Nothing restarts now.
          </p>
        </div>
        {/* Fixed height: the commits arrive after the dialog opens. */}
        <div
          ref={list}
          className="border-border relative h-66 overflow-y-auto overscroll-contain border-y py-1.5"
        >
          <Choice
            selected={pinned === null}
            disabled={pin.isPending}
            initialFocus
            onChoose={() => save(null)}
          >
            <span>Follow {branch}</span>
          </Choice>
          {commits.data?.commits.map((commit) => (
            <Choice
              key={commit.sha}
              selected={pinned === commit.sha}
              disabled={pin.isPending}
              onChoose={() => save(commit.sha)}
            >
              <span className="grid grid-cols-[7ch_minmax(0,1fr)_auto] items-baseline gap-2.5">
                <code className="font-mono text-xs">
                  {commit.sha.slice(0, 7)}
                </code>
                <span>{commit.subject || "No commit subject"}</span>
                <span className="text-text-secondary text-xs">
                  {stackIsUp(stack) &&
                  commit.sha === stack.state.deployedCommit
                    ? "running"
                    : longAge(commit.date)}
                </span>
              </span>
            </Choice>
          ))}
          {!loaded && (
            <p
              role="status"
              className={cn(
                "px-2 py-[7px] text-[13px]",
                commits.isError ? "text-danger" : "text-text-secondary"
              )}
            >
              {commits.isError
                ? "Could not load commits."
                : "Loading commits…"}
            </p>
          )}
        </div>
        <form
          onSubmit={submitSha}
          className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1.5"
        >
          <label
            htmlFor={`${id}-sha`}
            role="status"
            className={cn(
              "col-span-full text-xs",
              invalid ? "text-danger" : "text-text-secondary"
            )}
          >
            {invalid
              ? "Enter all 40 characters of the commit SHA."
              : "Commit SHA, all 40 characters"}
          </label>
          <input
            id={`${id}-sha`}
            value={sha}
            aria-invalid={invalid}
            onChange={(event) => setSha(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="h-8 min-w-0 px-2.5! py-1! font-mono text-xs! max-lg:h-11 pointer-coarse:text-base!"
          />
          <Button
            type="submit"
            size="sm"
            className="h-8 text-[13px] max-lg:h-11"
            disabled={pin.isPending}
          >
            Pin commit
          </Button>
        </form>
        {pin.isError && (
          <div role="alert">
            <MutationNotice
              mutation={pin}
              errorFallback="Failed to change the pin"
            />
          </div>
        )}
        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            className="h-8 text-[13px] max-lg:h-11"
            disabled={pin.isPending}
            onClick={onClose}
          >
            Close
          </Button>
        </div>
      </div>
    </AnchoredOverlay>
  );
}
