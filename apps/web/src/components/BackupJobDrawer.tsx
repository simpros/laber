import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  BackupDestinationWire,
  BackupJobWire,
  RecipeFieldMeta,
  RecipeMeta,
} from "@laber/api-client";
import { Button, Icon } from "@laber/ui";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";
import {
  useBackupSchedulePreview,
  useSaveBackupJob,
  type BackupJobPayload,
} from "@/lib/queries/backups";
import { useStackDetail } from "@/lib/queries/stacks";
import { formatCronNextRun } from "@/lib/cron";

type StackOption = { id: string; name: string };

export type RecipePreset = {
  id: string;
  label: string;
  recipe: string;
  config: Record<string, unknown>;
};

function presetContainer(
  stackName: string,
  service: { name: string; containerName?: string },
  containers: Array<{ name: string; image: string }>,
  imageNeedle: string
): string {
  const live = containers.find((container) =>
    container.image.toLowerCase().includes(imageNeedle)
  );
  if (live) return live.name;
  if (service.containerName) return service.containerName;
  return `${stackName}-${service.name}-1`;
}

export function buildRecipePresets(input: {
  stackName: string;
  services: Array<{ name: string; image: string; containerName?: string }>;
  containers: Array<{ name: string; image: string }>;
}): RecipePreset[] {
  const presets: RecipePreset[] = [];
  for (const service of input.services) {
    const image = service.image.toLowerCase();
    if (
      (image.includes("paperless-ngx") || image.includes("paperless")) &&
      !presets.some((preset) => preset.id === "paperless")
    ) {
      const container = presetContainer(
        input.stackName,
        service,
        input.containers,
        "paperless"
      );
      presets.push({
        id: "paperless",
        label: "Paperless",
        recipe: "exec-export",
        config: {
          container,
          user: "paperless",
          argv: [
            "/usr/src/paperless/src/manage.py",
            "document_exporter",
            "/tmp/export",
          ],
          outputPaths: ["/tmp/export"],
          requirePaths: ["/tmp/export/manifest.json"],
          createOutputPaths: true,
        },
      });
    } else if (
      image.includes("grafana/grafana") &&
      !presets.some((preset) => preset.id === "grafana")
    ) {
      const container = presetContainer(
        input.stackName,
        service,
        input.containers,
        "grafana"
      );
      presets.push({
        id: "grafana",
        label: "Grafana",
        recipe: "container-files",
        config: {
          container,
          paths: ["/var/lib/grafana", "/etc/grafana"],
          stop: [container],
        },
      });
    } else if (
      image.includes("influxdb") &&
      !presets.some((preset) => preset.id === "influxdb")
    ) {
      const container = presetContainer(
        input.stackName,
        service,
        input.containers,
        "influxdb"
      );
      presets.push({
        id: "influxdb",
        label: "InfluxDB",
        recipe: "exec-export",
        config: {
          container,
          argv: ["influx", "backup", "/tmp/influx-backup"],
          outputPaths: ["/tmp/influx-backup"],
          createOutputPaths: true,
        },
      });
    }
  }
  return presets;
}

export function parseRetentionValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export function retentionReadout(
  keepCount: number | null,
  keepDays: number | null
): string {
  if (keepCount === null && keepDays === null) {
    return "No retention limit configured — archives are kept until removed manually.";
  }
  if (keepCount !== null && keepDays !== null) {
    return `Keeps the last ${keepCount} run${keepCount === 1 ? "" : "s"} and archives up to ${keepDays} day${keepDays === 1 ? "" : "s"} old; older archives are deleted after each successful run.`;
  }
  if (keepCount !== null) {
    return `Keeps the last ${keepCount} run${keepCount === 1 ? "" : "s"}; older archives are deleted after each successful run.`;
  }
  return `Keeps archives up to ${keepDays} day${keepDays === 1 ? "" : "s"} old; older archives are deleted after each successful run.`;
}

function readFieldValue(
  source: Record<string, unknown>,
  name: string
): unknown {
  let current: unknown = source;
  for (const part of name.split(".")) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function writeFieldValue(
  target: Record<string, unknown>,
  name: string,
  value: unknown
): void {
  const parts = name.split(".");
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      const created: Record<string, unknown> = {};
      current[part] = created;
      current = created;
    } else {
      current = next as Record<string, unknown>;
    }
  }
  current[parts[parts.length - 1]!] = value;
}

