/**
 * Antigravity's sign-in on the scope's computer: what it is signed in with, and
 * the flow that signs it in (`ai.antigravitySignIn*`, every call to that one
 * computer).
 *
 * Google on this computer uses a browser loopback. A remote computer, DAEX Web
 * and DAEX Cloud end with a code to paste. The sheet shows a running flow, and
 * closing it stops the flow there. A switch to a sign-in that is already saved
 * runs without the sheet, which opens only if Google asks for the person.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { isUnsupportedAdeActionError } from "../../../../../shared/codedError";
import { BRAND } from "../../../../../shared/brand";
import { isAntigravitySignInRunning, type AntigravityAuthMethod, type AntigravitySignInState } from "../../../../../shared/types/config";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { useSettingsAction } from "../../useSettingsAction";
import { providerActionMessage } from "../providerErrorMessage";
import { AntigravitySignInSheetView } from "../ProviderSignInSheet";
import { signInMachineWords } from "../signInSheetParts";
import { retryTransientSignInCall, useSignInPoll } from "../signInTransport";

const POLL_MS = 1_000;
const SIGN_IN_TIMEOUT_MS = 300_000;
/** Google's account name can arrive a moment after the sign-in; ask again a few times, then stop. */
const EMAIL_REREAD_MS = 2_000;
const EMAIL_REREADS = 6;

type GoogleTransport = "browser-loopback" | "paste";
export type AgentPlatformInputs = { project: string; location: string; apiKey: string };

export type AntigravitySignInFlow = {
  /** Null until the first read answers. */
  state: AntigravitySignInState | null;
  /** This computer's DAEX can't say or change how Antigravity is signed in. */
  unsupported: boolean;
  /** The first read failed: nothing is known. */
  unreadable: string | null;
  /** The last action or poll that failed. */
  error: string | null;
  /** A flow is starting or running. */
  running: boolean;
  /** The sheet is up. */
  watching: boolean;
  /** The saved sign-in being switched to. */
  switching: AntigravityAuthMethod | null;
  rechecking: boolean;
  /** Google's account name is still on its way. False once DAEX stops asking. */
  readingEmail: boolean;
  recheck: () => Promise<AntigravitySignInState | null>;
  /** Signs in with the sheet. */
  signIn: (method: AntigravityAuthMethod, platform?: AgentPlatformInputs) => void;
  /** Uses a sign-in that is already saved there. */
  switchTo: (method: AntigravityAuthMethod, onApplied?: (state: AntigravitySignInState) => void) => void;
  /** Opens the sheet on a flow that runs already. */
  watch: () => void;
  cancel: () => void;
  sheet: ReactNode;
};

