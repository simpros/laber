import { useState, type FormEvent } from "react";
import { Button } from "@laber/ui";
import { useApiMutation } from "@/lib/queries/actions";
import {
  stackPinSave,
  useStackCommits,
  type StackPinInfo,
} from "@/lib/queries/stacks";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";

export function formatPinDate(date: string | null): string {
  if (!date) return "Datum unbekannt";
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return "Datum unbekannt";
  return parsed.toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "long",
    year: "numeric",
  });
}

function shortDate(date: string | null): string {
  if (!date) return "";
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

function behindLabel(behindBy: number | null): string {
  if (behindBy === null) return "Abstand zu main unbekannt";
  if (behindBy === 0) return "Auf dem Stand von main";
  return `${behindBy.toLocaleString("de-DE")} ${
    behindBy === 1 ? "Commit" : "Commits"
  } hinter main (Stack-Pfad)`;
}

export default function StackPinControl({
  stackName,
  pin,
  presentInMain,
}: {
  stackName: string;
  pin: StackPinInfo | null;
  presentInMain: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [manualSha, setManualSha] = useState("");
  const commitsQuery = useStackCommits(stackName, pickerOpen);
  const pinMutation = useApiMutation({
    ...stackPinSave(stackName),
    onSuccess: () => {
      setPickerOpen(false);
      setManualSha("");
    },
  });

  const missingFromMain = pin
    ? !pin.presentInMain || !presentInMain
    : false;

  function submitManual(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const commit = manualSha.trim();
    if (!commit || pinMutation.isPending) return;
    pinMutation.mutate(commit);
  }

  function pickCommit(commit: string) {
    if (pinMutation.isPending) return;
    pinMutation.mutate(commit);
  }

  return (
    <section
      aria-label="Commit-Fixierung"
      className="bg-surface-2 border-border rounded-xl border px-4 py-3"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          {pin ? (
            <>
              <p className="flex flex-wrap items-baseline gap-x-1.5 text-sm">
                <span className="text-text-primary font-medium">
                  Fixiert auf
                </span>
                <code className="text-accent font-mono text-xs">
                  {pin.shortSha}
                </code>
                <span className="text-text-muted" aria-hidden>
                  ·
                </span>
                <span className="text-text-primary wrap-anywhere">
                  {pin.subject || "Kein Commit-Betreff"}
                </span>
                <span className="text-text-muted" aria-hidden>
                  ·
                </span>
                <span className="text-text-muted text-xs">
                  {formatPinDate(pin.date)}
                </span>
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                <span
                  className={
                    (pin.behindBy ?? 0) > 0
                      ? "text-warning"
                      : "text-text-muted"
                  }
                >
                  {behindLabel(pin.behindBy)}
                </span>
                {missingFromMain && (
                  <span className="bg-danger/10 text-danger rounded-md px-2 py-0.5 font-medium">
                    In main nicht mehr vorhanden
                  </span>
                )}
              </div>
            </>
          ) : (
            <p className="text-sm">
              <span className="text-text-primary font-medium">
                Nicht fixiert
              </span>
              <span className="text-text-muted">
                {" "}
                – folgt main beim nächsten Deploy
              </span>
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {pin && (
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={pinMutation.isPending}
              onClick={() => pinMutation.mutate(null)}
            >
              <StableLabel
                active={
                  pinMutation.isPending && pinMutation.variables === null
                }
                idle="Fixierung lösen"
                alternate="Löse..."
              />
            </Button>
          )}
          <Button
            type="button"
            variant={pin ? "secondary" : "primary"}
            size="sm"
            disabled={pinMutation.isPending}
            onClick={() => setPickerOpen((open) => !open)}
            aria-expanded={pickerOpen}
          >
            <StableLabel
              active={pickerOpen}
              idle={pin ? "Anderen Commit wählen" : "Commit fixieren"}
              alternate="Auswahl schließen"
            />
          </Button>
        </div>
      </div>

      {pickerOpen && (
        <div className="border-border mt-3 space-y-3 border-t pt-3">
          <div className="space-y-1.5">
            <p className="text-text-secondary text-xs font-medium">
              Letzte Commits für diesen Stack
            </p>
            {commitsQuery.isPending ? (
              <p className="text-text-muted text-xs">
                Commits werden geladen…
              </p>
            ) : commitsQuery.isError ? (
              <p className="text-danger text-xs">
                Commits konnten nicht geladen werden.
              </p>
            ) : commitsQuery.data.commits.length === 0 ? (
              <p className="text-text-muted text-xs">
                Keine Commits im lokalen Stand gefunden. Gib eine
                Commit-SHA ein.
              </p>
            ) : (
              <ul className="max-h-56 space-y-1 overflow-auto overscroll-contain">
                {commitsQuery.data.commits.map((commit) => (
                  <li key={commit.sha}>
                    <button
                      type="button"
                      disabled={pinMutation.isPending}
                      onClick={() => pickCommit(commit.sha)}
                      className="hover:bg-surface-3 focus-visible:outline-accent flex w-full items-baseline gap-2 rounded-lg px-2 py-1.5 text-left focus-visible:outline-2 disabled:opacity-50"
                    >
                      <code className="text-accent shrink-0 font-mono text-xs">
                        {commit.sha.slice(0, 7)}
                      </code>
                      <span className="text-text-primary min-w-0 flex-1 truncate text-xs">
                        {commit.subject}
                      </span>
                      <span className="text-text-muted shrink-0 text-[11px] tabular-nums">
                        {shortDate(commit.date)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <form
            onSubmit={submitManual}
            className="flex flex-wrap items-end gap-2"
          >
            <div className="min-w-0 flex-[1_1_16rem] space-y-1">
              <label
                htmlFor="pin-commit-sha"
                className="text-text-secondary block text-xs"
              >
                Commit-SHA
              </label>
              <input
                id="pin-commit-sha"
                name="commit"
                value={manualSha}
                onChange={(event) => setManualSha(event.target.value)}
                placeholder="40-stellige Commit-SHA"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full font-mono text-xs"
              />
            </div>
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              disabled={!manualSha.trim() || pinMutation.isPending}
            >
              <StableLabel
                active={pinMutation.isPending}
                idle="Diesen Commit fixieren"
                alternate="Wird fixiert..."
              />
            </Button>
          </form>
          <p className="text-text-muted text-[11px]">
            Nur vollständige 40-stellige Commit-SHAs werden akzeptiert,
            keine Branches oder Tags.
          </p>
        </div>
      )}

      <MutationNotice
        mutation={pinMutation}
        errorFallback="Fixierung konnte nicht geändert werden"
      />
    </section>
  );
}
