import { useEffect, useRef } from "react";
import { Icon } from "@laber/ui";
import { useActivity } from "@/lib/activity";

function elapsed(startedAt: number, finishedAt?: number) {
  const ms = (finishedAt ?? Date.now()) - startedAt;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function isUsableFocusTarget(el: HTMLElement | null): el is HTMLElement {
  if (
    !el ||
    el === document.body ||
    el === document.documentElement ||
    !el.isConnected ||
    el.closest("[inert]")
  )
    return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden")
    return false;
  return el.getClientRects().length > 0;
}

export default function ActivityPanel() {
  const { activities, open, setOpen, hasRunning, runningCount, clear } =
    useActivity();
  const panelBody = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open && !wasOpen.current) {
      const active = document.activeElement;
      previousFocus.current =
        active instanceof HTMLElement ? active : null;
      panelRef.current?.focus();
    } else if (!open && wasOpen.current) {
      const target = previousFocus.current;
      if (isUsableFocusTarget(target)) {
        target.focus();
      } else {
        // The mobile launcher may have disappeared with the navigation drawer.
        Array.from(
          document.querySelectorAll<HTMLElement>(
            '[aria-controls="activity-panel"]'
          )
        )
          .find(isUsableFocusTarget)
          ?.focus();
      }
      previousFocus.current = null;
    }
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    const first = activities[0];
    if (first?.status === "running" && first.output) {
      const el = panelBody.current?.querySelector<HTMLElement>(
        "[data-active-output]"
      );
      if (el) el.scrollTop = el.scrollHeight;
    }
  }, [activities]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  return (
    <>
      <button
        className={`drawer-backdrop fixed inset-0 z-40 bg-black/30 backdrop-blur-[2px] ${
          open ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
        onClick={() => setOpen(false)}
        aria-label="Close activity panel"
        inert={!open}
        tabIndex={-1}
      ></button>

      <div
        ref={panelRef}
        id="activity-panel"
        tabIndex={-1}
        className={`drawer safe-area bg-surface-1 border-border fixed top-0 right-0 z-50 flex h-dvh w-[420px] max-w-[90vw] flex-col border-l shadow-2xl outline-none ${
          open ? "translate-x-0" : "translate-x-full"
        }`}
        inert={!open}
        role="dialog"
        aria-modal="true"
        aria-label="Activity"
      >
        <div className="border-border flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon className="opacity-60">
              <path d="M8 1.5v5l3 1.5" />
              <circle cx="8" cy="8" r="6.5" />
            </Icon>
            <span className="text-sm font-semibold">Activity</span>
            {hasRunning && (
              <span className="bg-accent/15 text-accent rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums">
                {runningCount} running
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {activities.length > 0 && !hasRunning && (
              <button
                onClick={clear}
                className="text-text-muted hover:bg-surface-2 hover:text-text-secondary rounded-md p-1.5 text-xs active:scale-[0.96]"
                title="Clear completed"
              >
                Clear
              </button>
            )}
            <button
              onClick={() => setOpen(false)}
              className="text-text-muted hover:bg-surface-2 hover:text-text-primary rounded-md p-1.5 active:scale-[0.96]"
              title="Close panel"
              aria-label="Close panel"
            >
              <Icon>
                <path d="M4 4l8 8M12 4l-8 8" />
              </Icon>
            </button>
          </div>
        </div>

        <div
          className="flex-1 overflow-y-auto overscroll-contain"
          ref={panelBody}
        >
          {activities.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2">
              <Icon
                size="lg"
                className="text-text-muted h-8 w-8 opacity-40"
              >
                <path d="M8 1.5v5l3 1.5" />
                <circle cx="8" cy="8" r="6.5" />
              </Icon>
              <p className="text-text-muted text-sm">No recent activity</p>
            </div>
          ) : (
            <div className="divide-border divide-y">
              {activities.map((activity) => (
                <div key={activity.id} className="px-4 py-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {activity.status === "running" ? (
                        <span className="bg-accent mt-0.5 h-2 w-2 shrink-0 rounded-full" />
                      ) : activity.status === "success" ? (
                        <Icon size="sm" className="text-success shrink-0">
                          <path d="M3.5 8.5l3 3 6-7" />
                        </Icon>
                      ) : (
                        <Icon size="sm" className="text-danger shrink-0">
                          <circle cx="8" cy="8" r="5.5" />
                          <path d="M8 5.5v3M8 10.5v.5" />
                        </Icon>
                      )}
                      <span className="font-mono text-xs font-medium wrap-anywhere">
                        {activity.title}
                      </span>
                    </div>
                    <span className="text-text-muted shrink-0 text-[10px] tabular-nums">
                      {elapsed(activity.startedAt, activity.finishedAt)}
                    </span>
                  </div>
                  {activity.output && (
                    <pre
                      data-active-output={
                        activity.status === "running" ? "" : undefined
                      }
                      className="bg-surface-0 border-border text-text-secondary mt-2 max-h-48 overflow-y-auto overscroll-contain rounded-lg border p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap"
                    >
                      {activity.output.trimEnd()}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
