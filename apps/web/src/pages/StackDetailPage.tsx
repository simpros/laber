import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Link } from "@tanstack/react-router";
import { useRepositories } from "@/lib/queries/repositories";
import { useStackAction, useStackDetail } from "@/lib/queries/stacks";
import { lastDeployError } from "@/lib/stack-state";
import StackServices from "@/components/StackServices";
import StackEnvEditor from "@/components/StackEnvEditor";
import StackSecretsEditor from "@/components/StackSecretsEditor";
import StackComposeView from "@/components/StackComposeView";
import StackControls, {
  stackControlsDisabled,
  type StackOverlay,
} from "@/components/StackControls";
import StackDeploymentLogs from "@/components/StackDeploymentLogs";
import StackStateBoard from "@/components/StackStateBoard";
import LiveStackLogs from "@/components/LiveStackLogs";
import HostBadge from "@/components/HostBadge";
import MutationNotice from "@/components/MutationNotice";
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
  event.currentTarget.parentElement
    ?.querySelectorAll("button")
    [next]?.focus();
}

// scrollIntoView would also scroll the page past the state board.
function scrollTabIntoList(tab: HTMLElement) {
  const list = tab.parentElement!;
  const { left, right } = tab.getBoundingClientRect();
  const visible = list.getBoundingClientRect();
  list.scrollLeft +=
    Math.min(0, left - visible.left) + Math.max(0, right - visible.right);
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

type StackDetailData = NonNullable<
  ReturnType<typeof useStackDetail>["data"]
>;

type TabProps = { tab: StackTab; onTabChange: (tab: StackTab) => void };

function StackDetail({
  data,
  tab,
  onTabChange,
}: { data: StackDetailData } & TabProps) {
  const { stack } = data;
  const { name } = stack;
  // An older server may not send a state.
  const state = stack.state as typeof stack.state | undefined;
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedTab = useRef<HTMLButtonElement>(null);
  const [overlay, setOverlay] = useState<StackOverlay | null>(null);
  const [showFullCompose, setShowFullCompose] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const action = useStackAction(name);
  const branch = useRepositories().data?.repositories.find(
    (repo) => repo.id === stack.repositoryId
  )?.branch;

  const revealCompose = useRef(false);
  useLayoutEffect(() => {
    if (selectedTab.current) scrollTabIntoList(selectedTab.current);
    if (tab === "compose" && revealCompose.current) showComposePanel();
  }, [tab]);

  function showComposePanel() {
    revealCompose.current = false;
    selectedTab.current?.focus({ preventScroll: true });
    document
      .getElementById("stack-panel-compose")
      ?.scrollIntoView({ block: "nearest" });
  }

  function viewDiff() {
    setShowFullCompose(false);
    if (tab === "compose") return showComposePanel();
    revealCompose.current = true;
    onTabChange("compose");
  }

  return (
    <div className="@container">
      <div className="flex flex-col gap-4 @min-[680px]:flex-row @min-[680px]:items-start @min-[680px]:justify-between @min-[680px]:gap-6">
        <div className="min-w-0">
          <div className="text-text-secondary flex flex-wrap items-baseline gap-2.5 max-lg:items-center">
            <Link
              to="/stacks"
              className="text-text-primary decoration-border-hover inline-flex items-center rounded text-[13px] underline underline-offset-[3px] hover:decoration-current"
            >
              Stacks
            </Link>
            <span aria-hidden>/</span>
            <h1
              ref={heading}
              tabIndex={-1}
              className="text-text-primary font-mono text-2xl font-semibold tracking-tight wrap-anywhere"
            >
              {name}
            </h1>
          </div>
          <div className="text-text-secondary mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <span className="font-mono wrap-anywhere">
              {stack.relativePath}/{stack.composeFile}
            </span>
            <HostBadge name={stack.hostName} isLocal={stack.hostIsLocal} />
          </div>
        </div>
        <StackControls
          stack={stack}
          branch={branch ?? "main"}
          action={action}
          overlay={overlay}
          onOverlayChange={setOverlay}
          restoreFocus={() => heading.current}
          onAnnounce={setAnnouncement}
          className="shrink-0"
        />
      </div>

      <div className="mt-6 empty:hidden">
        <MutationNotice
          mutation={action}
          pendingLabel="Updating stack..."
          errorFallback="Action failed"
          linkActivity
        />
      </div>

      <div className="mt-6">
        <StackStateBoard
          stack={stack}
          branch={branch}
          error={lastDeployError(data.logs)}
          pinDisabled={stackControlsDisabled(stack, action)}
          onPin={(anchor) => setOverlay({ kind: "pin", anchor })}
          onViewDiff={data.composeDiff ? viewDiff : undefined}
        />
      </div>

      <div
        role="tablist"
        aria-label="Stack sections"
        className="border-border mt-7 mb-4 flex gap-0 overflow-x-auto overscroll-x-contain border-b"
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
          envVars={data.envVars}
          stackName={name}
          detectedEnvVars={data.detectedEnvVars}
          changed={state?.envChanged}
        />
      </TabPanel>
      <TabPanel id="secrets" active={tab === "secrets"} persistent>
        <StackSecretsEditor
          secrets={data.secrets}
          stackName={name}
          changed={state?.secretsChanged}
        />
      </TabPanel>
      <TabPanel id="compose" active={tab === "compose"} persistent>
        <StackComposeView
          content={data.composeRaw}
          fileName={stack.composeFile}
          stackName={name}
          readOnly={stack.pinnedCommit !== null}
          diff={
            data.composeDiff
              ? {
                  text: data.composeDiff,
                  runningSha: state?.deployedShortSha ?? null,
                  targetSha: state?.targetShortSha ?? null,
                }
              : null
          }
          showFull={showFullCompose}
          onShowFullChange={setShowFullCompose}
        />
      </TabPanel>
      <TabPanel id="logs" active={tab === "logs"}>
        <div className="space-y-4">
          <LiveStackLogs
            name={name}
            enabled={action.isPending}
            action={action.pendingAction}
          />
          <StackDeploymentLogs logs={data.logs} />
        </div>
      </TabPanel>
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}

export default function StackDetailPage({
  name,
  ...tabProps
}: { name: string } & TabProps) {
  const query = useStackDetail(name);
  return (
    <QueryStatus query={query} failedMessage="Failed to load stack">
      {(data) => <StackDetail key={name} data={data} {...tabProps} />}
    </QueryStatus>
  );
}
