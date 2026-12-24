import { useEffect, useRef, useState, type FormEvent } from "react";
import type { BackupDestinationWire } from "@laber/api-client";
import { Alert, Button, Icon } from "@laber/ui";
import MutationNotice from "@/components/MutationNotice";
import StableLabel from "@/components/StableLabel";
import {
  useSaveBackupDestination,
  useTestBackupDestination,
} from "@/lib/queries/backups";

function configRecord(config: unknown): Record<string, unknown> {
  return typeof config === "object" &&
    config !== null &&
    !Array.isArray(config)
    ? (config as Record<string, unknown>)
    : {};
}

function configString(
  config: Record<string, unknown>,
  key: string,
  fallback = ""
): string {
  const value = config[key];
  return typeof value === "string" ? value : fallback;
}

export default function BackupDestinationDrawer({
  destination,
  onClose,
  onSaved,
}: {
  destination: BackupDestinationWire | null;
  onClose: () => void;
  onSaved: (destination: BackupDestinationWire) => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const initialConfig = configRecord(destination?.config);
  const [name, setName] = useState(destination?.name ?? "");
  const [endpoint, setEndpoint] = useState(
    configString(initialConfig, "endpoint")
  );
  const [bucket, setBucket] = useState(
    configString(initialConfig, "bucket")
  );
  const [region, setRegion] = useState(
    configString(initialConfig, "region", "us-east-1")
  );
  const [prefix, setPrefix] = useState(
    configString(initialConfig, "prefix")
  );
  const [accessKeyId, setAccessKeyId] = useState(
    configString(initialConfig, "accessKeyId")
  );
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [sessionToken, setSessionToken] = useState("");
  const [pathStyle, setPathStyle] = useState(
    typeof initialConfig.pathStyle === "boolean"
      ? initialConfig.pathStyle
      : true
  );
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const saveMutation = useSaveBackupDestination(destination?.id ?? null);
  const testMutation = useTestBackupDestination();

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

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveMutation.isPending) return;
    const config: Record<string, unknown> = {
      endpoint: endpoint.trim(),
      bucket: bucket.trim(),
      region: region.trim() || "us-east-1",
      accessKeyId: accessKeyId.trim(),
      pathStyle,
    };
    if (prefix.trim() !== "") config.prefix = prefix.trim();
    if (secretAccessKey !== "") {
      config.secretAccessKey = secretAccessKey;
    }
    if (sessionToken !== "") config.sessionToken = sessionToken;
    if (destination === null && secretAccessKey === "") {
      setTestResult({
        ok: false,
        message: "Secret access key is required",
      });
      return;
    }
    saveMutation.mutate(
      { kind: "s3", name: name.trim(), config },
      {
        onSuccess: (saved) => onSaved(saved),
      }
    );
  }

  function handleTest() {
    if (!destination) return;
    setTestResult(null);
    testMutation.mutate(destination.id, {
      onSuccess: (result) => setTestResult(result),
    });
  }

  return (
    <>
      <button
        type="button"
        className="drawer-backdrop fixed inset-0 z-40 bg-black/40"
        aria-label="Close destination editor"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={panelRef}
        id="backup-destination-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="backup-destination-drawer-title"
        tabIndex={-1}
        className="drawer safe-area bg-surface-1 border-border fixed top-0 right-0 z-50 flex h-dvh w-full max-w-md flex-col border-l shadow-2xl outline-none sm:w-[420px]"
      >
        <div className="border-border flex items-center justify-between border-b px-5 py-4">
          <h2
            id="backup-destination-drawer-title"
            className="text-sm font-semibold"
          >
            {destination ? "Edit S3 destination" : "New S3 destination"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-text-muted hover:bg-surface-2 hover:text-text-primary rounded-md p-1.5 active:scale-[0.96]"
            aria-label="Close destination editor"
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
                htmlFor="backup-destination-name"
                className="text-text-secondary text-xs"
              >
                Name
              </label>
              <input
                id="backup-destination-name"
                name="name"
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="offsite-r2"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full font-mono text-sm"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="backup-destination-endpoint"
                className="text-text-secondary text-xs"
              >
                Endpoint URL
              </label>
              <input
                id="backup-destination-endpoint"
                name="endpoint"
                required
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
                placeholder="https://<account>.r2.cloudflarestorage.com"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full font-mono text-xs"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label
                  htmlFor="backup-destination-bucket"
                  className="text-text-secondary text-xs"
                >
                  Bucket
                </label>
                <input
                  id="backup-destination-bucket"
                  name="bucket"
                  required
                  value={bucket}
                  onChange={(event) => setBucket(event.target.value)}
                  placeholder="laber-backups"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="backup-destination-region"
                  className="text-text-secondary text-xs"
                >
                  Region
                </label>
                <input
                  id="backup-destination-region"
                  name="region"
                  value={region}
                  onChange={(event) => setRegion(event.target.value)}
                  placeholder="us-east-1"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full font-mono text-xs"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="backup-destination-prefix"
                className="text-text-secondary text-xs"
              >
                Prefix (optional)
              </label>
              <input
                id="backup-destination-prefix"
                name="prefix"
                value={prefix}
                onChange={(event) => setPrefix(event.target.value)}
                placeholder="laber/backups"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full font-mono text-xs"
              />
              <p className="text-text-muted text-[11px]">
                Objects are stored under{" "}
                <code>
                  {prefix.trim() || "(bucket root)"}
                  /&lt;job&gt;/&lt;run&gt;/
                </code>
                .
              </p>
            </div>

            <div className="border-border space-y-4 border-t pt-4">
              <h3 className="text-text-secondary text-xs font-medium">
                Credentials
              </h3>
              <div className="space-y-1">
                <label
                  htmlFor="backup-destination-access-key"
                  className="text-text-secondary text-xs"
                >
                  Access key ID
                </label>
                <input
                  id="backup-destination-access-key"
                  name="accessKeyId"
                  required
                  value={accessKeyId}
                  onChange={(event) => setAccessKeyId(event.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full font-mono text-xs"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="backup-destination-secret-key"
                  className="text-text-secondary text-xs"
                >
                  Secret access key
                </label>
                <input
                  id="backup-destination-secret-key"
                  name="secretAccessKey"
                  type="password"
                  required={destination === null}
                  value={secretAccessKey}
                  onChange={(event) =>
                    setSecretAccessKey(event.target.value)
                  }
                  placeholder={
                    destination?.hasSecret
                      ? "•••••••• (leave blank to keep stored secret)"
                      : "Secret access key"
                  }
                  autoComplete="new-password"
                  className="w-full font-mono text-xs"
                />
                {destination?.hasSecret && (
                  <p className="text-text-muted text-[11px]">
                    A secret is stored and never returned by the API. Leave
                    this blank to keep it.
                  </p>
                )}
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="backup-destination-session-token"
                  className="text-text-secondary text-xs"
                >
                  Session token (optional)
                </label>
                <input
                  id="backup-destination-session-token"
                  name="sessionToken"
                  type="password"
                  value={sessionToken}
                  onChange={(event) => setSessionToken(event.target.value)}
                  placeholder={
                    destination?.hasSessionToken
                      ? "•••••••• (leave blank to keep stored token)"
                      : "Optional temporary credential token"
                  }
                  autoComplete="new-password"
                  className="w-full font-mono text-xs"
                />
              </div>
              <label
                htmlFor="backup-destination-path-style"
                className="text-text-secondary flex items-center gap-2 text-xs"
              >
                <input
                  id="backup-destination-path-style"
                  type="checkbox"
                  checked={pathStyle}
                  onChange={(event) => setPathStyle(event.target.checked)}
                />
                Use path-style endpoint
              </label>
              <p className="text-text-muted text-[11px]">
                Keep enabled for MinIO and most S3-compatible services.
              </p>
            </div>

            {destination && (
              <div className="border-border space-y-2 border-t pt-4">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={testMutation.isPending}
                    onClick={handleTest}
                  >
                    <StableLabel
                      active={testMutation.isPending}
                      idle="Test connection"
                      alternate="Testing..."
                    />
                  </Button>
                  {!destination.hasSecret && (
                    <span className="text-text-muted text-[11px]">
                      Save a secret first to test.
                    </span>
                  )}
                </div>
                {testResult && (
                  <Alert
                    variant={testResult.ok ? "success" : "error"}
                    className="wrap-anywhere"
                  >
                    {testResult.message}
                  </Alert>
                )}
                {testMutation.isError && (
                  <Alert variant="error" className="wrap-anywhere">
                    {testMutation.error instanceof Error
                      ? testMutation.error.message
                      : "Connection test failed"}
                  </Alert>
                )}
              </div>
            )}

            <MutationNotice
              mutation={saveMutation}
              errorFallback="Failed to save destination"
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
                saveMutation.isPending ||
                name.trim() === "" ||
                endpoint.trim() === "" ||
                bucket.trim() === "" ||
                accessKeyId.trim() === "" ||
                (destination === null && secretAccessKey === "")
              }
            >
              <StableLabel
                active={saveMutation.isPending}
                idle={destination ? "Save changes" : "Create destination"}
                alternate="Saving..."
              />
            </Button>
          </div>
        </form>
      </div>
    </>
  );
}