function initialConfig(
  recipe: RecipeMeta | undefined,
  config: unknown
): Record<string, string> {
  const values: Record<string, string> = {};
  if (!recipe) return values;
  const source =
    typeof config === "object" && config !== null && !Array.isArray(config)
      ? (config as Record<string, unknown>)
      : {};
  for (const field of recipe.fields) {
    const current = readFieldValue(source, field.name);
    if (field.kind === "string-list") {
      if (Array.isArray(current)) {
        values[field.name] = current
          .filter((item): item is string => typeof item === "string")
          .join("\n");
      } else if (Array.isArray(field.defaultValue)) {
        values[field.name] = field.defaultValue.join("\n");
      } else {
        values[field.name] = "";
      }
    } else if (field.kind === "boolean") {
      if (typeof current === "boolean") {
        values[field.name] = current ? "true" : "false";
      } else if (typeof field.defaultValue === "boolean") {
        values[field.name] = field.defaultValue ? "true" : "false";
      } else {
        values[field.name] = "false";
      }
    } else if (typeof current === "string") {
      values[field.name] = current;
    } else if (typeof field.defaultValue === "string") {
      values[field.name] = field.defaultValue;
    } else {
      values[field.name] = "";
    }
  }
  return values;
}

function fieldValueToConfig(
  field: RecipeFieldMeta,
  raw: string
): unknown | undefined {
  if (field.kind === "string-list") {
    const items = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    if (!field.required && items.length === 0) return undefined;
    return items;
  }
  if (field.kind === "boolean") {
    return raw === "true";
  }
  const value = raw.trim();
  if (!field.required && value === "") return undefined;
  return value;
}

export function serializeRecipeConfig(
  recipe: RecipeMeta,
  values: Record<string, string>
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const field of recipe.fields) {
    const value = fieldValueToConfig(field, values[field.name] ?? "");
    if (value !== undefined) writeFieldValue(config, field.name, value);
  }
  return config;
}

