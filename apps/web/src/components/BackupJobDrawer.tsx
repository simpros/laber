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
  useSaveBackupJob,
  type BackupJobPayload,
} from "@/lib/queries/backups";

type StackOption = { id: string; name: string };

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
    const current = source[field.name];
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
    if (value !== undefined) config[field.name] = value;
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
  const [destinationId, setDestinationId] = useState(() => {
    const id = job?.destinationId ?? "";
    return id === builtinLocalId ? "" : id;
  });
  const [enabled, setEnabled] = useState(job?.enabled ?? true);

  const saveMutation = useSaveBackupJob(job?.id ?? null);
  const recipe = recipes.find((item) => item.kind === recipeKind);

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

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!recipe || saveMutation.isPending) return;
    const payload: BackupJobPayload = {
      name,
      stackId: stackId || null,
      destinationId: destinationId || null,
      enabled,
      recipe: recipe.kind,
      config: serializeRecipeConfig(recipe, configValues),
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
              <div className="space-y-1">
                <label
                  htmlFor="backup-job-destination"
                  className="text-text-secondary text-xs"
                >
                  Destination
                </label>
                <select
                  id="backup-job-destination"
                  value={destinationId}
                  onChange={(event) =>
                    setDestinationId(event.target.value)
                  }
                  className="w-full text-sm"
                >
                  <option value="">Local (built-in)</option>
                  {destinations
                    .filter(
                      (destination) => destination.id !== builtinLocalId
                    )
                    .map((destination) => (
                      <option key={destination.id} value={destination.id}>
                        {destination.name}
                      </option>
                    ))}
                </select>
              </div>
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
              disabled={!recipe || saveMutation.isPending}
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
