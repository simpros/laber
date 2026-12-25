import type {
  StackCommitWire,
  StackStateWire,
  StackWire,
} from "@laber/api-client";
import type { Tone } from "@laber/ui";

export type StackAction =
  "deploy" | "redeploy" | "start" | "restart" | "stop";

export type StackLike = Pick<
  StackWire,
  "status" | "pinnedCommit" | "presentInMain"
> & { state?: StackStateWire | null };

export type StackPrimaryAction = {
  action: Exclude<StackAction, "stop">;
  label: string;
  pendingLabel: string;
  variant: "primary" | "secondary";
};

export const plural = (n: number, word: string) =>
  `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

export const listing = (items: readonly string[]) =>
  items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

export const cap = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

// A failed deploy leaves the previous containers up.
export const stackIsUp = (stack: Pick<StackWire, "status">) =>
  stack.status === "deployed" || stack.status === "error";

const neverDeployed = (stack: StackLike) => stack.status === "discovered";

const deployedUnknown = (stack: StackLike, state: StackStateWire) =>
  !neverDeployed(stack) && state.deployedCommit === null;

// An unrecorded commit counts as a change: nothing can be compared to it, and
// only a redeploy records one.
const hasPending = (stack: StackLike, state: StackStateWire) =>
  !neverDeployed(stack) && hasChanges(changeSet(stack, state));

function changedKinds(state: StackStateWire, compose: boolean): string[] {
  return [
    ...(compose ? ["compose"] : []),
    ...(state.envChanged.length > 0 ? ["env"] : []),
    ...(state.secretsChanged.length > 0 ? ["secrets"] : []),
  ];
}

function summary(stack: StackLike, state: StackStateWire): string {
  if (deployedUnknown(stack, state)) return "Deployed commit not recorded";
  const bits: string[] = [];
  const commits = state.pendingCommits.length;
  if (commits > 0) {
    bits.push(
      `${plural(commits, "commit")} ${stack.pinnedCommit ? "up to the pin" : "behind"}`
    );
  }
  if (state.targetBehindBy > 0) {
    bits.push(`pin goes back ${plural(state.targetBehindBy, "commit")}`);
  }
  const changed = changedKinds(state, state.composeChanged);
  if (changed.length > 0) bits.push(`${listing(changed)} changed`);
  if (state.newerImages.length > 0) {
    bits.push(`newer image for ${listing(state.newerImages)}`);
    if (bits.length === 1) bits.push("no source change");
  }
  return cap(bits.join(", "));
}

export type StackHeadline = {
  label: string;
  tone: Tone;
  marker: "dot" | "ring" | "pin";
};

export function stackHeadline(stack: StackLike): StackHeadline {
  const { state } = stack;
  if (!state) {
    return { label: "State unknown", tone: "neutral", marker: "ring" };
  }
  if (neverDeployed(stack)) {
    return { label: "Not deployed", tone: "neutral", marker: "ring" };
  }
  if (stack.status === "error") {
    return { label: "Deploy failed", tone: "danger", marker: "dot" };
  }
  if (stack.status === "stopped") {
    return { label: "Stopped", tone: "neutral", marker: "ring" };
  }
  if (hasPending(stack, state)) {
    return { label: "Update available", tone: "warning", marker: "dot" };
  }
  if (stack.pinnedCommit) {
    return { label: "Pinned", tone: "neutral", marker: "pin" };
  }
  return { label: "Running", tone: "success", marker: "dot" };
}

export function stackLine(stack: StackLike): string {
  const { state } = stack;
  if (!state) return "State could not be read";
  if (neverDeployed(stack)) return "Found in the repository";
  const pending = hasPending(stack, state);
  if (stack.status === "error") {
    // Without a recorded deploy there may be no previous version at all.
    if (deployedUnknown(stack, state)) return summary(stack, state);
    return `Previous version still running. ${pending ? summary(stack, state) : "Nothing new to apply"}`;
  }
  if (pending) return summary(stack, state);
  if (stack.status === "stopped" || !stack.pinnedCommit) {
    return "Nothing to apply";
  }
  if (!stack.presentInMain) return "Folder no longer in main";
  if (state.behindMain === null) return "Nothing to apply";
  return state.behindMain > 0
    ? `Main is ${plural(state.behindMain, "commit")} ahead`
    : "Level with main";
}

export const STACK_PENDING_LABEL: Record<StackAction, string> = {
  deploy: "Deploying…",
  redeploy: "Redeploying…",
  start: "Starting…",
  restart: "Restarting…",
  stop: "Stopping…",
};

const DEPLOY: StackPrimaryAction = {
  action: "deploy",
  label: "Deploy",
  pendingLabel: STACK_PENDING_LABEL.deploy,
  variant: "primary",
};
const REDEPLOY: StackPrimaryAction = {
  action: "redeploy",
  label: "Redeploy",
  pendingLabel: STACK_PENDING_LABEL.redeploy,
  variant: "primary",
};
const START: StackPrimaryAction = {
  action: "start",
  label: "Start",
  pendingLabel: STACK_PENDING_LABEL.start,
  variant: "secondary",
};
const RESTART: StackPrimaryAction = {
  action: "restart",
  label: "Restart",
  pendingLabel: STACK_PENDING_LABEL.restart,
  variant: "secondary",
};

export function stackPrimaryAction(stack: StackLike): StackPrimaryAction {
  if (neverDeployed(stack)) return DEPLOY;
  if (
    stack.status === "error" ||
    (stack.state && hasPending(stack, stack.state))
  ) {
    return REDEPLOY;
  }
  return stackIsUp(stack) ? RESTART : START;
}

export type StackChangeSet = {
  commits: StackCommitWire[];
  compose: boolean;
  goesBackBy: number;
  targetShortSha: string | null;
  sourceUnknown: boolean;
  env: string[];
  secrets: string[];
  images: string[];
};

const changeSet = (
  stack: StackLike,
  state: StackStateWire
): StackChangeSet => ({
  commits: state.pendingCommits,
  compose: state.composeChanged,
  goesBackBy: state.targetBehindBy,
  targetShortSha: state.targetShortSha,
  sourceUnknown: deployedUnknown(stack, state),
  env: state.envChanged,
  secrets: state.secretsChanged,
  images: state.newerImages,
});

export const hasChanges = (changes: StackChangeSet) =>
  changes.commits.length > 0 ||
  changes.compose ||
  changes.goesBackBy > 0 ||
  changes.sourceUnknown ||
  changes.env.length > 0 ||
  changes.secrets.length > 0 ||
  changes.images.length > 0;

/** What the state line counts, or null when nothing is pending. */
export function pendingChanges(stack: StackLike): StackChangeSet | null {
  const { state } = stack;
  return state && hasPending(stack, state)
    ? changeSet(stack, state)
    : null;
}

export type RedeployPlan = { lead: string; changes: StackChangeSet };

export function redeployPlan(
  stack: StackLike,
  state: StackStateWire,
  branch: string
): RedeployPlan {
  // A redeploy syncs an unpinned stack first, which brings these in.
  const incoming = stack.pinnedCommit ? [] : state.incomingCommits;
  const pending = changeSet(stack, state);
  const changes = {
    ...pending,
    commits: [...incoming, ...pending.commits],
    compose: pending.compose || incoming.some((commit) => commit.compose),
  };
  const { commits, compose, goesBackBy } = changes;

  const applied: string[] = [];
  if (commits.length > 0) {
    applied.push(`${plural(commits.length, "commit")} from ${branch}`);
  }
  if (goesBackBy > 0) {
    applied.push(`the pin, ${plural(goesBackBy, "commit")} back`);
  }
  if (state.newerImages.length > 0) applied.push("the newer image");
  const changed = changedKinds(state, compose && goesBackBy === 0);

  let lead = "Apply the current source again.";
  if (applied.length > 0) {
    lead = `Apply ${listing(applied)}.`;
    if (changed.length > 0) lead += ` ${cap(listing(changed))} changed.`;
  } else if (changed.length > 0) {
    lead = `Apply the changed ${listing(changed)}.`;
  }
  return { lead, changes };
}

const FAILABLE = ["deploy", "redeploy", "stop"];

/** The line that explains a failed stack, from its newest failed run. */
export function lastDeployError(
  logs: readonly {
    action: string;
    status: string;
    output: string | null;
  }[]
): string | null {
  const failed = logs.find(
    (log) => log.status === "error" && FAILABLE.includes(log.action)
  );
  const lines = (failed?.output ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse();
  // The output ends with a generic "Compose up failed for <name>".
  return lines.find((line) => /\berror\b/i.test(line)) ?? lines[0] ?? null;
}
