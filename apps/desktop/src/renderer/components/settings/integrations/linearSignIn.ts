import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CtoGetLinearOAuthSessionResult, OpenProjectBinding } from "../../../../shared/types";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { announceLinearConnectionChanged } from "../../../lib/linearConnectionEvents";
import { plainErrorText } from "../../../lib/plainError";
import { requirePin } from "../../../lib/requirePin";
import { isWebClientMode } from "../../../lib/webClientMode";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { useSignInPoll } from "../providers/signInTransport";

const POLL_MS = 1_500;
/**
 * The machine itself ends a sign-in after ten minutes. An agent install waits
 * for that; its own limit is only for a machine that never answers again.
 */
const TIMEOUT_MS = { user: 5 * 60_000, "agent-install": 11 * 60_000 } as const;

/**
 * Whether this window can finish Linear's browser sign-in. In the desktop app
 * Linear sends the browser back to a port on the computer in front of the
 * person, also for a project on another computer (`signInCallbackBridge.ts`).
 * DAEX Web cannot listen on a port, so the person's own sign-in comes back to
 * its `/linear-return` page (`webclient/adapter/linearSignIn.ts`). The approval
 * that adds the agent to a workspace has no such way back.
 */
export function linearBrowserSignInAvailable(purpose: "user" | "agent-install" = "user"): boolean {
  return !(isWebClientMode() && purpose === "agent-install")
    && isAdeAvailable(window.ade?.cto?.startLinearOAuth)
    && isAdeAvailable(window.ade?.app?.openExternal);
}

/** One sign-in that runs. The object itself names it: a call that finds another one is late. */
type Attempt =
  | { phase: "starting" }
  | { phase: "waiting"; sessionId: string; authUrl: string; pin: OpenProjectBinding; startedAt: number };

/**
 * The sign-ins of this window, by purpose and owner. They live outside the
 * component: the browser can be open while the person looks at another page,
 * and a project's page changes its computer when a copy comes online or goes
 * offline.
 */
const attempts = new Map<string, Attempt>();
const listeners = new Set<() => void>();

