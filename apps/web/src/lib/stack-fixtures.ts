import type { StackCommitWire, StackStateWire } from "@laber/api-client";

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