export function useAntigravitySignIn({ subscribe = true, onFinished }: {
  /** Read again when the computer says a login changed. */
  subscribe?: boolean;
  /** A sign-in ended signed in. `watched`: this page saw it run. */
  onFinished?: (watched: boolean) => void;
} = {}): AntigravitySignInFlow {
  const { pin, isThisMachine, machineName } = useSettingsMachineScope();
  const where = signInMachineWords(isThisMachine, machineName);
  const googleTransport: GoogleTransport = isThisMachine && !isWebClientMode() ? "browser-loopback" : "paste";
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const action = useSettingsAction();
  const runAction = action.run;
  const [state, setState] = useState<AntigravitySignInState | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [unsupported, setUnsupported] = useState(!window.ade?.ai?.antigravitySignInStatus);
  const [readError, setReadError] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [switching, setSwitching] = useState<AntigravityAuthMethod | null>(null);
  /** The way picked last, so "Try again" runs the same one. */
  const [picked, setPicked] = useState<{ method: AntigravityAuthMethod; transport: GoogleTransport; platform?: AgentPlatformInputs } | null>(null);
  /**
   * A fresh sheet shows only a state newer than the one on screen when it
   * opened, so an earlier flow's end is not read as this one's.
   */
  const [sheet, setSheet] = useState<{ fresh: true; since: AntigravitySignInState | null } | { fresh: false } | null>(null);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const aliveRef = useRef(true);
  /** Bumped by every start, cancel and close: an answer from before it is dropped. */
  const genRef = useRef(0);
  const openedFlowRef = useRef<string | null>(null);
  const finishedFlowRef = useRef<string | null>(null);
  const pendingSwitch = useRef<{ flowId: string; onApplied: (state: AntigravitySignInState) => void } | null>(null);
  const watchedFlowRef = useRef<string | null>(null);
  /** The flow started here, and the pin it runs on: it stops when the page goes away. */
  const ownFlowRef = useRef<{ flowId: string; pin: typeof pin } | null>(null);
  const quietRef = useRef(false);
  /** The next close comes from a saved key, which has already taken over the flow. */
  const keySavedRef = useRef(false);

  const stopFlow = useCallback((flowId: string, on: typeof pin) => (
    window.ade?.ai?.antigravitySignInCancel?.({ flowId }, on).catch(() => undefined) ?? Promise.resolve(undefined)
  ), []);

  const apply = useCallback((next: AntigravitySignInState) => {
    setState(next);
    setUnsupported(false);
    setReadError(null);
    const live = isAntigravitySignInRunning(next);
    if (!live) {
      const pending = pendingSwitch.current;
      pendingSwitch.current = null;
      if (pending && next.flowId === pending.flowId && next.phase === "succeeded" && next.signedIn) {
        pending.onApplied(next);
      }
      setSwitching(null);
      if (next.flowId === ownFlowRef.current?.flowId) ownFlowRef.current = null;
    }
    // Google needs the person after all.
    if (quietRef.current && next.phase === "waiting") {
      quietRef.current = false;
      setSheet({ fresh: false });
    }
    // The CLI opens the browser itself in loopback mode.
    if (next.phase === "waiting" && next.transport !== "browser-loopback" && next.authorizationUrl && next.flowId && openedFlowRef.current !== next.flowId) {
      openedFlowRef.current = next.flowId;
      if (isThisMachine && !isWebClientMode()) void window.ade?.app?.openExternal?.(next.authorizationUrl);
    }
    if (next.flowId && live) watchedFlowRef.current = next.flowId;
    if (next.phase === "succeeded" && next.flowId && finishedFlowRef.current !== next.flowId) {
      finishedFlowRef.current = next.flowId;
      onFinishedRef.current?.(watchedFlowRef.current === next.flowId);
    }
  }, [isThisMachine]);

  /** Reads the status only, never a sign-in request. */
  const recheck = useCallback(async (): Promise<AntigravitySignInState | null> => {
    const read = window.ade?.ai?.antigravitySignInStatus;
    if (!read) return null;
    const gen = genRef.current;
    const stale = () => !aliveRef.current || genRef.current !== gen;
    setRechecking(true);
    try {
      const next = await retryTransientSignInCall(() => read(pinRef.current), { isCancelled: stale });
      if (stale()) return null;
      // An older DAEX there answers nothing: that is not "not signed in".
      if (next) apply(next);
      else setUnsupported(true);
      return next;
    } catch (err) {
      if (stale()) return null;
      if (isUnsupportedAdeActionError(err)) setUnsupported(true);
      else setReadError(providerActionMessage(err, "Could not check the Antigravity sign-in."));
      return null;
    } finally {
      if (aliveRef.current) setRechecking(false);
    }
  }, [apply]);

  useEffect(() => {
    aliveRef.current = true;
    setState(null);
    setReadError(null);
    void recheck();
    return () => {
      aliveRef.current = false;
      pendingSwitch.current = null;
      genRef.current += 1;
      const own = ownFlowRef.current;
      ownFlowRef.current = null;
      if (own) void stopFlow(own.flowId, own.pin);
    };
    // Keyed on the computer, not the pin object: a rebuilt pin keeps its key.
  }, [pinKey, recheck, stopFlow]);

  useEffect(() => {
    if (!subscribe) return undefined;
    const off = window.ade?.providerLogins?.onChanged?.(() => {
      // The poll reads a running flow.
      if (!isAntigravitySignInRunning(stateRef.current)) void recheck();
    }, pinRef.current);
    return () => off?.();
  }, [pinKey, recheck, subscribe]);

  const emailPending = state?.signedIn === true && state.accountEmailPending === true;
  // State, not a ref: a read that fails still counts, so the wait always ends.
  const [emailReads, setEmailReads] = useState(0);
  const readingEmail = emailPending && emailReads < EMAIL_REREADS;
  useEffect(() => {
    if (!emailPending) setEmailReads(0);
  }, [emailPending]);
  useEffect(() => {
    if (!subscribe || !readingEmail) return undefined;
    const timer = window.setTimeout(() => {
      void recheck();
      setEmailReads((count) => count + 1);
    }, EMAIL_REREAD_MS);
    return () => window.clearTimeout(timer);
  }, [emailReads, readingEmail, recheck, subscribe]);

  const running = isAntigravitySignInRunning(state);
  useSignInPoll({
    active: running && action.busy !== "start",
    intervalMs: POLL_MS,
    immediate: true,
    onError: (err) => {
      if (!aliveRef.current) return;
      const message = providerActionMessage(err, "Lost track of that sign-in.");
      pendingSwitch.current = null;
      setReadError(message);
      setSwitching(null);
      setState((current) => (current ? { ...current, phase: "failed", message } : current));
    },
    poll: async () => {
      const read = window.ade?.ai?.antigravitySignInStatus;
      if (!read) return "stop";
      const gen = genRef.current;
      const stale = () => !aliveRef.current || genRef.current !== gen;
      let next: AntigravitySignInState | null;
      try {
        next = await read(pinRef.current);
      } catch (err) {
        if (stale()) return;
        throw err;
      }
      if (stale()) return;
      if (!next) return false;
      apply(next);
    },
  });

  const start = useCallback((method: AntigravityAuthMethod, transport: GoogleTransport, platform?: AgentPlatformInputs,
    onApplied?: (state: AntigravitySignInState) => void) => {
    pendingSwitch.current = null;
    const gen = ++genRef.current;
    const stale = () => !aliveRef.current || genRef.current !== gen;
    void runAction("start", async () => {
      const on = pinRef.current;
      setReadError(null);
      const begin = window.ade?.ai?.antigravitySignInStart;
      if (!begin) throw new Error(`${BRAND.NAME} on ${where} cannot sign in to Antigravity yet. Update ${BRAND.NAME} there and try again.`);
      // One flow at a time: the one this replaces stops first.
      const before = stateRef.current;
      if (before?.flowId && isAntigravitySignInRunning(before)) await stopFlow(before.flowId, on);
      if (stale()) return;
      const next = await begin({
        method,
        ...(method === "oauth-personal" ? { transport, timeoutMs: SIGN_IN_TIMEOUT_MS } : {}),
        ...(platform ? { agentPlatform: { project: platform.project.trim() || null, location: platform.location.trim() || null, apiKey: platform.apiKey.trim() || null } } : {}),
      }, on);
      if (stale()) {
        if (next?.flowId && isAntigravitySignInRunning(next)) void stopFlow(next.flowId, on);
        return;
      }
      // A status read from before this flow must not overwrite it.
      genRef.current += 1;
      if (next?.flowId && isAntigravitySignInRunning(next)) ownFlowRef.current = { flowId: next.flowId, pin: on };
      if (next?.flowId && onApplied) pendingSwitch.current = { flowId: next.flowId, onApplied };
      if (next) apply(next);
    }).finally(() => {
      if (aliveRef.current && !isAntigravitySignInRunning(stateRef.current)) setSwitching(null);
    });
  }, [apply, runAction, stopFlow, where]);

  const signInWith = useCallback((method: AntigravityAuthMethod, transport: GoogleTransport, platform?: AgentPlatformInputs) => {
    quietRef.current = false;
    setSwitching(null);
    setPicked({ method, transport, ...(platform ? { platform } : {}) });
    setSheet({ fresh: true, since: stateRef.current });
    start(method, transport, platform);
  }, [start]);

  const switchTo = useCallback((method: AntigravityAuthMethod, onApplied?: (state: AntigravitySignInState) => void) => {
    quietRef.current = true;
    setPicked({ method, transport: googleTransport });
    setSwitching(method);
    start(method, googleTransport, undefined, onApplied);
  }, [googleTransport, start]);

  const cancel = useCallback(() => {
    pendingSwitch.current = null;
    const flowId = stateRef.current?.flowId;
    const gen = ++genRef.current;
    ownFlowRef.current = null;
    setSwitching(null);
    if (!flowId) return;
    void runAction("cancel", async () => {
      const next = await window.ade?.ai?.antigravitySignInCancel?.({ flowId }, pinRef.current);
      if (next && aliveRef.current && genRef.current === gen) apply(next);
    });
  }, [apply, runAction]);

  const complete = (address: string) => void runAction("complete", async () => {
    const flowId = stateRef.current?.flowId;
    const send = window.ade?.ai?.antigravitySignInComplete;
    if (!flowId || !send) return;
    const gen = genRef.current;
    const stale = () => !aliveRef.current || genRef.current !== gen || stateRef.current?.flowId !== flowId;
    const next = await retryTransientSignInCall(() => send({ flowId, callbackUrl: address.trim() }, pinRef.current), { isCancelled: stale });
    if (next && !stale()) apply(next);
  });

  const closeSheet = useCallback(() => {
    setSheet(null);
    if (keySavedRef.current) {
      keySavedRef.current = false;
      return;
    }
    if (isAntigravitySignInRunning(stateRef.current)) cancel();
    // A start that has not answered yet is stopped when it does.
    else genRef.current += 1;
  }, [cancel]);

  const sheetState = !sheet ? null : sheet.fresh ? (state && state !== sheet.since ? state : null) : state;
  const method = sheetState?.method ?? picked?.method ?? "oauth-personal";
  const transport: GoogleTransport = sheetState?.transport
    ?? (sheetState?.authorizationUrl || sheetState?.acceptsCallbackUrl ? "paste" : picked?.transport ?? googleTransport);
  const loopback = method === "oauth-personal" && transport === "browser-loopback";
  const error = action.error ?? (state ? readError : null);

  return {
    state,
    unsupported,
    unreadable: state ? null : readError,
    error,
    running: running || action.busy === "start",
    watching: sheet !== null,
    switching,
    rechecking,
    readingEmail,
    recheck,
    signIn: useCallback((next, platform) => signInWith(next, googleTransport, platform), [googleTransport, signInWith]),
    switchTo,
    watch: useCallback(() => setSheet({ fresh: false }), []),
    cancel,
    sheet: sheet ? (
      <AntigravitySignInSheetView
        state={sheetState}
        starting={action.busy === "start" || (sheet.fresh && !sheetState && !error)}
        machine={{ pin, isThisMachine, machineName }}
        submitting={action.busy === "complete"}
        loopback={loopback}
        onSubmitAddress={complete}
        onClose={closeSheet}
        onTryAgain={() => signInWith(method, picked?.transport ?? googleTransport, picked?.platform)}
        onUseCodeInstead={loopback ? () => signInWith("oauth-personal", "paste") : undefined}
        onApiKeySaved={(here) => {
          // The person chose the key over this sign-in; an account that works stays in use.
          if (!here || stateRef.current?.signedIn) return;
          keySavedRef.current = true;
          switchTo("gemini-api-key");
        }}
        error={error}
      />
    ) : null,
  };
}
