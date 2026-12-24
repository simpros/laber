import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Alert, Button, Icon } from "@laber/ui";
import ConfirmDialog from "@/components/ConfirmDialog";
import StableLabel from "@/components/StableLabel";
import { toErrorMessage } from "@/lib/queries/actions";
import {
  useCoreDynamicFile,
  useDeleteCoreDynamicFile,
  useSaveCoreDynamicFile,
} from "@/lib/queries/core";

const PLACEHOLDER = `http:
  middlewares:
    secure-headers:
      headers:
        stsSeconds: 31536000`;

const BODY_CLASS = "flex min-h-0 flex-1 flex-col gap-4 px-5 py-5";

function newNameProblem(name: string, existing: string[]): string | null {
  // URL parsing collapses "." and ".." segments, so those names would never
  // reach the server's own check.
  if (!/\.ya?ml$/.test(name)) return "File name must end in .yml or .yaml";
  // PUT replaces, so creating must not silently overwrite a listed file.
  if (existing.includes(name)) return `"${name}" already exists`;
  return null;
}

function EditorForm({
  name,
  initialContent,
  existingNames,
  confirming,
  setConfirming,
  onClose,
}: {
  name: string | null;
  initialContent: string;
  existingNames: string[];
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  onClose: () => void;
}) {
  const [newName, setNewName] = useState("");
  const [content, setContent] = useState(initialContent);
  const [nameError, setNameError] = useState<string | null>(null);
  const saveMutation = useSaveCoreDynamicFile();
  const deleteMutation = useDeleteCoreDynamicFile();
  const busy = saveMutation.isPending || deleteMutation.isPending;
  const cancelConfirm = useCallback(
    () => setConfirming(false),
    [setConfirming]
  );

  const failure = saveMutation.error ?? deleteMutation.error;
  const error =
    nameError ??
    (failure ? toErrorMessage(failure, "Request failed") : null);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const target = name ?? newName.trim();
    const problem =
      name === null ? newNameProblem(target, existingNames) : null;
    setNameError(problem);
    deleteMutation.reset();
    if (problem) {
      saveMutation.reset();
      return;
    }
    saveMutation.mutate(
      { name: target, content },
      { onSuccess: () => onClose() }
    );
  }

  function handleDelete() {
    if (name === null) return;
    saveMutation.reset();
    deleteMutation.mutate(name, {
      onSuccess: () => onClose(),
      onSettled: () => setConfirming(false),
    });
  }

  return (
    <>
      <form
        onSubmit={handleSubmit}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className={BODY_CLASS}>
          {name === null && (
            <div className="space-y-1">
              <label
                htmlFor="core-dynamic-name"
                className="text-text-secondary text-xs"
              >
                File name
              </label>
              <input
                id="core-dynamic-name"
                name="name"
                required
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="middlewares.yml"
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                className="w-full font-mono text-sm"
              />
            </div>
          )}
          <div className="flex min-h-0 flex-1 flex-col gap-1">
            <label
              htmlFor="core-dynamic-content"
              className="text-text-secondary text-xs"
            >
              YAML
            </label>
            <textarea
              id="core-dynamic-content"
              name="content"
              value={content}
              onChange={(event) => setContent(event.target.value)}
              placeholder={PLACEHOLDER}
              wrap="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="min-h-0 w-full flex-1 resize-none overscroll-contain font-mono text-xs leading-relaxed"
            />
          </div>
          {error && (
            <div role="alert" className="max-h-[40%] overflow-auto">
              <Alert variant="error" mono className="wrap-anywhere">
                {error}
              </Alert>
            </div>
          )}
          <p className="text-text-muted text-xs">
            Traefik picks up saved changes without a restart.
          </p>
        </div>

        <div className="border-border flex items-center gap-2 border-t px-5 py-4">
          {name !== null && (
            <Button
              type="button"
              variant="danger"
              disabled={busy}
              onClick={() => setConfirming(true)}
            >
              Delete
            </Button>
          )}
          <Button
            type="button"
            className="ml-auto"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            <StableLabel
              active={saveMutation.isPending}
              idle="Save"
              alternate="Saving..."
            />
          </Button>
        </div>
      </form>
      {confirming && name !== null && (
        <ConfirmDialog
          title="Delete configuration file?"
          message={`“${name}” will be deleted. Traefik drops its routers, middlewares and TLS options immediately.`}
          confirmLabel="Delete file"
          pendingLabel="Deleting..."
          pending={deleteMutation.isPending}
          onConfirm={handleDelete}
          onCancel={cancelConfirm}
        />
      )}
    </>
  );
}

function ExistingFileEditor({
  name,
  ...rest
}: Omit<Parameters<typeof EditorForm>[0], "name" | "initialContent"> & {
  name: string;
}) {
  const query = useCoreDynamicFile(name);
  // A quick reopen can still see the previous content in the cache.
  if (query.data && query.isSuccess && query.isFetchedAfterMount) {
    return (
      <EditorForm
        name={name}
        initialContent={query.data.content}
        {...rest}
      />
    );
  }
  return (
    <div className={BODY_CLASS}>
      {query.isError ? (
        <div role="alert">
          <Alert variant="error" className="wrap-anywhere">
            {toErrorMessage(query.error, "Failed to load file")}
          </Alert>
        </div>
      ) : (
        <div
          role="status"
          aria-label="Loading file"
          className="skeleton flex-1"
        />
      )}
    </div>
  );
}

export default function CoreDynamicDrawer({
  name,
  existingNames,
  onClose,
}: {
  name: string | null;
  existingNames: string[];
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);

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
    // Escape belongs to the confirm dialog while it is open.
    if (confirming) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirming, onClose]);

  const shared = { existingNames, confirming, setConfirming, onClose };

  return (
    <>
      <button
        type="button"
        className="drawer-backdrop fixed inset-0 z-40 bg-black/40"
        aria-label="Close file editor"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={panelRef}
        id="core-dynamic-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="core-dynamic-drawer-title"
        tabIndex={-1}
        className="drawer safe-area bg-surface-1 border-border fixed top-0 right-0 z-50 flex h-dvh w-full flex-col border-l shadow-2xl outline-none sm:max-w-2xl"
      >
        <div className="border-border flex items-center justify-between gap-3 border-b px-5 py-4">
          <h2
            id="core-dynamic-drawer-title"
            className="min-w-0 text-sm font-semibold wrap-anywhere"
          >
            {name === null ? (
              "New configuration file"
            ) : (
              <span className="font-mono">{name}</span>
            )}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-text-muted hover:bg-surface-2 hover:text-text-primary rounded-md p-1.5 active:scale-[0.96]"
            aria-label="Close file editor"
          >
            <Icon>
              <path d="M4 4l8 8M12 4l-8 8" />
            </Icon>
          </button>
        </div>
        {name === null ? (
          <EditorForm name={null} initialContent="" {...shared} />
        ) : (
          <ExistingFileEditor name={name} {...shared} />
        )}
      </div>
    </>
  );
}
