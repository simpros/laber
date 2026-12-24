import { useCallback, useMemo, useState } from "react";
import { Card, CardHeader, Button } from "@laber/ui";
import type { CoreKey } from "@laber/api-client";
import { statusColor } from "@/lib/utils";
import { CORE_KEY_ENTRIES, CORE_KEY_SECTIONS } from "@/lib/core-key-meta";
import {
  chromeIsSecret,
  clearSecretEntry,
  markMixedSaved,
  maskedFromServer,
  undoPlainEntry,
  undoSecretEntry,
  valueForSave,
  type SecrecyEntry,
} from "@/lib/masked-secret";
import { useMaskedListEditor } from "@/lib/use-masked-list-editor";
import {
  CORE_DEPLOY_ACTION,
  coreStatusActions,
  coreConfigSave,
  useCore,
  useCoreAction,
  useCoreDynamicFiles,
  type CoreAction,
} from "@/lib/queries/core";
import CoreDynamicConfig from "@/components/CoreDynamicConfig";
import CoreLogsDrawer from "@/components/CoreLogsDrawer";
import SecretBadge from "@/components/SecretBadge";
import MutationNotice from "@/components/MutationNotice";
import QueryStatus from "@/components/QueryStatus";
import LifecycleToolbar from "@/components/LifecycleToolbar";
import ConfigValueField from "@/components/ConfigValueField";
import StableLabel from "@/components/StableLabel";

type FieldState = SecrecyEntry & {
  key: CoreKey;
};

type CoreData = NonNullable<ReturnType<typeof useCore>["data"]>;

function fieldStatesFor(config: CoreData["config"]): FieldState[] {
  return CORE_KEY_ENTRIES.map(({ key }) => {
    const stored = config[key];
    return {
      ...maskedFromServer({
        isSecret: stored.isSecret,
        value: stored.value,
        hasValue: stored.hasValue,
      }),
      key,
    };
  });
}

function coreKeyOf(e: Pick<FieldState, "key">): string {
  return e.key;
}

