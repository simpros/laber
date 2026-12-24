import { useEffect, useLayoutEffect, useRef } from "react";
import { Button, Icon } from "@laber/ui";
import LiveLogsBadge from "@/components/LiveLogsBadge";
import { toErrorMessage } from "@/lib/queries/actions";
import { useCoreLogSnapshot } from "@/lib/queries/core";
import {
  CORE_LOGS_URL,
  LIVE_LOGS_PLACEHOLDER,
  LOG_TAIL,
  useLiveLogs,
} from "@/lib/use-live-logs";

const STICK_TO_END_PX = 24;

export default function CoreLogsDrawer({
  onClose,
}: {
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const outputRef = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  const live = useLiveLogs(CORE_LOGS_URL, { enabled: true });
  const snapshot = useCoreLogSnapshot(live.unavailable);

  const recent = live.unavailable ? snapshot.data : undefined;
  // Keep what was streamed when the container is gone and has no snapshot.
  const output = recent || live.output;

  let hint = `Last ${LOG_TAIL} lines, then new output as it arrives.`;
  let placeholder = LIVE_LOGS_PLACEHOLDER[live.status];
  if (live.unavailable) {
    if (snapshot.isFetching) {
      hint = "Live logs unavailable. Loading recent output...";
      placeholder = "Loading recent output...";
    } else if (snapshot.isError) {
      hint = toErrorMessage(snapshot.error, "Failed to load Traefik logs");
      placeholder = "No log output";
    } else {
      hint = `Live logs unavailable. Showing the last ${LOG_TAIL} lines.`;
      placeholder = "No log output";
    }
  }

  useEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    panelRef.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // Follow the tail unless the reader has scrolled up.
  useLayoutEffect(() => {
    const el = outputRef.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [output]);

  return (
    <>
      <button
        type="button"
        className="drawer-backdrop fixed inset-0 z-40 bg-black/40"
        aria-label="Close Traefik logs"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="core-logs-drawer-title"
        tabIndex={-1}
        className="drawer safe-area bg-surface-1 border-border fixed top-0 right-0 z-50 flex h-dvh w-full flex-col border-l shadow-2xl outline-none sm:max-w-3xl"
      >
        <div className="border-border flex items-center justify-between gap-3 border-b px-5 py-4">
          <div className="flex items-center gap-3">
            <h2
              id="core-logs-drawer-title"
              className="text-sm font-semibold"
            >
              Traefik logs
            </h2>
            <LiveLogsBadge status={live.status} />
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-text-muted hover:bg-surface-2 hover:text-text-primary rounded-md p-1.5 active:scale-[0.96]"
            aria-label="Close Traefik logs"
          >
            <Icon>
              <path d="M4 4l8 8M12 4l-8 8" />
            </Icon>
          </button>
        </div>
        <pre
          ref={outputRef}
          tabIndex={0}
          aria-label="Traefik log output"
          onScroll={(event) => {
            const el = event.currentTarget;
            atEnd.current =
              el.scrollHeight - el.scrollTop - el.clientHeight <=
              STICK_TO_END_PX;
          }}
          className="text-text-secondary bg-surface-0 min-h-0 flex-1 overflow-auto overscroll-contain px-5 py-4 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap"
        >
          {output || placeholder}
        </pre>
        {/* Always rendered at full height so losing the stream moves nothing. */}
        <div className="border-border flex min-h-17 items-center justify-between gap-3 border-t px-5 py-3">
          <p
            role="status"
            className="text-text-muted min-w-0 text-xs wrap-anywhere"
          >
            {hint}
          </p>
          {live.unavailable && (
            <Button size="sm" className="shrink-0" onClick={live.retry}>
              Retry live logs
            </Button>
          )}
        </div>
      </div>
    </>
  );
}
