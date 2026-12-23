import { captureError } from "./sentry/capture";

const REPORT_AFTER_CONSECUTIVE_FAILURES = 5;

// Hold one authenticated cursor request open. A missed wake or an older
// directory leaves normal focus and heartbeat reads intact.
export function watchAccountProjects(options: {
  credentials(): Promise<{ baseUrl: string; accessToken: string; cursor: number } | null>;
  changed(cursor: number): Promise<void>;
  fetchImpl?: typeof fetch;
}): () => void {
  const controller = new AbortController();
  let reported = false;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function wait() {
    let retry = 15_000;
    try {
      const auth = await options.credentials();
      if (controller.signal.aborted) return;
      if (!auth) { retry = 1000; return; }
      const response = await (options.fetchImpl ?? fetch)(
        new URL("/account/projects/changes?since=" + auth.cursor, auth.baseUrl), {
          headers: { authorization: "Bearer " + auth.accessToken },
          credentials: "omit", cache: "no-store", redirect: "error",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(55_000)]),
        },
      );
      if (response.status === 404) { controller.abort(); return; }
      if (!response.ok) return;
      const { cursor } = await response.json() as { cursor: number };
      if (controller.signal.aborted || !Number.isSafeInteger(cursor)) return;
      consecutiveFailures = 0;
      if (cursor !== auth.cursor) {
        await options.changed(cursor);
        // A web listener starts a read asynchronously. Avoid a request
        // loop against the same old cursor if that read is slow or fails.
        retry = 1500;
      } else retry = 250;
    } catch {
      consecutiveFailures += 1;
      if (!controller.signal.aborted && !reported && consecutiveFailures >= REPORT_AFTER_CONSECUTIVE_FAILURES) {
        reported = true;
        captureError(new Error("Account project change stream interrupted"), {
          level: "warning",
          fingerprint: ["account-project-changes", "stream-interrupted"],
          handled: true,
        });
      }
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(() => void wait(), retry);
    }
  }
  void wait();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