export default function BackupJobDrawer({
  job,
  recipes,
  destinations,
  stacks,
  onClose,
  onSaved,
}: {
  job: BackupJobWire | null;
  recipes: RecipeMeta[];
  destinations: BackupDestinationWire[];
  stacks: StackOption[];
  onClose: () => void;
  onSaved: (job: BackupJobWire) => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const builtinLocalId = destinations.find(
    (destination) => destination.name === "local"
  )?.id;
  const initialRecipeKind = job?.recipe ?? recipes[0]?.kind ?? "";
  const [name, setName] = useState(job?.name ?? "");
  const [stackId, setStackId] = useState(job?.stackId ?? "");
  const [recipeKind, setRecipeKind] = useState(initialRecipeKind);
  const [configValues, setConfigValues] = useState<Record<string, string>>(
    () =>
      initialConfig(
        recipes.find((recipe) => recipe.kind === initialRecipeKind),
        job?.config
      )
  );
  const [destinationIds, setDestinationIds] = useState<string[]>(() =>
    (job?.destinationIds ?? []).filter((id) => id !== builtinLocalId)
  );
  const [enabled, setEnabled] = useState(job?.enabled ?? true);
  const [schedule, setSchedule] = useState(job?.schedule ?? "");
  const [backupBeforeDeploy, setBackupBeforeDeploy] = useState(
    job?.backupBeforeDeploy ?? false
  );
  const [backupContinueOnFailure, setBackupContinueOnFailure] = useState(
    job?.backupContinueOnFailure ?? false
  );
  const [keepCount, setKeepCount] = useState(
    job?.keepCount !== null && job?.keepCount !== undefined
      ? String(job.keepCount)
      : ""
  );
  const [keepDays, setKeepDays] = useState(
    job?.keepDays !== null && job?.keepDays !== undefined
      ? String(job.keepDays)
      : ""
  );

  const selectedStack = stacks.find((stack) => stack.id === stackId);
  const stackDetailQuery = useStackDetail(selectedStack?.name ?? "");
  const presets = stackDetailQuery.data
    ? buildRecipePresets({
        stackName: selectedStack?.name ?? "",
        services: stackDetailQuery.data.services,
        containers: stackDetailQuery.data.containers,
      })
    : [];

  const saveMutation = useSaveBackupJob(job?.id ?? null);
  const recipe = recipes.find((item) => item.kind === recipeKind);
  const scheduleTrimmed = schedule.trim();
  const schedulePreviewQuery = useBackupSchedulePreview(scheduleTrimmed);
  const schedulePreview =
    scheduleTrimmed !== "" &&
    schedulePreviewQuery.data?.expression === scheduleTrimmed
      ? schedulePreviewQuery.data
      : null;
  const scheduleChecking =
    scheduleTrimmed !== "" &&
    schedulePreview === null &&
    !schedulePreviewQuery.isError;
  const scheduleError =
    scheduleTrimmed === ""
      ? null
      : schedulePreview
        ? schedulePreview.valid
          ? null
          : (schedulePreview.error ?? "Invalid schedule")
        : schedulePreviewQuery.isError
          ? schedulePreviewQuery.error instanceof Error
            ? schedulePreviewQuery.error.message
            : "Could not check schedule"
          : null;
  const nextRun = schedulePreview?.valid ? schedulePreview.nextRun : null;

  useEffect(() => {
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, [onClose]);

  function changeRecipe(nextKind: string) {
    setRecipeKind(nextKind);
    const nextRecipe = recipes.find((item) => item.kind === nextKind);
    setConfigValues(
      initialConfig(
        nextRecipe,
        nextKind === job?.recipe ? job?.config : undefined
      )
    );
  }

  function setConfigValue(fieldName: string, value: string) {
    setConfigValues((prev) => ({ ...prev, [fieldName]: value }));
  }

  function applyPreset(preset: RecipePreset) {
    const presetRecipe = recipes.find(
      (item) => item.kind === preset.recipe
    );
    if (!presetRecipe) return;
    setRecipeKind(preset.recipe);
    setConfigValues(initialConfig(presetRecipe, preset.config));
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !recipe ||
      scheduleError !== null ||
      scheduleChecking ||
      saveMutation.isPending
    ) {
      return;
    }
    const payload: BackupJobPayload = {
      name,
      stackId: stackId || null,
      destinationIds,
      enabled,
      schedule: scheduleTrimmed === "" ? null : scheduleTrimmed,
      recipe: recipe.kind,
      config: serializeRecipeConfig(recipe, configValues),
      keepCount: parseRetentionValue(keepCount),
      keepDays: parseRetentionValue(keepDays),
      backupBeforeDeploy,
      backupContinueOnFailure,
    };
    saveMutation.mutate(payload, {
      onSuccess: (saved) => onSaved(saved),
    });
  }

  return (
    <>
      <button
        type="button"
        className="drawer-backdrop fixed inset-0 z-40 bg-black/40"
        aria-label="Close job editor"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={panelRef}
        id="backup-job-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="backup-job-drawer-title"
        tabIndex={-1}
        className="drawer safe-area bg-surface-1 border-border fixed top-0 right-0 z-50 flex h-dvh w-full max-w-md flex-col border-l shadow-2xl outline-none sm:w-[420px]"
      >
        <div className="border-border flex items-center justify-between border-b px-5 py-4">
          <h2
            id="backup-job-drawer-title"
            className="text-sm font-semibold"
          >
            {job ? "Edit backup job" : "New backup job"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-text-muted hover:bg-surface-2 hover:text-text-primary rounded-md p-1.5 active:scale-[0.96]"
            aria-label="Close job editor"
          >
            <Icon>
              <path d="M4 4l8 8M12 4l-8 8" />
            </Icon>
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-5">
            <div className="space-y-1">
              <label
                htmlFor="backup-job-name"
                className="text-text-secondary text-xs"
              >
                Name
              </label>
              <input
                id="backup-job-name"
                name="name"
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="nightly-documents"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full font-mono text-sm"
              />
              <p className="text-text-muted text-[11px]">
                Also used as the storage folder name under the backup
                destination.
              </p>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="backup-job-stack"
                className="text-text-secondary text-xs"
              >
                Stack
              </label>
              <select
                id="backup-job-stack"
                value={stackId}
                onChange={(event) => setStackId(event.target.value)}
                className="w-full text-sm"
              >
                <option value="">Laber core (no stack)</option>
                {stacks.map((stack) => (
                  <option key={stack.id} value={stack.id}>
                    {stack.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="backup-job-recipe"
                className="text-text-secondary text-xs"
              >
                Recipe
              </label>
              <select
                id="backup-job-recipe"
                value={recipeKind}
                onChange={(event) => changeRecipe(event.target.value)}
                className="w-full text-sm"
              >
                {recipes.map((item) => (
                  <option key={item.kind} value={item.kind}>
                    {item.label}
                  </option>
                ))}
              </select>
              {recipe && (
                <p className="text-text-muted text-[11px]">
                  {recipe.description}
                </p>
              )}
              {presets.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <p className="text-text-muted text-[11px]">
                    Suggested from this stack&apos;s images
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {presets.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset)}
                        className="border-border bg-surface-2 hover:bg-surface-3 text-text-primary rounded-md border px-2 py-1 text-xs font-medium active:scale-[0.97]"
                      >
                        Use {preset.label} preset
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="border-border space-y-4 border-t pt-4">
              <h3 className="text-text-secondary text-xs font-medium">
                Recipe configuration
              </h3>
              {recipe && recipe.fields.length === 0 && (
                <p className="text-text-muted text-xs">
                  This recipe has no configuration fields.
                </p>
              )}
              {recipe?.fields.map((field) => (
                <div key={field.name} className="space-y-1">
                  <label
                    htmlFor={`backup-config-${field.name}`}
                    className="text-text-secondary flex flex-wrap items-center gap-1.5 text-xs"
                  >
                    {field.label}
                    {field.required && (
                      <span className="text-text-muted">(required)</span>
                    )}
                  </label>
                  {field.kind === "string-list" ? (
                    <textarea
                      id={`backup-config-${field.name}`}
                      name={field.name}
                      rows={3}
                      value={configValues[field.name] ?? ""}
                      onChange={(event) =>
                        setConfigValue(field.name, event.target.value)
                      }
                      placeholder={field.placeholder}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      className="w-full font-mono text-xs"
                    />
                  ) : field.kind === "boolean" ? (
                    <label
                      htmlFor={`backup-config-${field.name}`}
                      className="text-text-secondary flex items-center gap-2 text-xs"
                    >
                      <input
                        id={`backup-config-${field.name}`}
                        name={field.name}
                        type="checkbox"
                        checked={configValues[field.name] === "true"}
                        onChange={(event) =>
                          setConfigValue(
                            field.name,
                            event.target.checked ? "true" : "false"
                          )
                        }
                      />
                      {field.label}
                    </label>
                  ) : (
                    <input
                      id={`backup-config-${field.name}`}
                      name={field.name}
                      type="text"
                      value={configValues[field.name] ?? ""}
                      onChange={(event) =>
                        setConfigValue(field.name, event.target.value)
                      }
                      placeholder={field.placeholder}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      className="w-full font-mono text-xs"
                    />
                  )}
                  {field.help && (
                    <p className="text-text-muted text-[11px]">
                      {field.help}
                    </p>
                  )}
                </div>
              ))}
            </div>

            <div className="border-border space-y-4 border-t pt-4">
              <fieldset className="space-y-2">
                <legend className="text-text-secondary text-xs">
                  Destinations
                </legend>
                <p className="text-text-muted text-[11px]">
                  Fan out archives to every selected destination. When none
                  is selected, the built-in local destination is used.
                </p>
                <div className="space-y-1.5">
                  {destinations.length === 0 && (
                    <p className="text-text-muted text-xs">
                      Loading destinations...
                    </p>
                  )}
                  {destinations.map((destination) => {
                    const id = `backup-job-destination-${destination.id}`;
                    const checked = destinationIds.includes(
                      destination.id
                    );
                    return (
                      <label
                        key={destination.id}
                        htmlFor={id}
                        className="text-text-secondary flex items-center gap-2 text-xs"
                      >
                        <input
                          id={id}
                          type="checkbox"
                          aria-label={destination.name}
                          checked={checked}
                          onChange={(event) => {
                            setDestinationIds((prev) =>
                              event.target.checked
                                ? [...new Set([...prev, destination.id])]
                                : prev.filter(
                                    (item) => item !== destination.id
                                  )
                            );
                          }}
                        />
                        <span className="wrap-anywhere">
                          {destination.name}
                          <span className="text-text-muted">
                            {destination.kind === "s3"
                              ? " · S3"
                              : " · Local"}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
                {destinationIds.length === 0 && (
                  <p className="text-text-muted text-[11px]">
                    No destination selected — using{" "}
                    {destinations.find(
                      (destination) => destination.id === builtinLocalId
                    )?.name ?? "local"}{" "}
                    (built-in local).
                  </p>
                )}
              </fieldset>
              <label
                htmlFor="backup-job-enabled"
                className="text-text-secondary flex items-center gap-2 text-xs"
              >
                <input
                  id="backup-job-enabled"
                  type="checkbox"
                  checked={enabled}
                  onChange={(event) => setEnabled(event.target.checked)}
                />
                Enabled
              </label>
            </div>

            <div className="border-border space-y-3 border-t pt-4">
              <h3 className="text-text-secondary text-xs font-medium">
                Scheduling
              </h3>
              <div className="space-y-1">
                <label
                  htmlFor="backup-job-schedule"
                  className="text-text-secondary text-xs"
                >
                  Cron schedule
                </label>
                <input
                  id="backup-job-schedule"
                  name="schedule"
                  type="text"
                  value={schedule}
                  onChange={(event) => setSchedule(event.target.value)}
                  placeholder="0 3 * * *"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={scheduleError !== null}
                  aria-describedby="backup-job-schedule-help"
                  className={`w-full font-mono text-sm ${
                    scheduleError ? "border-danger" : ""
                  }`}
                />
                <p
                  id="backup-job-schedule-help"
                  className={`min-h-4 text-[11px] ${
                    scheduleError ? "text-danger" : "text-text-muted"
                  }`}
                >
                  {scheduleTrimmed === ""
                    ? "Leave empty to run only manually or before deploys."
                    : scheduleError
                      ? `Invalid schedule: ${scheduleError}`
                      : scheduleChecking
                        ? "Checking schedule..."
                        : nextRun
                          ? `Next run: ${formatCronNextRun(nextRun, schedulePreview!.timezone)}`
                          : "Valid schedule."}
                </p>
              </div>
            </div>

            <div className="border-border space-y-3 border-t pt-4">
              <h3 className="text-text-secondary text-xs font-medium">
                Pre-deploy
              </h3>
              <label
                htmlFor="backup-job-before-deploy"
                className="text-text-secondary flex items-center gap-2 text-xs"
              >
                <input
                  id="backup-job-before-deploy"
                  type="checkbox"
                  checked={backupBeforeDeploy}
                  onChange={(event) =>
                    setBackupBeforeDeploy(event.target.checked)
                  }
                />
                Back up before deploy
              </label>
              <p className="text-text-muted text-[11px]">
                Runs this job for the stack before compose replaces
                anything. If a recipe targets a container that does not
                exist yet (first deploy or recovery), the backup fails and
                blocks the deploy unless &quot;Continue deploy if backup
                fails&quot; is enabled.
              </p>
              <label
                htmlFor="backup-job-continue-on-failure"
                className="text-text-secondary flex items-center gap-2 text-xs"
              >
                <input
                  id="backup-job-continue-on-failure"
                  type="checkbox"
                  checked={backupContinueOnFailure}
                  onChange={(event) =>
                    setBackupContinueOnFailure(event.target.checked)
                  }
                />
                Continue deploy if backup fails
              </label>
            </div>

            <div className="border-border space-y-3 border-t pt-4">
              <h3 className="text-text-secondary text-xs font-medium">
                Retention
              </h3>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label
                    htmlFor="backup-job-keep-count"
                    className="text-text-secondary text-xs"
                  >
                    Keep last runs
                  </label>
                  <input
                    id="backup-job-keep-count"
                    name="keepCount"
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={keepCount}
                    onChange={(event) => setKeepCount(event.target.value)}
                    placeholder="Unlimited"
                    className="w-full text-sm tabular-nums"
                  />
                </div>
                <div className="space-y-1">
                  <label
                    htmlFor="backup-job-keep-days"
                    className="text-text-secondary text-xs"
                  >
                    Keep days
                  </label>
                  <input
                    id="backup-job-keep-days"
                    name="keepDays"
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={keepDays}
                    onChange={(event) => setKeepDays(event.target.value)}
                    placeholder="Unlimited"
                    className="w-full text-sm tabular-nums"
                  />
                </div>
              </div>
              <p className="text-text-muted text-[11px]">
                {retentionReadout(
                  parseRetentionValue(keepCount),
                  parseRetentionValue(keepDays)
                )}
              </p>
            </div>

            <MutationNotice
              mutation={saveMutation}
              errorFallback="Failed to save backup job"
            />
          </div>

          <div className="border-border flex justify-end gap-2 border-t px-5 py-4">
            <Button
              type="button"
              variant="secondary"
              onClick={onClose}
              disabled={saveMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={
                !recipe ||
                saveMutation.isPending ||
                scheduleError !== null ||
                scheduleChecking
              }
            >
              <StableLabel
                active={saveMutation.isPending}
                idle={job ? "Save changes" : "Create job"}
                alternate="Saving..."
              />
            </Button>
          </div>
        </form>
      </div>
    </>
  );
}