function CoreConfigForm({ snapshot }: { snapshot: CoreData }) {
  const serverValues = useMemo(
    () => fieldStatesFor(snapshot.config),
    [snapshot.config]
  );
  const {
    entries: fields,
    touchByKey,
    updateByKey,
    saveMutation,
    handleSave,
  } = useMaskedListEditor<
    FieldState,
    Partial<Record<CoreKey, string | null>>
  >({
    init: () => fieldStatesFor(snapshot.config),
    syncValues: serverValues,
    keyOf: coreKeyOf,
    toPayload: (rows) => {
      const values: Partial<Record<CoreKey, string | null>> = {};
      for (const f of rows) {
        values[f.key] = valueForSave(f);
      }
      return values;
    },
    save: coreConfigSave(),
    fold: markMixedSaved,
  });

  const byKey = useMemo(
    () => new Map(fields.map((f) => [f.key, f] as const)),
    [fields]
  );

  return (
    <form onSubmit={handleSave}>
      <div className="mb-6">
        <MutationNotice
          mutation={saveMutation}
          pendingLabel="Saving configuration..."
          errorFallback="Save failed"
        />
      </div>
      <div className="space-y-6">
        {CORE_KEY_SECTIONS.map((group) => (
          <Card key={group.id}>
            <CardHeader
              title={group.label}
              subtitle={
                group.optional ? (
                  <span className="text-text-muted text-xs font-normal">
                    Optional
                  </span>
                ) : undefined
              }
            />
            <div className="space-y-4 p-5">
              {group.keys.map((keyDef) => {
                const field = byKey.get(keyDef.key);
                if (!field) return null;
                return (
                  <div
                    key={keyDef.key}
                    className="grid grid-cols-1 items-center gap-1.5 wrap-anywhere sm:grid-cols-3 sm:gap-4"
                  >
                    <label
                      htmlFor={keyDef.key}
                      className="text-text-secondary flex flex-wrap items-center justify-between gap-y-1 text-sm font-medium"
                    >
                      {keyDef.label}
                      <SecretBadge entry={field} />
                    </label>
                    <div className="sm:col-span-2">
                      <ConfigValueField
                        id={keyDef.key}
                        name={keyDef.key}
                        entry={field}
                        placeholder={keyDef.placeholder}
                        onInput={(value) => touchByKey(keyDef.key, value)}
                        onUndo={() =>
                          updateByKey(
                            keyDef.key,
                            chromeIsSecret(field)
                              ? undoSecretEntry(field)
                              : undoPlainEntry(
                                  field,
                                  snapshot.config[keyDef.key].value
                                )
                          )
                        }
                        onClear={() =>
                          updateByKey(keyDef.key, clearSecretEntry(field))
                        }
                      />
                      {keyDef.hint ? (
                        <p className="text-text-muted mt-1 text-xs">
                          {keyDef.hint}
                        </p>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>
        ))}
      </div>
      <div className="mt-4 flex justify-end">
        <Button
          variant="secondary"
          type="submit"
          disabled={saveMutation.isPending}
        >
          <StableLabel
            active={saveMutation.isPending}
            idle="Save Configuration"
            alternate="Saving..."
          />
        </Button>
      </div>
    </form>
  );
}

function CoreStatusCard({
  core,
  pendingAction,
  isPending,
  onAction,
  onViewLogs,
}: {
  core: CoreData;
  pendingAction: CoreAction | undefined;
  isPending: boolean;
  onAction: (action: CoreAction) => void;
  onViewLogs: () => void;
}) {
  return (
    <Card>
      <CardHeader
        title="Status"
        actions={
          <>
            <Button
              size="sm"
              className="max-sm:min-h-11"
              onClick={onViewLogs}
            >
              View logs
            </Button>
            <LifecycleToolbar
              actions={coreStatusActions(core)}
              pendingAction={pendingAction}
              isPending={isPending}
              onAction={onAction}
            />
          </>
        }
      />
      {core.coreServices.length === 0 ? (
        <div className="px-5 py-3">
          <p className="text-sm">
            {core.hasComposeFile
              ? "No Traefik container found"
              : "Traefik is not deployed yet"}
          </p>
          <p className="text-text-muted text-xs">
            {core.hasComposeFile
              ? "Start brings back the last deployed stack."
              : "Save the configuration below, then deploy Traefik."}
          </p>
        </div>
      ) : (
        <div className="divide-border divide-y">
          {core.coreServices.map((svc) => (
            <div
              key={svc.name}
              className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 wrap-anywhere"
            >
              <div>
                <p className="font-mono text-sm">{svc.name}</p>
                <p className="text-text-muted font-mono text-xs">
                  {svc.image}
                </p>
              </div>
              <span
                className={`text-xs font-medium ${statusColor(svc.state)}`}
              >
                {svc.state}
              </span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export default function CorePage() {
  const query = useCore();
  const dynamicFiles = useCoreDynamicFiles();
  // Render both at once; a late file list would push the config form down.
  const pageQuery = dynamicFiles.isPending
    ? { ...query, isPending: true, data: undefined }
    : query;

  const actionMutation = useCoreAction();
  const [logsOpen, setLogsOpen] = useState(false);
  const closeLogs = useCallback(() => setLogsOpen(false), []);

  const pendingAction = actionMutation.pendingAction;

  function handleAction(action: CoreAction) {
    actionMutation.mutate(action);
  }

  return (
    <QueryStatus query={pageQuery} failedMessage="Failed to load Traefik">
      {(data) => (
        <div className="space-y-8">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">
              Traefik
            </h1>
            <p className="text-text-secondary mt-1 text-sm">
              Traefik reverse proxy with Cloudflare ACME certificates
            </p>
          </div>

          <MutationNotice
            mutation={actionMutation}
            pendingLabel="Updating Traefik..."
            errorFallback="Action failed"
            linkActivity
          />

          <CoreStatusCard
            core={data}
            pendingAction={pendingAction}
            isPending={actionMutation.isPending}
            onAction={handleAction}
            onViewLogs={() => setLogsOpen(true)}
          />

          <CoreDynamicConfig query={dynamicFiles} />

          <CoreConfigForm key="core" snapshot={data} />

          {/* -mt-4 cancels the parent stack spacing so the deploy toolbar sits closer. */}
          <div className="-mt-4 flex justify-end">
            <LifecycleToolbar
              actions={[CORE_DEPLOY_ACTION]}
              pendingAction={pendingAction}
              isPending={actionMutation.isPending}
              disabled={!data.isConfigured}
              onAction={handleAction}
              size="md"
            />
          </div>

          {logsOpen && <CoreLogsDrawer onClose={closeLogs} />}
        </div>
      )}
    </QueryStatus>
  );
}
