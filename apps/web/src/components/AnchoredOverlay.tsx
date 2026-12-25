import {
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "@laber/ui";

const GAP = 6;
const MARGIN = 8;

function place(panel: HTMLElement, anchor: HTMLElement) {
  const { right, top, bottom } = anchor.getBoundingClientRect();
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  const lowest = window.innerHeight - MARGIN - height;
  const above = top - GAP - height;
  let y = bottom + GAP;
  let origin = "top right";
  if (y > lowest) {
    if (above >= MARGIN) origin = "bottom right";
    y = above >= MARGIN ? above : Math.max(MARGIN, lowest);
  }
  panel.style.setProperty(
    "--overlay-x",
    `${Math.max(MARGIN, right - width)}px`
  );
  panel.style.setProperty("--overlay-y", `${y}px`);
  panel.style.transformOrigin = origin;
}

/**
 * Modal layer portalled out of the layout, whose paint containment would clip
 * it. "popover" sits at the anchor and becomes a bottom sheet on phones,
 * "dialog" is centred at every size.
 */
export default function AnchoredOverlay({
  anchor,
  variant = "popover",
  onClose,
  restoreFocus,
  className,
  children,
  ...panelProps
}: {
  anchor: HTMLElement;
  variant?: "popover" | "dialog";
  onClose: () => void;
  // Used when the anchor cannot take focus back, e.g. while it is disabled.
  restoreFocus?: () => HTMLElement | null;
  children: ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  const panelRef = useRef<HTMLDivElement>(null);
  const popover = variant === "popover";
  const onEscape = useEffectEvent(onClose);
  const fallbackFocus = useEffectEvent(() => restoreFocus?.() ?? null);

  useLayoutEffect(() => {
    const panel = panelRef.current!;
    const app = document.getElementById("root");
    app?.setAttribute("inert", "");
    (
      panel.querySelector<HTMLElement>("[data-initial-focus]") ?? panel
    ).focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onEscape();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      app?.removeAttribute("inert");
      if (anchor.isConnected) anchor.focus({ preventScroll: true });
      if (document.activeElement !== anchor) {
        fallbackFocus()?.focus({ preventScroll: true });
      }
    };
  }, [anchor]);

  useLayoutEffect(() => {
    if (!popover) return;
    const panel = panelRef.current!;
    const update = () => place(panel, anchor);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [anchor, popover]);

  return createPortal(
    <div className="fixed inset-0 z-[60]">
      <button
        type="button"
        className={cn(
          "drawer-backdrop overlay-backdrop absolute inset-0 h-full w-full bg-black/50",
          popover && "sm:bg-transparent"
        )}
        aria-label="Close"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        {...panelProps}
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={(event) => {
          // A held Enter must not run straight through the confirmation.
          if (event.key === "Enter" && event.repeat)
            event.preventDefault();
          panelProps.onKeyDown?.(event);
        }}
        className={cn(
          "overlay-panel bg-surface-1 border-border-hover absolute overflow-y-auto overscroll-contain border shadow-2xl outline-none",
          popover
            ? "overlay-sheet max-h-[calc(100dvh-1rem)] w-96 rounded-xl max-sm:inset-x-0 max-sm:bottom-0 max-sm:max-h-[88%] max-sm:w-full max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0 max-sm:pb-[env(safe-area-inset-bottom)] sm:top-(--overlay-y) sm:left-(--overlay-x)"
            : "inset-0 m-auto h-fit max-h-[calc(100dvh-2rem)] w-[min(35rem,calc(100%-2rem))] rounded-xl",
          className
        )}
      >
        {children}
      </div>
    </div>,
    document.body
  );
}
