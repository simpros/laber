import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import {
  stackIsRunning,
  stackLifecycleActions,
  useStackAction,
  useStackDetail,
  type StackAction,
} from "@/lib/queries/stacks";
import StackServices from "@/components/StackServices";
import StackEnvEditor from "@/components/StackEnvEditor";
import StackSecretsEditor from "@/components/StackSecretsEditor";
import StackComposeView from "@/components/StackComposeView";
import StackDeploymentLogs from "@/components/StackDeploymentLogs";
import LiveStackLogs from "@/components/LiveStackLogs";
import MutationNotice from "@/components/MutationNotice";
import LifecycleToolbar from "@/components/LifecycleToolbar";
import QueryStatus from "@/components/QueryStatus";

const tabs = [
  { id: "services", label: "Services" },
  { id: "env", label: "Environment" },
  { id: "secrets", label: "Secrets" },
  { id: "compose", label: "Compose" },
  { id: "logs", label: "Deployments" },
] as const;

export type StackTab = (typeof tabs)[number]["id"];

// Editors stay mounted so drafts survive tab switches.
function PersistedPanel({
  id,
  active,
  children,
}: {
  id: StackTab;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <div
      id={`stack-panel-${id}`}
      role="tabpanel"
      aria-labelledby={`stack-tab-${id}`}
      hidden={!active}
      inert={!active}
    >
      {children}
    </div>
  );
}

export default function StackDetailPage({
  name,
  tab,
  onTabChange,
}: {
  name: string;
  tab: StackTab;
  onTabChange: (tab: StackTab) => void;
}) {
  const query = useStackDetail(name);

  const actionMutation = useStackAction(name);

  const pendingAction = actionMutation.pendingAction;

  function handleAction(action: StackAction) {
    actionMutation.mutate(action);
  }

  return (
    <QueryStatus query={query} failedMessage="Failed to load stack">
      {(data) => {
        const lifecycleActions = stackLifecycleActions(stackIsRunning(data));

        return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <Link
              to="/stacks"
              className="text-text-muted hover:text-text-secondary text-sm"
            >
              Stacks
            </Link>
            <span className="text-text-muted text-sm">/</span>
            <h1 className="font-mono text-2xl font-semibold">
              {data.stack.name}
            </h1>
          </div>
          <p className="text-text-muted mt-1 font-mono text-xs break-words">
            {data.stack.relativePath}/{data.stack.composeFile}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <LifecycleToolbar
            actions={lifecycleActions}
            pendingAction={pendingAction}
            isPending={actionMutation.isPending}
            onAction={handleAction}
          />
        </div>
      </div>

      <MutationNotice
        mutation={actionMutation}
        errorFallback="Action failed"
        linkActivity
      />

      <div
        role="tablist"
        aria-label="Stack sections"
        className="border-border flex gap-0 overflow-x-auto border-b"
      >
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`stack-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`stack-panel-${t.id}`}
            onClick={() => onTabChange(t.id)}
            className={`inline-flex min-h-11 shrink-0 items-center justify-center border-b-2 px-3 py-2.5 text-sm font-medium whitespace-nowrap transition-[color,border-color,transform] duration-150 ease-out active:scale-[0.98] sm:min-h-0 sm:px-4 sm:py-2 ${
              tab === t.id
                ? "border-accent text-text-primary"
                : "text-text-muted hover:text-text-secondary border-transparent"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "services" && (
        <div
          id="stack-panel-services"
          role="tabpanel"
          aria-labelledby="stack-tab-services"
        >
          <StackServices
            containers={data.containers}
            services={data.services}
          />
        </div>
      )}
      <PersistedPanel id="env" active={tab === "env"}>
        <StackEnvEditor
          key={name}
          envVars={data.envVars}
          stackName={name}
          detectedEnvVars={data.detectedEnvVars}
        />
      </PersistedPanel>
      <PersistedPanel id="secrets" active={tab === "secrets"}>
        <StackSecretsEditor
          key={name}
          secrets={data.secrets}
          stackName={name}
        />
      </PersistedPanel>
      <PersistedPanel id="compose" active={tab === "compose"}>
        <StackComposeView
          key={name}
          content={data.composeRaw}
          fileName={data.stack.composeFile}
          stackName={name}
        />
      </PersistedPanel>
      {tab === "logs" && (
        <div
          id="stack-panel-logs"
          role="tabpanel"
          aria-labelledby="stack-tab-logs"
        >
          <div className="space-y-4">
            <LiveStackLogs
              name={name}
              enabled={actionMutation.isPending}
              action={pendingAction}
            />
            <StackDeploymentLogs logs={data.logs} />
          </div>
        </div>
      )}
        </div>
        );
      }}
    </QueryStatus>
  );
}
