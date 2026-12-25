import { expectedErrorKind } from "./expectedError";
import { captureError } from "./sentry/capture";
import { createTimedAbortSignal } from "./timedAbortSignal";

const REPORT_AFTER_CONSECUTIVE_FAILURES = 5;
const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 5 * 60_000;
const LONG_POLL_TIMEOUT_MS = 55_000;

const EXPECTED_STREAM_NETWORK_ERROR_RE =
  /failed to fetch|load failed|networkerror|network request failed|fetch failed|econnreset|etimedout|enotfound|econnrefused|ehostunreach|socket hang up|terminated/i;

function isExpectedStreamDrop(error: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (expectedErrorKind(error) != null) return true;
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") return true;
    if (EXPECTED_STREAM_NETWORK_ERROR_RE.test(error.message)) return true;
  }
  return false;
}

// Hold one authenticated cursor request open. A missed wake or an older
// directory leaves normal focus and heartbeat reads intact.
export function watchAccountProjects(options: {
  credentials(args?: { forceRefresh?: boolean }): Promise<{ baseUrl: string; accessToken: string; cursor: number } | null>;
  changed(cursor: number): Promise<void>;
  fetchImpl?: typeof fetch;
}): () => void {
  const controller = new AbortController();
  let reported = false;
  let consecutiveFailures = 0;
  let backoffStep = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fetchFn = options.fetchImpl ?? fetch;

  async function requestChanges(
    auth: { baseUrl: string; accessToken: string; cursor: number },
  ): Promise<{ status: number; ok: boolean; cursor: number | null }> {
    const timed = createTimedAbortSignal(LONG_POLL_TIMEOUT_MS, controller.signal);
    try {
      const response = await fetchFn(
        new URL("/account/projects/changes?since=" + auth.cursor, auth.baseUrl),
        {
          headers: { authorization: "Bearer " + auth.accessToken },
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          signal: timed.signal,
        },
      );
      if (!response.ok) {
        return { status: response.status, ok: false, cursor: null };
      }
      // Keep the timeout signal alive through body read so a stalled partial
      // long-poll response cannot hang the watcher indefinitely.
      const payload = await response.json() as { cursor?: unknown };
      return {
        status: response.status,
        ok: true,
        cursor: typeof payload?.cursor === "number" && Number.isSafeInteger(payload.cursor) ? payload.cursor : null,
      };
    } finally {
      timed.cleanup();
    }
  }

  async function wait() {
    let retry = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(backoffStep, 5));
    try {
      let auth = await options.credentials({ forceRefresh: false });
      if (controller.signal.aborted) return;
      if (!auth) {
        retry = 1000;
        return;
      }
      let response = await requestChanges(auth);
      // Expired access token: immediately refresh once instead of stalling 15s
      // or triggering spurious stream interruption noise (ADE-WEB-1K / ADE-BRAIN-CY).
      if (response.status === 401 && !controller.signal.aborted) {
        const refreshed = await options.credentials({ forceRefresh: true });
        if (controller.signal.aborted) return;
        if (refreshed && refreshed.accessToken !== auth.accessToken) {
          auth = refreshed;
          response = await requestChanges(auth);
        }
      }
      if (response.status === 404) {
        controller.abort();
        return;
      }
      if (!response.ok) {
        backoffStep += 1;
        retry = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(backoffStep - 1, 5));
        return;
      }
      const { cursor } = response;
      if (controller.signal.aborted || cursor == null) return;
      consecutiveFailures = 0;
      backoffStep = 0;
      if (cursor !== auth.cursor) {
        await options.changed(cursor);
        // A web listener starts a read asynchronously. Avoid a request
        // loop against the same old cursor if that read is slow or fails.
        retry = 1500;
      } else {
        retry = 250;
      }
    } catch (error) {
      backoffStep += 1;
      retry = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(backoffStep - 1, 5));
      // Expected sleep/wake, offline, tab-suspend, and timeout drops are normal
      // on a 45s long-poll and must not flood Sentry (ADE-WEB-1K / ADE-BRAIN-CY).
      if (controller.signal.aborted || isExpectedStreamDrop(error)) return;
      consecutiveFailures += 1;
      if (!reported && consecutiveFailures >= REPORT_AFTER_CONSECUTIVE_FAILURES) {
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
