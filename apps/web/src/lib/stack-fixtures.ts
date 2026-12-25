import type { StackCommitWire, StackStateWire } from "@laber/api-client";
import type { StackListItem } from "@/lib/queries/stacks";

export const testSha = (short: string) => short.padEnd(40, "0");

export const testCommit = (
  short: string,
  subject: string,
  compose = true
): StackCommitWire => ({
  sha: testSha(short),
  shortSha: short,
  subject,
  date: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  compose,
});

/** A deployed stack with nothing to apply. */
export const stackState = (
  overrides: Partial<StackStateWire> = {}
): StackStateWire => ({
  deployedCommit: testSha("3f2a1c4"),
  deployedShortSha: "3f2a1c4",
  deployedAt: new Date(Date.now() - 6 * 86_400_000).toISOString(),
  targetCommit: testSha("3f2a1c4"),
  targetShortSha: "3f2a1c4",
  pendingCommits: [],
  targetBehindBy: 0,
  composeChanged: false,
  envChanged: [],
  secretsChanged: [],
  newerImages: [],
  behindMain: null,
  incomingCommits: [],
  ...overrides,
});

export const makeStack = (
  overrides: Partial<StackListItem> = {}
): StackListItem => ({
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  id: overrides.name ?? "web",
  repositoryId: "repo",
  name: "web",
  relativePath: "stacks/web",
  composeFile: "docker-compose.yml",
  status: "deployed",
  networkName: null,
  pinnedCommit: null,
  presentInMain: true,
  hostId: null,
  hostName: "Local",
  hostIsLocal: true,
  state: stackState(),
  repoName: "homelab",
  repoUrl: "git@example.com:homelab.git",
  envVarCount: 0,
  ...overrides,
});
