import { watchAccountProjects } from "../../../shared/accountProjectChanges";
import { captureError } from "../../../shared/sentry/capture";

type WatchCredentials = { baseUrl: string; accessToken: string; cursor: number };

/** The shared watcher waits 15 s after a failure. This much more is added, doubled for each failure in a row. */
const FIRST_EXTRA_WAIT_MS = 15_000;
const MAX_EXTRA_WAIT_MS = 5 * 60_000;

/**
 * The browser account's one held request for project changes, whoever listens.
 *
 * - An answer that the same request gets again (401 after a new token, 403, a
 *   payload that is not a cursor) stops the requests until the account or its
 *   project list changes. It is reported once.
 * - A dropped connection or a server error waits longer after each failure.
 * - With no account or no list yet, it waits for one and sends nothing.
 */
export function createProjectChangeWatch(options: {
  fetchImpl?: typeof fetch;
  /** Null while there is no account, or no list read to compare with. */
  credentials(forceRefresh: boolean): Promise<WatchCredentials | null>;
}): {
  watch(notify: () => void): () => void;
  /** A sign-in, a sign-out or another account: the request held for the last one ends. */
  accountChanged(): void;
  /** A list read that moved the cursor. */
  listChanged(): void;
} {
  const listeners = new Set<() => void>();
  const waiting = new Set<() => void>();
  let stop: (() => void) | null = null;
  let suspended = false;
  let refusedToken = false;
  let failures = 0;
  let stateVersion = 0;

  /** Resolves on the next state change, on stop, or after `ms`. */
  const pause = (ms: number | null) => new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = () => {
      waiting.delete(done);
      if (timer) clearTimeout(timer);
      resolve();
    };
    waiting.add(done);
    if (ms != null) timer = setTimeout(done, ms);
  });
  const wake = () => {
    for (const done of [...waiting]) done();
  };
  const suspend = (reason: "unauthorized" | "forbidden" | "malformed") => {
    suspended = true;
    captureError(new Error(`Account project watch stopped: ${reason}`), {
      fingerprint: ["web", "account-project-watch", reason],
      tags: { area: "account_projects", reason },
      level: "warning",
      handled: true,
    });
  };

  const reset = () => {
    stateVersion += 1;
    suspended = false;
    refusedToken = false;
    failures = 0;
  };

  const start = () => {
    let live = true;
    let requestVersion = stateVersion;
    const end = watchAccountProjects({
      credentials: async (opts) => {
        let oneShotForceRefresh = opts?.forceRefresh === true;
        if (failures > 0 && !suspended && !oneShotForceRefresh) {
          await pause(Math.min(MAX_EXTRA_WAIT_MS, FIRST_EXTRA_WAIT_MS * 2 ** (failures - 1)));
        }
        while (live) {
          if (!suspended) {
            requestVersion = stateVersion;
            const forceRefresh = oneShotForceRefresh || refusedToken;
            oneShotForceRefresh = false;
            const credentials = await options.credentials(forceRefresh).catch((error: unknown) => {
              if (live && requestVersion === stateVersion) failures += 1;
              throw error;
            });
            if (credentials) return credentials;
            if (requestVersion !== stateVersion) continue;
          }
          await pause(null);
        }
        return null;
      },
      fetchImpl: async (input, init) => {
        const version = requestVersion;
        let response: Response;
        let body: string;
        try {
          response = await (options.fetchImpl ?? fetch)(input, init);
          body = await response.text();
        } catch (error) {
          if (live && version === stateVersion) failures += 1;
          throw error;
        }
        const answer = new Response(body || null, { status: response.status });
        if (response.status === 404 || !live || version !== stateVersion) return answer;
        if (response.status === 401 && !refusedToken) {
          refusedToken = true;
          return answer;
        }
        if (response.status === 401 || response.status === 403) {
          suspend(response.status === 401 ? "unauthorized" : "forbidden");
          return answer;
        }
        if (!response.ok) {
          failures += 1;
          return answer;
        }
        refusedToken = false;
        failures = 0;
        let cursor: unknown = null;
        try {
          cursor = (JSON.parse(body) as { cursor?: unknown } | null)?.cursor;
        } catch {
          // Not JSON: suspended below with any other payload that names no cursor.
        }
        if (!Number.isSafeInteger(cursor)) suspend("malformed");
        return answer;
      },
      changed: async () => {
        for (const listener of [...listeners]) listener();
      },
    });
    stop = () => {
      live = false;
      end();
      wake();
      stop = null;
    };
  };

  return {
    watch(notify) {
      // Each caller its own entry, so one that listens twice stops one at a time.
      const listener = () => notify();
      listeners.add(listener);
      if (!stop) start();
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) stop?.();
      };
    },
    accountChanged() {
      reset();
      if (!stop) return;
      stop();
      start();
    },
    listChanged() {
      reset();
      wake();
    },
  };
}
