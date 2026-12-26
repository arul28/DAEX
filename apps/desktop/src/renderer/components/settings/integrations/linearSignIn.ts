import { useCallback, useEffect, useRef, useState } from "react";
import type { CtoGetLinearOAuthSessionResult, OpenProjectBinding } from "../../../../shared/types";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { plainErrorText } from "../../../lib/plainError";
import { requirePin } from "../../../lib/requirePin";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useSignInPoll } from "../providers/signInTransport";

const POLL_MS = 1_500;
/** The machine itself ends a sign-in after ten minutes, which is the limit for an agent install. */
const USER_TIMEOUT_MS = 5 * 60_000;

/**
 * Whether this window can finish Linear's browser sign-in. Linear sends the
 * browser back to a port on the computer in front of the person. The desktop
 * app takes that callback, also for a project on another computer
 * (`linearSignInBridge.ts`). The web client has nothing that listens there.
 */
export function linearBrowserSignInAvailable(): boolean {
  return !isWebClientMode()
    && isAdeAvailable(window.ade?.cto?.startLinearOAuth)
    && isAdeAvailable(window.ade?.app?.openExternal);
}

type SignIn =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "waiting"; sessionId: string; pin: OpenProjectBinding }
  | { phase: "done" };

const IDLE: SignIn = { phase: "idle" };

export type LinearSignInFailure = "start" | "timeout" | "failed";

/** Ends the session on its machine. Null when the machine did not answer or is too old to cancel. */
function cancelOnMachine(sessionId: string, pin: OpenProjectBinding): Promise<CtoGetLinearOAuthSessionResult | null> {
  const cancel = window.ade?.cto?.cancelLinearOAuth;
  if (!isAdeAvailable(cancel)) return Promise.resolve(null);
  return cancel({ sessionId }, pin).catch(() => null);
}

/**
 * One Linear browser sign-in: the person's own (`user`), or the approval that
 * adds the agent to a workspace (`agent-install`). The session lives on `pin`'s
 * machine, and every call about it goes to the machine it started on.
 *
 * A cancel, a timeout and an error all end the session on that machine, so a
 * late approval saves nothing. An unmount does not: the person can leave the
 * page while the browser is open.
 */
export function useLinearSignIn({ purpose, pin, paused = false, onDone, onFailed }: {
  purpose: "user" | "agent-install";
  pin: OpenProjectBinding | null;
  /** No reads while the page around it is parked. */
  paused?: boolean;
  onDone: (session: CtoGetLinearOAuthSessionResult) => void;
  onFailed: (message: string, failure: LinearSignInFailure) => void;
}): { phase: SignIn["phase"]; start: () => void; cancel: () => void } {
  const [signIn, setSignInState] = useState<SignIn>(IDLE);
  // The value itself names the attempt: a call that finds another one here is late.
  const signInRef = useRef<SignIn>(IDLE);
  const setSignIn = useCallback((next: SignIn) => {
    signInRef.current = next;
    setSignInState(next);
  }, []);
  const latest = useRef({ pin, onDone, onFailed });
  latest.current = { pin, onDone, onFailed };
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const cancel = useCallback(() => {
    const ended = signInRef.current;
    setSignIn(IDLE);
    if (ended.phase !== "waiting") return;
    void cancelOnMachine(ended.sessionId, ended.pin).then((session) => {
      // Too late: Linear's answer is already being saved. Follow it to its end.
      const saving = session?.status === "pending" || session?.status === "completed";
      if (saving && signInRef.current === IDLE) setSignIn(ended);
    });
  }, [setSignIn]);

  const fail = useCallback((message: string, failure: LinearSignInFailure) => {
    cancel();
    if (aliveRef.current) latest.current.onFailed(message, failure);
  }, [cancel]);

  const start = useCallback(() => {
    const before = signInRef.current.phase;
    if (before === "starting" || before === "waiting") return;
    let attempt: SignIn = { phase: "starting" };
    setSignIn(attempt);
    void (async () => {
      try {
        const cto = window.ade.cto!;
        const startPin = requirePin(latest.current.pin);
        const session = await (purpose === "user" ? cto.startLinearOAuth(startPin) : cto.startLinearAgentInstall(startPin));
        if (signInRef.current !== attempt) {
          void cancelOnMachine(session.sessionId, startPin);
          return;
        }
        attempt = { phase: "waiting", sessionId: session.sessionId, pin: startPin };
        setSignIn(attempt);
        await window.ade.app.openExternal(session.authUrl);
      } catch (error) {
        if (signInRef.current === attempt) fail(plainErrorText(error, "The Linear sign-in did not start."), "start");
      }
    })();
  }, [fail, purpose, setSignIn]);

  useSignInPoll({
    active: signIn.phase === "waiting" && !paused,
    intervalMs: POLL_MS,
    immediate: true,
    timeoutMs: purpose === "user" ? USER_TIMEOUT_MS : undefined,
    onTimeout: () => {
      if (signInRef.current === signIn) fail("The Linear sign-in timed out. Try again.", "timeout");
    },
    onError: (error) => {
      if (signInRef.current === signIn) fail(plainErrorText(error, "The Linear sign-in did not finish. Try again."), "failed");
    },
    poll: async () => {
      const cto = window.ade?.cto;
      if (signIn.phase !== "waiting" || !cto) return;
      const session = await (purpose === "user"
        ? cto.getLinearOAuthSession({ sessionId: signIn.sessionId }, signIn.pin)
        : cto.getLinearAgentInstallSession(signIn.sessionId, signIn.pin));
      if (!aliveRef.current || signInRef.current !== signIn) return;
      if (session.status === "pending") return;
      if (session.status === "completed") {
        setSignIn({ phase: "done" });
        latest.current.onDone(session);
        return "stop";
      }
      setSignIn(IDLE);
      latest.current.onFailed(session.error ?? "The Linear sign-in did not finish. Try again.", "failed");
      return "stop";
    },
  });

  return { phase: signIn.phase, start, cancel };
}
