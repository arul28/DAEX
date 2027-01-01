/**
 * A background read may use a scope across awaits, but must not keep a
 * failed sync host alive after the read. The signal ends only this read's
 * claim on the scope. It never cancels the boot or the caller's operation.
 */
export async function withScopeSnapshot<T>(
  read: (until: AbortSignal, holdUntil: (work: Promise<unknown>) => void) => Promise<T>,
): Promise<T> {
  const snapshot = new AbortController();
  let claims = 1;
  const release = () => {
    if (--claims === 0) snapshot.abort();
  };
  // A bounded read can reply while its work still uses the runtime.
  const holdUntil = (work: Promise<unknown>) => {
    claims++;
    void work.then(release, release);
  };
  try {
    return await read(snapshot.signal, holdUntil);
  } finally {
    release();
  }
}
