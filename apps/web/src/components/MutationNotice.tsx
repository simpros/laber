import { Alert } from "@laber/ui";
import { toErrorMessage } from "@/lib/queries/actions";
import { useActivity } from "@/lib/activity";

type NoticeMutation = {
  data: unknown;
  error: unknown;
  isPending: boolean;
  isError: boolean;
};

export function noticeFor(
  mutation: NoticeMutation
):
  | { kind: "hidden" }
  | { kind: "success"; text: string }
  | { kind: "error"; error: unknown } {
  if (mutation.isPending) return { kind: "hidden" };
  if (typeof mutation.data === "string" && mutation.data !== "") {
    return { kind: "success", text: mutation.data };
  }
  if (mutation.isError) return { kind: "error", error: mutation.error };
  return { kind: "hidden" };
}

function MutationNotice({
  mutation,
  pendingLabel,
  errorFallback,
  linkActivity,
}: {
  mutation: NoticeMutation;
  pendingLabel?: string;
  errorFallback: string;
  linkActivity?: boolean;
}) {
  const { setOpen } = useActivity();
  const notice = noticeFor(mutation);
  // Open the result slot with the action, not when the response arrives.
  if (mutation.isPending && pendingLabel) {
    return (
      <div
        role="status"
        className="border-border text-text-secondary rounded-xl border p-4 text-sm"
      >
        {pendingLabel}
      </div>
    );
  }
  if (notice.kind === "hidden") return null;
  if (notice.kind === "success") {
    return (
      <Alert variant="success" className="wrap-anywhere">
        {notice.text}{" "}
        {linkActivity && (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="underline underline-offset-2"
          >
            View activity
          </button>
        )}
      </Alert>
    );
  }
  return (
    <Alert
      variant="error"
      className={pendingLabel ? "wrap-anywhere" : "mt-3 wrap-anywhere"}
    >
      {toErrorMessage(notice.error, errorFallback)}
    </Alert>
  );
}

export default MutationNotice;
