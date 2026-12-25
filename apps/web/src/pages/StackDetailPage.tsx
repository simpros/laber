import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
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
import HostBadge from "@/components/HostBadge";
import StackHostControl from "@/components/StackHostControl";
import StackPinControl from "@/components/StackPinControl";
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

function focusTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
  const next = {
    ArrowRight: (index + 1) % tabs.length,
    ArrowLeft: (index + tabs.length - 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  }[event.key];
  if (typeof next !== "number") return;
  event.preventDefault();
  event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
}

// Editors stay mounted so drafts survive tab switches.
function TabPanel({
  id,
  active,
  persistent = false,
  children,
}: {
  id: StackTab;
  active: boolean;
  persistent?: boolean;
  children: ReactNode;
}) {
  if (!persistent && !active) return null;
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
  const selectedTab = useRef<HTMLButtonElement>(null);
  const loaded = !!query.data;
  useLayoutEffect(() => {
    selectedTab.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [tab, loaded]);

  const actionMutation = useStackAction(name);

  const pendingAction = actionMutation.pendingAction;

  function handleAction(action: StackAction) {
    actionMutation.mutate(action);
  }

  return (
    <QueryStatus query={query} failedMessage="Failed to load stack">
      {(data) => {
        const lifecycleActions = stackLifecycleActions(data.stack, {
          running: stackIsRunning(data),
          hasContainers: data.containers.length > 0,
        });

        return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <Link
              to="/stacks"
              className="text-text-secondary hover:text-text-primary inline-flex items-center text-sm"
            >
              Stacks
            </Link>
            <span className="text-text-muted text-sm">/</span>
            <h1 className="font-mono text-2xl font-semibold wrap-anywhere">
              {data.stack.name}
            </h1>
          </div>
          <p className="text-text-muted mt-1 font-mono text-xs break-words">
            {data.stack.relativePath}/{data.stack.composeFile}
          </p>
          <div className="mt-2 flex">
            <HostBadge
              name={data.stack.hostName}
              isLocal={data.stack.hostIsLocal}
            />
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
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
        pendingLabel="Updating stack..."
        errorFallback="Action failed"
        linkActivity
      />

      <StackHostControl
        key={`host-${name}`}
        stack={data.stack}
        containerCount={data.containers.length}
        actionPending={actionMutation.isPending}
      />

      <StackPinControl
        stackName={name}
        pin={data.pin}
        presentInMain={data.stack.presentInMain}
      />

      <div
        role="tablist"
        aria-label="Stack sections"
        className="border-border flex gap-0 overflow-x-auto overscroll-x-contain border-b"
      >
        {tabs.map((t, index) => (
          <button
            key={t.id}
            ref={tab === t.id ? selectedTab : null}
            tabIndex={tab === t.id ? 0 : -1}
            onKeyDown={(event) => focusTab(event, index)}
            type="button"
            role="tab"
            id={`stack-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`stack-panel-${t.id}`}
            onClick={() => onTabChange(t.id)}
            className={`inline-flex min-h-11 shrink-0 items-center justify-center border-b-2 px-3 py-2.5 text-sm font-medium whitespace-nowrap active:scale-[0.98] sm:min-h-0 sm:px-4 sm:py-2 ${
              tab === t.id
                ? "border-accent text-text-primary"
                : "text-text-secondary hover:text-text-primary border-transparent"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <TabPanel id="services" active={tab === "services"}>
        <StackServices
          containers={data.containers}
          services={data.services}
        />
      </TabPanel>
      <TabPanel id="env" active={tab === "env"} persistent>
        <StackEnvEditor
          key={name}
          envVars={data.envVars}
          stackName={name}
          detectedEnvVars={data.detectedEnvVars}
        />
      </TabPanel>
      <TabPanel id="secrets" active={tab === "secrets"} persistent>
        <StackSecretsEditor
          key={name}
          secrets={data.secrets}
          stackName={name}
        />
      </TabPanel>
      <TabPanel id="compose" active={tab === "compose"} persistent>
        <StackComposeView
          key={name}
          content={data.composeRaw}
          fileName={data.stack.composeFile}
          stackName={name}
          readOnly={data.stack.pinnedCommit !== null}
        />
      </TabPanel>
      <TabPanel id="logs" active={tab === "logs"}>
        <div className="space-y-4">
          <LiveStackLogs
            name={name}
            enabled={actionMutation.isPending}
            action={pendingAction}
          />
          <StackDeploymentLogs logs={data.logs} />
        </div>
      </TabPanel>
        </div>
        );
      }}
    </QueryStatus>
  );
}
