import { useMemo } from "react";
import { Button, Icon } from "@laber/ui";
import {
  chromeIsSecret,
  clearSecretEntry,
  markMixedSaved,
  maskedFromServer,
  setRowSecret,
  undoPlainEntry,
  undoSecretEntry,
  valueForSave,
  wireIsSecret,
  type SecrecyEntry,
} from "@/lib/masked-secret";
import { useMaskedListEditor } from "@/lib/use-masked-list-editor";
import { stackEnvSave, type StackEnvPayload } from "@/lib/queries/stacks";
import SecretBadge from "@/components/SecretBadge";
import MutationNotice from "@/components/MutationNotice";
import ConfigValueField from "@/components/ConfigValueField";
import StableLabel from "@/components/StableLabel";

export type EnvEntry = {
  key: string;
  value: string;
  isSecret: boolean;
  hasValue: boolean;
};

export type EnvRow = SecrecyEntry & {
  id: string;
  key: string;
};

export function rowForEnv(entry: EnvEntry): EnvRow {
  return {
    ...maskedFromServer({
      isSecret: entry.isSecret,
      value: entry.value,
      hasValue: entry.hasValue,
    }),
    id: entry.key,
    key: entry.key,
  };
}

let blankRowSeq = 0;

function blankRow(key = ""): EnvRow {
  blankRowSeq += 1;
  return {
    id: `new-${Date.now().toString(36)}-${blankRowSeq}`,
    key,
    value: "",
    secrecy: "plain",
    hadValue: false,
    dirty: true,
  };
}

function envKeyOf(e: Pick<EnvRow, "key">): string {
  return e.key;
}

export default function StackEnvEditor({
  envVars,
  stackName,
  detectedEnvVars = [],
  changed = [],
}: {
  envVars: EnvEntry[];
  stackName: string;
  detectedEnvVars?: string[];
  changed?: string[];
}) {
  const serverValues = useMemo(() => envVars.map(rowForEnv), [envVars]);
  const { entries, setEntries, update, touch, saveMutation, handleSave } =
    useMaskedListEditor<EnvRow, StackEnvPayload>({
      init: () => envVars.map(rowForEnv),
      syncValues: serverValues,
      keyOf: envKeyOf,
      toPayload: (rows) =>
        rows.map((entry) => ({
          key: entry.key,
          value: valueForSave(entry),
          isSecret: wireIsSecret(entry),
        })),
      save: stackEnvSave(stackName),
      fold: markMixedSaved,
    });

  const serverByKey = useMemo(
    () => new Map(serverValues.map((e) => [e.key, e])),
    [serverValues]
  );

  const missingVars = detectedEnvVars.filter(
    (name) => !entries.some((e) => e.key === name)
  );

  function addEnvVar() {
    setEntries((prev) => [...prev, blankRow()]);
  }

  function addDetectedVar(name: string) {
    setEntries((prev) => [...prev, blankRow(name)]);
  }

  function addAllMissing() {
    setEntries((prev) => [
      ...prev,
      ...missingVars.map((name) => blankRow(name)),
    ]);
  }

  function removeEnvVar(index: number) {
    setEntries((prev) => prev.filter((_, i) => i !== index));
  }

  function undoRow(index: number) {
    const entry = entries[index];
    if (!entry) return;
    if (chromeIsSecret(entry)) {
      update(index, undoSecretEntry(entry));
      return;
    }
    const server = serverByKey.get(entry.key);
    if (!server) {
      removeEnvVar(index);
      return;
    }
    update(index, undoPlainEntry(entry, server.value));
  }

  return (
    <form onSubmit={handleSave} className="pb-2">
      <div className="space-y-2">
        {entries.map((entry, i) => {
          const isDetected = detectedEnvVars.includes(entry.key);
          return (
            <div
              key={entry.id}
              className="flex flex-wrap items-center gap-2"
            >
              <input
                value={entry.key}
                onChange={(e) =>
                  update(i, { key: e.target.value, dirty: true })
                }
                placeholder="KEY"
                aria-label={`Variable ${i + 1} key`}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full min-w-0 font-mono text-xs lg:w-48"
              />
              <div className="min-w-0 basis-full lg:flex-[1_1_14rem]">
                <ConfigValueField
                  entry={entry}
                  label={`Value for ${entry.key || `variable ${i + 1}`}`}
                  multiline
                  inputClassName="w-full font-mono text-xs"
                  placeholder="value"
                  editPlaceholder="value"
                  onInput={(value) => touch(i, value)}
                  onUndo={() => undoRow(i)}
                  onClear={() => update(i, clearSecretEntry(entry))}
                />
              </div>
              {isDetected && (
                <span className="bg-accent/15 text-accent rounded px-1.5 py-0.5 text-[10px] font-medium">
                  detected
                </span>
              )}
              <SecretBadge entry={entry} />
              <label
                className="text-text-muted flex items-center gap-1 text-xs"
                title={
                  entry.secrecy === "demote-pending"
                    ? "Demote pending — saving flips this row to plain. Re-check to cancel."
                    : "Masks the value in the UI and hides it from API responses. The actual value is still stored and passed to Docker on deploy."
                }
              >
                <input
                  type="checkbox"
                  checked={wireIsSecret(entry)}
                  onChange={(e) =>
                    update(i, setRowSecret(entry, e.target.checked))
                  }
                  className="rounded"
                />
                Secret
              </label>
              <button
                type="button"
                onClick={() => removeEnvVar(i)}
                className="text-text-muted hover:text-danger ml-auto p-1"
                aria-label={`Remove variable ${entry.key || i + 1}`}
                title="Remove variable"
              >
                <Icon>
                  <path d="M4 4l8 8M12 4l-8 8" />
                </Icon>
              </button>
              {changed.includes(entry.key) && (
                <p className="text-text-secondary basis-full text-xs">
                  Changed since the last deploy
                </p>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-4 flex gap-2">
        <Button
          variant="secondary"
          size="sm"
          type="button"
          onClick={addEnvVar}
        >
          Add Variable
        </Button>
        <Button
          variant="primary"
          size="sm"
          type="submit"
          disabled={saveMutation.isPending}
        >
          <StableLabel
            active={saveMutation.isPending}
            idle="Save"
            alternate="Saving..."
          />
        </Button>
      </div>

      {detectedEnvVars.length > 0 && (
        <div className="bg-surface-1 border-border mt-4 rounded-xl border px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-text-secondary shrink-0 text-xs font-medium tracking-wider uppercase">
              Detected
            </span>
            <div className="flex min-w-0 flex-[1_1_14rem] flex-wrap items-center gap-1.5 wrap-anywhere">
              {detectedEnvVars.map((name) => {
                const isMissing = missingVars.includes(name);
                return isMissing ? (
                  <button
                    key={name}
                    type="button"
                    onClick={() => addDetectedVar(name)}
                    className="border-warning/40 text-warning hover:bg-warning/10 rounded border px-2 py-0.5 font-mono text-xs"
                  >
                    + {name}
                  </button>
                ) : (
                  <span
                    key={name}
                    className="text-success/60 bg-surface-3 rounded px-2 py-0.5 font-mono text-xs"
                  >
                    {name}
                  </span>
                );
              })}
            </div>
            {missingVars.length > 0 && (
              <div className="ml-auto shrink-0">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={addAllMissing}
                >
                  Add All Missing
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      <MutationNotice
        mutation={saveMutation}
        errorFallback="Save failed"
      />
    </form>
  );
}