function setAttempt(key: string, next: Attempt | null): void {
  if (next) attempts.set(key, next);
  else if (!attempts.delete(key)) return;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Another account must not finish this one's sign-in.
registerAccountOwnedCache("linearSignIns", () => {
  for (const [key, attempt] of [...attempts]) {
    setAttempt(key, null);
    if (attempt.phase === "waiting") void cancelOnMachine(attempt.sessionId, attempt.pin);
  }
});

type LinearSignInFailure = "start" | "timeout" | "failed";

/** The sign-ins that a page on screen reads itself. */
const followed = new Set<string>();

/**
 * The person's own sign-in that no page reads any more: they left the page,
 * approved in the browser and came back to another one. The window looks when
 * it is in front again, so chats and the top bar learn of the connection.
 */
async function settleLeftSignIn(key: string, attempt: Attempt): Promise<void> {
  if (attempt.phase !== "waiting" || !key.startsWith("user\n") || followed.has(key)) return;
  const session = await window.ade?.cto?.getLinearOAuthSession({ sessionId: attempt.sessionId }, attempt.pin).catch(() => null);
  if (session?.status !== "completed" || attempts.get(key) !== attempt || followed.has(key)) return;
  setAttempt(key, null);
  announceLinearConnectionChanged();
}
window.addEventListener("focus", () => {
  for (const [key, attempt] of attempts) void settleLeftSignIn(key, attempt);
});

/** Ends the session on its machine. Null when the machine did not answer or is too old to cancel. */
function cancelOnMachine(sessionId: string, pin: OpenProjectBinding): Promise<CtoGetLinearOAuthSessionResult | null> {
  const cancel = window.ade?.cto?.cancelLinearOAuth;
  if (!isAdeAvailable(cancel)) return Promise.resolve(null);
  return cancel({ sessionId }, pin).catch(() => null);
}

/**
 * One Linear browser sign-in: the person's own (`user`), or the approval that
 * adds the agent to a workspace (`agent-install`). The session lives on the
 * machine of the pin it started on, and every call about it goes there.
 *
 * `project` names the project the sign-in is for. With it, the sign-in outlives
 * the component: the page can be left, or can change its computer, and the next
 * one finds the sign-in still waiting. Without it, it goes with the component.
 *
 * A cancel, a timeout and an error all end the session on its machine, so a
 * late approval saves nothing. An unmount does not.
 */
export function useLinearSignIn({ purpose, pin, project, paused = false, onDone, onFailed }: {
  purpose: "user" | "agent-install";
  pin: OpenProjectBinding | null;
  project?: string | null;
  /** No reads while the page around it is parked. */
  paused?: boolean;
  onDone: (session: CtoGetLinearOAuthSessionResult) => void;
  onFailed: (message: string, failure: LinearSignInFailure) => void;
}): {
  phase: "idle" | "starting" | "waiting" | "done";
  /** Linear's page while it waits, to open it again. */
  url: string | null;
  start: () => void;
  cancel: () => void;
} {
  const ownId = useId();
  const key = `${purpose}\n${project ?? ownId}`;
  const read = useCallback(() => attempts.get(key) ?? null, [key]);
  const attempt = useSyncExternalStore(subscribe, read, read);
  const [done, setDone] = useState(false);
  const latest = useRef({ pin, onDone, onFailed });
  latest.current = { pin, onDone, onFailed };
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (paused) return undefined;
    followed.add(key);
    return () => { followed.delete(key); };
  }, [key, paused]);
  // A sign-in with no project goes with its component; its machine still ends it.
  useEffect(() => (project ? undefined : () => { attempts.delete(key); }), [key, project]);

  const cancel = useCallback(() => {
    const ended = attempts.get(key);
    setAttempt(key, null);
    setDone(false);
    if (ended?.phase !== "waiting") return;
    void cancelOnMachine(ended.sessionId, ended.pin).then((session) => {
      // Too late: Linear's answer is already being saved. Follow it to its end.
      const saving = session?.status === "pending" || session?.status === "completed";
      if (saving && aliveRef.current && !attempts.has(key)) setAttempt(key, ended);
    });
  }, [key]);

  const fail = useCallback((message: string, failure: LinearSignInFailure) => {
    cancel();
    if (aliveRef.current) latest.current.onFailed(message, failure);
  }, [cancel]);

  const start = useCallback(() => {
    if (attempts.has(key)) return;
    let mine: Attempt = { phase: "starting" };
    setDone(false);
    setAttempt(key, mine);
    void (async () => {
      try {
        const cto = window.ade.cto!;
        const startPin = requirePin(latest.current.pin);
        const session = await (purpose === "user" ? cto.startLinearOAuth(startPin) : cto.startLinearAgentInstall(startPin));
        if (attempts.get(key) !== mine) {
          void cancelOnMachine(session.sessionId, startPin);
          return;
        }
        mine = { phase: "waiting", sessionId: session.sessionId, authUrl: session.authUrl, pin: startPin, startedAt: Date.now() };
        setAttempt(key, mine);
        await window.ade.app.openExternal(session.authUrl);
      } catch (error) {
        if (attempts.get(key) === mine) fail(plainErrorText(error, "The Linear sign-in did not start."), "start");
      }
    })();
  }, [fail, key, purpose]);

  const waiting = attempt?.phase === "waiting" ? attempt : null;
  // What is left of the limit when this page starts to follow the sign-in.
  const timeoutMs = useMemo(
    () => (waiting ? Math.max(1, waiting.startedAt + TIMEOUT_MS[purpose] - Date.now()) : undefined),
    [purpose, waiting],
  );
  useSignInPoll({
    active: waiting !== null && !paused,
    intervalMs: POLL_MS,
    immediate: true,
    timeoutMs,
    onTimeout: () => {
      if (waiting && read() === waiting) fail("The Linear sign-in timed out. Try again.", "timeout");
    },
    onError: (error) => {
      if (waiting && read() === waiting) fail(plainErrorText(error, "The Linear sign-in did not finish. Try again."), "failed");
    },
    poll: async () => {
      const cto = window.ade?.cto;
      if (!waiting || !cto) return;
      const session = await (purpose === "user"
        ? cto.getLinearOAuthSession({ sessionId: waiting.sessionId }, waiting.pin)
        : cto.getLinearAgentInstallSession(waiting.sessionId, waiting.pin));
      if (!aliveRef.current || read() !== waiting) return;
      if (session.status === "pending") return;
      const completed = session.status === "completed";
      setDone(completed);
      setAttempt(key, null);
      if (completed) {
        latest.current.onDone(session);
      } else {
        latest.current.onFailed(session.error ?? "The Linear sign-in did not finish. Try again.", "failed");
      }
      return "stop";
    },
  });

  return { phase: attempt?.phase ?? (done ? "done" : "idle"), url: waiting?.authUrl ?? null, start, cancel };
}
