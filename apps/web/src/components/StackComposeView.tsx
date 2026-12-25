import { Fragment, useEffect, useId, useRef, useState } from "react";
import { Alert, Button, Icon } from "@laber/ui";
import { useApiMutation } from "@/lib/queries/actions";
import { stackComposeSave } from "@/lib/queries/stacks";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "./StableLabel";

export type ComposeDiff = {
  text: string;
  runningSha: string | null;
  targetSha: string | null;
};

const LINE_TONE: Record<string, string> = {
  "+": "text-success",
  "-": "text-danger",
  "@": "text-text-secondary",
  "\\": "text-text-secondary",
};

function DiffView({ diff }: { diff: ComposeDiff }) {
  const lines = diff.text.trimEnd().split("\n");
  // Git's file headers start with + and - too, and repeat the file name.
  const hunk = lines.findIndex((line) => line.startsWith("@@"));
  return (
    <>
      {diff.runningSha && diff.targetSha && (
        <span className="text-text-secondary">
          {`  running ${diff.runningSha}, target ${diff.targetSha}\n`}
        </span>
      )}
      {lines.slice(Math.max(hunk, 0)).map((line, i) => (
        <Fragment key={i}>
          {i > 0 && "\n"}
          <span className={LINE_TONE[line.charAt(0)]}>{line}</span>
        </Fragment>
      ))}
    </>
  );
}

export function StackComposeView({
  content,
  fileName,
  stackName,
  readOnly = false,
  diff = null,
  showFull = false,
  onShowFullChange,
}: {
  content: string;
  fileName: string;
  stackName: string;
  readOnly?: boolean;
  diff?: ComposeDiff | null;
  // Shows the whole file although there is a diff.
  showFull?: boolean;
  onShowFullChange?: (showFull: boolean) => void;
}) {
  const readOnlyId = useId();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle"
  );
  const copyTimer = useRef<number | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content);

  useEffect(() => {
    if (!editing) setDraft(content);
  }, [content, editing]);

  useEffect(() => {
    if (readOnly) setEditing(false);
  }, [readOnly]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const saveMutation = useApiMutation({
    ...stackComposeSave(stackName),
    onSuccess: () => setEditing(false),
  });

  function toggleEditing() {
    if (readOnly) return;
    setCopyState("idle");
    setDraft(content);
    saveMutation.reset();
    setEditing((v) => !v);
  }

  async function copyToClipboard() {
    try {
      await navigator.clipboard.writeText(editing ? draft : content);
      window.clearTimeout(copyTimer.current);
      setCopyState("copied");
      copyTimer.current = window.setTimeout(
        () => setCopyState("idle"),
        2000
      );
    } catch {
      window.clearTimeout(copyTimer.current);
      setCopyState("failed");
    }
  }

  const isEditing = editing && !readOnly;
  const shownDiff = isEditing || showFull ? null : diff;
  const copied = copyState === "copied";
  const failed = copyState === "failed";

  return (
    <>
      <div className="bg-surface-2 border-border overflow-hidden rounded-lg border">
        <div className="border-border flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
          <span className="text-text-secondary font-mono text-xs">
            {fileName}
            {shownDiff && ", changes since the last deploy"}
          </span>
          <div className="flex items-center gap-2">
            {diff && !isEditing && (
              <button
                type="button"
                onClick={() => onShowFullChange?.(!showFull)}
                className="text-text-secondary hover:text-text-primary text-xs"
              >
                <StableLabel
                  active={showFull}
                  idle="Full file"
                  alternate="Changes"
                />
              </button>
            )}
            <button
              type="button"
              onClick={toggleEditing}
              disabled={readOnly}
              aria-describedby={readOnly ? readOnlyId : undefined}
              className="text-text-secondary hover:text-text-primary flex items-center gap-1 text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              <StableLabel
                active={editing}
                idle="Edit"
                alternate="Cancel"
              />
            </button>
            <button
              type="button"
              onClick={copyToClipboard}
              aria-label={failed ? "Copy" : undefined}
              title={
                failed ? "Copy failed. Try again." : "Copy compose file"
              }
              aria-live="polite"
              className={`flex items-center gap-1 text-xs ${
                failed
                  ? "text-danger"
                  : "text-text-secondary hover:text-text-primary"
              }`}
            >
              <Icon>
                {copied ? (
                  <path d="M4 8l3 3 5-6" />
                ) : (
                  <path d="M5 2H3a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V5M5 2h4l3 3v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z" />
                )}
              </Icon>
              <StableLabel
                active={copied || failed}
                idle="Copy"
                alternate={failed ? "Failed" : "Copied"}
              />
            </button>
          </div>
        </div>
        {isEditing ? (
          <div className="p-4">
            <textarea
              aria-label={`Edit ${fileName}`}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={24}
              className="w-full font-mono text-xs"
            />
            <div className="mt-2 flex justify-end">
              <Button
                variant="primary"
                size="sm"
                disabled={saveMutation.isPending}
                onClick={() => saveMutation.mutate(draft)}
              >
                <StableLabel
                  active={saveMutation.isPending}
                  idle="Save Compose"
                  alternate="Saving..."
                />
              </Button>
            </div>
            <MutationNotice
              mutation={saveMutation}
              errorFallback="Save failed"
            />
          </div>
        ) : (
          <pre
            tabIndex={0}
            className="text-text-primary overflow-auto overscroll-x-contain p-4 font-mono text-xs leading-relaxed"
          >
            {shownDiff ? <DiffView diff={shownDiff} /> : content}
          </pre>
        )}
        {failed && (
          <div role="alert">
            <Alert variant="error">
              Could not copy. Select the text and copy it manually.
            </Alert>
          </div>
        )}
      </div>
      {readOnly && (
        <p id={readOnlyId} className="text-text-secondary mt-2 text-xs">
          Pinned stacks can&apos;t be edited. Unpin to edit this file.
        </p>
      )}
    </>
  );
}

export default StackComposeView;
