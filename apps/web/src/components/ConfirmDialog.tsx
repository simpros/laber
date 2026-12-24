import { useEffect, useEffectEvent, useRef } from "react";
import StableLabel from "@/components/StableLabel";

export default function ConfirmDialog({
  title,
  message,
  confirmLabel,
  pendingLabel,
  pending,
  error,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  pendingLabel: string;
  pending: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);

  // Not an effect dependency: re-running would move focus back to the opener.
  const onEscape = useEffectEvent(onCancel);

  useEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    confirmRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onEscape();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <button
        type="button"
        className="drawer-backdrop absolute inset-0 bg-black/50"
        aria-label="Cancel"
        tabIndex={-1}
        onClick={onCancel}
      />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        className="bg-surface-1 border-border relative z-10 w-full max-w-sm rounded-xl border p-5 shadow-2xl"
      >
        <h2 id="confirm-dialog-title" className="text-sm font-semibold">
          {title}
        </h2>
        <p className="text-text-secondary mt-2 text-sm wrap-anywhere">
          {message}
        </p>
        {error && (
          <p
            role="alert"
            className="text-danger mt-3 text-sm wrap-anywhere"
          >
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            className="border-border hover:bg-surface-3 rounded-lg border px-3 py-1.5 text-xs font-medium disabled:pointer-events-none disabled:opacity-50"
            disabled={pending}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="bg-danger/10 text-danger hover:bg-danger/20 rounded-lg px-3 py-1.5 text-xs font-medium disabled:pointer-events-none disabled:opacity-50"
            disabled={pending}
            onClick={onConfirm}
          >
            <StableLabel
              active={pending}
              idle={confirmLabel}
              alternate={pendingLabel}
            />
          </button>
        </div>
      </div>
    </div>
  );
}
