type PublishNow = () => Promise<void>;

let publishNow: PublishNow | null = null;

/** The publishing brain sets it (one heartbeat now); it clears it when it stops publishing. */
export function provideAccountProjectPublishNow(next: PublishNow | null): void {
  publishNow = next;
  refresh = null;
}

/** Project registration needs a publish even if a proof refresh just ran. */
export function publishAccountProjectsNow(): Promise<void> | undefined {
  return publishNow?.();
}

// One heartbeat covers every project in the publishing brain. A caller's
// read deadline must not free the flight while the publisher is still busy.
let refresh: { account: string; task: Promise<void>; retryAt: number } | null = null;

export function refreshAccountProjectProofs(account: string): Promise<void> | undefined {
  const publish = publishNow;
  if (!publish) return;
  if (refresh?.account === account && Date.now() < refresh.retryAt) return refresh.task;
  const task = Promise.resolve().then(publish).finally(() => {
    if (refresh?.task === task) refresh.retryAt = Date.now() + 10_000;
  });
  refresh = { account, task, retryAt: Infinity };
  return task;
}
