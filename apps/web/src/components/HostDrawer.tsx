import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type FormEvent,
  type InputHTMLAttributes,
} from "react";
import type { HostWire } from "@laber/api-client";
import { Button, Icon } from "@laber/ui";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";
import { useSaveHost } from "@/lib/queries/hosts";

const DEFAULT_PORT = "22";
const DEFAULT_REMOTE_ROOT = "/opt/laber";

function Field({
  id,
  label,
  onValueChange,
  ...input
}: {
  id: string;
  label: string;
  onValueChange: (value: string) => void;
} & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-text-secondary text-xs">
        {label}
      </label>
      <input
        id={id}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className="w-full font-mono text-sm"
        onChange={(event) => onValueChange(event.target.value)}
        {...input}
      />
    </div>
  );
}

export default function HostDrawer({
  host,
  onClose,
}: {
  host: HostWire | null;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [name, setName] = useState(host?.name ?? "");
  const [sshHost, setSshHost] = useState(host?.sshHost ?? "");
  const [sshPort, setSshPort] = useState(
    host ? String(host.sshPort) : DEFAULT_PORT
  );
  const [sshUser, setSshUser] = useState(host?.sshUser ?? "");
  const [remoteRoot, setRemoteRoot] = useState(
    host?.remoteRoot ?? DEFAULT_REMOTE_ROOT
  );
  const [privateKey, setPrivateKey] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const saveMutation = useSaveHost(host?.id ?? null);
  const hasStoredKey = host?.hasPrivateKey ?? false;

  // Stay open while saving, or a rejected save would fail silently.
  function requestClose() {
    if (!saveMutation.isPending) onClose();
  }
  const onEscape = useEffectEvent(requestClose);

  useEffect(() => {
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onEscape();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveMutation.isPending) return;
    saveMutation.mutate(
      {
        name: name.trim(),
        sshHost: sshHost.trim(),
        sshPort: Number(sshPort),
        sshUser: sshUser.trim(),
        remoteRoot: remoteRoot.trim() || DEFAULT_REMOTE_ROOT,
        ...(removeKey
          ? { sshPrivateKey: "" }
          : privateKey.trim() !== "" && { sshPrivateKey: privateKey }),
      },
      { onSuccess: onClose }
    );
  }

  return (
    <>
      <button
        type="button"
        className="drawer-backdrop fixed inset-0 z-40 bg-black/40"
        aria-label="Close host editor"
        tabIndex={-1}
        onClick={requestClose}
      />
      <div
        ref={panelRef}
        id="host-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-drawer-title"
        tabIndex={-1}
        className="drawer safe-area bg-surface-1 border-border fixed top-0 right-0 z-50 flex h-dvh w-full max-w-md flex-col border-l shadow-2xl outline-none sm:w-[420px]"
      >
        <div className="border-border flex items-center justify-between border-b px-5 py-4">
          <h2 id="host-drawer-title" className="text-sm font-semibold">
            {host ? "Edit host" : "Add host"}
          </h2>
          <button
            type="button"
            onClick={requestClose}
            disabled={saveMutation.isPending}
            className="text-text-muted hover:bg-surface-2 hover:text-text-primary rounded-md p-1.5 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50"
            aria-label="Close host editor"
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
            <Field
              id="host-name"
              label="Name"
              name="name"
              required
              placeholder="media-server"
              value={name}
              onValueChange={setName}
            />
            <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
              <Field
                id="host-ssh-host"
                label="SSH host"
                name="sshHost"
                required
                placeholder="192.168.1.20"
                value={sshHost}
                onValueChange={setSshHost}
              />
              <Field
                id="host-ssh-port"
                label="Port"
                name="sshPort"
                type="number"
                inputMode="numeric"
                required
                value={sshPort}
                onValueChange={setSshPort}
              />
            </div>
            <Field
              id="host-ssh-user"
              label="User"
              name="sshUser"
              required
              placeholder="deploy"
              value={sshUser}
              onValueChange={setSshUser}
            />
            <div className="space-y-1">
              <label
                htmlFor="host-private-key"
                className="text-text-secondary text-xs"
              >
                SSH private key
              </label>
              <textarea
                id="host-private-key"
                name="sshPrivateKey"
                rows={5}
                value={privateKey}
                disabled={removeKey}
                onChange={(event) => setPrivateKey(event.target.value)}
                placeholder={
                  hasStoredKey
                    ? "Configured, leave blank to keep"
                    : "-----BEGIN OPENSSH PRIVATE KEY-----"
                }
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full font-mono text-xs disabled:opacity-50"
              />
              {hasStoredKey && (
                <label
                  htmlFor="host-remove-key"
                  className="text-text-secondary flex items-center gap-2 text-xs"
                >
                  <input
                    id="host-remove-key"
                    type="checkbox"
                    checked={removeKey}
                    onChange={(event) =>
                      setRemoveKey(event.target.checked)
                    }
                  />
                  Remove the stored key
                </label>
              )}
            </div>
            <Field
              id="host-remote-root"
              label="Remote root"
              name="remoteRoot"
              placeholder={DEFAULT_REMOTE_ROOT}
              value={remoteRoot}
              onValueChange={setRemoteRoot}
            />
            <div className="text-text-muted border-border space-y-1 border-t pt-4 text-xs">
              <p>The host needs:</p>
              <ul className="list-disc space-y-1 pl-4">
                <li>SSH key authentication for this user</li>
                <li>
                  <code>docker</code> and <code>docker compose</code>{" "}
                  usable by this user without <code>sudo</code>
                </li>
                <li>A remote root this user can write to</li>
              </ul>
            </div>
          </div>

          {/* Outside the scroll area so an API error is always in view. */}
          <div role="alert" className="px-5 not-empty:pb-4">
            <MutationNotice
              mutation={saveMutation}
              errorFallback="Failed to save host"
            />
          </div>

          <div className="border-border flex justify-end gap-2 border-t px-5 py-4">
            <Button
              type="button"
              onClick={onClose}
              disabled={saveMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={saveMutation.isPending}
            >
              <StableLabel
                active={saveMutation.isPending}
                idle={host ? "Save changes" : "Add host"}
                alternate="Saving..."
              />
            </Button>
          </div>
        </form>
      </div>
    </>
  );
}
