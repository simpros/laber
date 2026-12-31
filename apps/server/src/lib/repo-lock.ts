const tails = new Map<string, Promise<void>>();

// Process-local mutex; never nest (delete uses downProject, not locked runStackOp).
export async function acquireRepoLock(
  repoId: string
): Promise<() => void> {
  const prev = tails.get(repoId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(repoId, current);
  await prev;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (tails.get(repoId) === current) {
      tails.delete(repoId);
    }
  };
}

export async function withRepoLock<T>(
  repoId: string,
  fn: () => Promise<T>
): Promise<T> {
  const release = await acquireRepoLock(repoId);
  try {
    return await fn();
  } finally {
    release();
  }
}
