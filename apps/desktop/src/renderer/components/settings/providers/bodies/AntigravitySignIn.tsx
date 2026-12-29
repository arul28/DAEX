/**
 * Antigravity sign-in on the machine the Settings page shows.
 *
 * ADE runs the sign-in with its pinned Antigravity CLI on that machine
 * (`ai.antigravitySignIn*`, routed by `useSettingsMachineScope().pin`; start,
 * status reads, the pasted code and cancel all go to that one machine).
 *
 * - Local Desktop uses `agy login` with a browser loopback for Google.
 *   Remote computers, Web, Cloud and local retries with a pasted code use
 *   `agy acp --login` on the selected computer.
 * - Gemini Enterprise: the agent's ACP `authenticate`, which opens a browser
 *   on that machine and waits for Google to come back to it there.
 *
 * The page keeps the method and the flow; a running sign-in shows in the
 * shared sign-in sheet (`AntigravitySignInSheetView`). Closing the sheet
 * mid-flow stops the sign-in on that machine.
 */
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { Buildings, CircleNotch, Cloud, GoogleLogo, Key } from "@phosphor-icons/react";
import { AntigravitySignInSheetView } from "../ProviderSignInSheet";
import { SignInMethodRows, type SignInMethodRow } from "../SignInMethodRows";
import { signInMachineWords } from "../signInSheetParts";
import { Banner } from "../../../ui/notice";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { useSettingsAction } from "../../useSettingsAction";
import { providerActionMessage } from "../providerErrorMessage";
import { retryTransientSignInCall, useSignInPoll } from "../signInTransport";
import { isAntigravitySignInRunning, type AntigravityAuthMethod, type AntigravitySignInState } from "../../../../../shared/types/config";
import type { ProvidersViewContext } from "../types";
import { BRAND } from "../../../../../shared/brand";
import { signInFinishesHere } from "../../../../../shared/signInReach";
import { isWebClientMode } from "../../../../lib/webClientMode";

const POLL_MS = 1_000;
const SIGN_IN_TIMEOUT_MS = 300_000;

type GoogleTransport = "browser-loopback" | "paste";

/** The suggested way first. */
const METHODS: ReadonlyArray<{ id: AntigravityAuthMethod; label: string; line: string; icon: React.ReactNode }> = [
  {
    id: "oauth-personal",
    label: "Google account",
    line: "Opens Google's page. It ends with a code you paste here.",
    icon: <GoogleLogo size={17} weight="bold" />,
  },
  {
    id: "oauth-business",
    label: "Gemini Enterprise",
    line: "Your work account, with a Gemini Enterprise license.",
    icon: <Buildings size={17} />,
  },
  {
    id: "gemini-api-key",
    label: "Gemini API key",
    line: "Uses the Gemini key saved under API keys on this page.",
    icon: <Key size={17} />,
  },
  {
    id: "agent-platform",
    label: "Agent Platform",
    line: "Google Cloud: an API key, or a project and a location.",
    icon: <Cloud size={17} />,
  },
];

const METHOD_LABEL: Record<AntigravityAuthMethod, string> = Object.fromEntries(
  METHODS.map((method) => [method.id, method.label]),
) as Record<AntigravityAuthMethod, string>;

type AgentPlatformInputs = { project: string; location: string; apiKey: string };

function AgentPlatformFields({
  inputs,
  where,
  busy,
  onChange,
  onConnect,
}: {
  inputs: AgentPlatformInputs;
  where: string;
  busy: boolean;
  onChange: (patch: Partial<AgentPlatformInputs>) => void;
  onConnect: () => void;
}) {
  const id = useId();
  return (
    <form
      className="ade-sif"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) onConnect();
      }}
    >
      <div className="ade-sif-field">
        <label className="ade-sif-label" htmlFor={`${id}-key`}>API key<span className="ade-sif-optional">Optional</span></label>
        <input id={`${id}-key`} type="password" className="ade-sif-input" data-code="true" autoComplete="off" spellCheck={false}
          placeholder="Paste your key" value={inputs.apiKey} onChange={(event) => onChange({ apiKey: event.target.value })} />
        <span className="ade-sif-hint">{`Saved in ${BRAND.NAME}'s key store on ${where}. With no key, ${where} must be signed in to Google Cloud.`}</span>
      </div>
      <div className="ade-sif-field">
        <label className="ade-sif-label" htmlFor={`${id}-project`}>Google Cloud project<span className="ade-sif-optional">Optional with a key</span></label>
        <input id={`${id}-project`} className="ade-sif-input" autoComplete="off" spellCheck={false}
          placeholder="my-project" value={inputs.project} onChange={(event) => onChange({ project: event.target.value })} />
      </div>
      <div className="ade-sif-field">
        <label className="ade-sif-label" htmlFor={`${id}-location`}>Location<span className="ade-sif-optional">Optional with a key</span></label>
        <input id={`${id}-location`} className="ade-sif-input" autoComplete="off" spellCheck={false}
          placeholder="global or us-central1" value={inputs.location} onChange={(event) => onChange({ location: event.target.value })} />
      </div>
      <div className="ade-sif-row">
        <button type="submit" className="ade-sis-button" data-primary="true" disabled={busy}>Connect</button>
      </div>
    </form>
  );
}

export function AntigravitySignIn({
  ctx,
  onStateChange,
}: {
  ctx: ProvidersViewContext;
  onStateChange?: (state: AntigravitySignInState | null) => void;
}) {
  const { pin } = useSettingsMachineScope();
  return <MachineSignIn key={pin?.key ?? "local"} ctx={ctx} onStateChange={onStateChange} />;
}

function MachineSignIn({
  ctx,
  onStateChange,
}: {
  ctx: ProvidersViewContext;
  onStateChange?: (state: AntigravitySignInState | null) => void;
}) {
  const { pin, isThisMachine, machineName } = useSettingsMachineScope();
  const defaultGoogleTransport: GoogleTransport = isThisMachine && !isWebClientMode() ? "browser-loopback" : "paste";
  /** The machine inside a sentence: "this computer" here, else its name. */
  const where = signInMachineWords(isThisMachine, machineName);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const action = useSettingsAction();
  const runAction = action.run;
  const refreshStatus = ctx.actions.refreshStatus;
  const verifySignIn = ctx.actions.verifySignIn;
  const [state, setState] = useState<AntigravitySignInState | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  /** The way picked last, so "Try again" runs the same one. */
  const [picked, setPicked] = useState<AntigravityAuthMethod | null>(null);
  const [pickedTransport, setPickedTransport] = useState<GoogleTransport>(defaultGoogleTransport);
  const [platformOpen, setPlatformOpen] = useState(false);
  const [platform, setPlatform] = useState<AgentPlatformInputs>({ project: "", location: "", apiKey: "" });
  /**
   * The sheet is up. A fresh sheet shows only a state newer than the one on
   * screen when it opened (`since`, the old state itself), so an earlier
   * flow's end is not read as this one's; a sheet opened to watch a running
   * flow shows the current one.
   */
  const [sheet, setSheet] = useState<{ fresh: true; since: AntigravitySignInState | null } | { fresh: false } | null>(null);
  const openedFlowRef = useRef<string | null>(null);
  const finishedFlowRef = useRef<string | null>(null);
  /** The flow this page watched run, so an old success read on open does not start a check. */
  const watchedFlowRef = useRef<string | null>(null);
  const aliveRef = useRef(true);
  const flowGenRef = useRef(0);
  const activeFlowIdRef = useRef<string | null>(null);
  activeFlowIdRef.current = state?.flowId ?? null;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      flowGenRef.current += 1;
    };
  }, []);
  const supported = Boolean(window.ade?.ai?.antigravitySignInStatus);

  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  const apply = useCallback((next: AntigravitySignInState | null) => {
    if (!next) return;
    setState(next);
    onStateChangeRef.current?.(next);
    if (next.transport === "paste" || next.transport === "browser-loopback") {
      setPickedTransport(next.transport);
    }
    const { project, location } = next.agentPlatform;
    if (project || location) {
      setPlatform((current) => ({ ...current, project: current.project || project || "", location: current.location || location || "" }));
    }
    // Open Google's page once per flow in paste mode on this desktop;
    // browser-loopback leaves opening the browser to the CLI (`authorizationUrl === null`).
    if (next.phase === "waiting" && next.transport !== "browser-loopback" && next.authorizationUrl && next.flowId && openedFlowRef.current !== next.flowId) {
      openedFlowRef.current = next.flowId;
      if (isThisMachine && !isWebClientMode()) void window.ade?.app?.openExternal?.(next.authorizationUrl);
    }
    if (next.flowId && isAntigravitySignInRunning(next)) watchedFlowRef.current = next.flowId;
    if (next.phase === "succeeded" && next.flowId && finishedFlowRef.current !== next.flowId) {
      finishedFlowRef.current = next.flowId;
      void (watchedFlowRef.current === next.flowId
        ? verifySignIn("antigravity")
        : refreshStatus({ force: true, silent: true }));
    }
  }, [isThisMachine, refreshStatus, verifySignIn]);

  // Retry only the status read, never a sign-in request.
  useEffect(() => {
    const read = window.ade?.ai?.antigravitySignInStatus;
    if (!read) return undefined;
    let cancelled = false;
    const gen = flowGenRef.current;
    setPollError(null);
    void retryTransientSignInCall(() => read(pinRef.current), { isCancelled: () => cancelled || flowGenRef.current !== gen })
      .then((next) => {
        if (!next) throw new Error(`Update ${BRAND.NAME} on ${where} to check Antigravity sign-in.`);
        if (!cancelled && flowGenRef.current === gen) apply(next);
      })
      .catch((err) => {
        if (!cancelled && flowGenRef.current === gen) setPollError(providerActionMessage(err, "Could not check Antigravity sign-in."));
      });
    return () => {
      cancelled = true;
    };
    // Keyed on the machine, not the pin object (a rebuilt pin keeps its key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey, readAttempt]);

  useSignInPoll({
    active: isAntigravitySignInRunning(state) && action.busy !== "start",
    intervalMs: POLL_MS,
    immediate: true,
    onError: (err) => {
      if (!aliveRef.current) return;
      const message = providerActionMessage(err, "Lost track of that sign-in.");
      setPollError(message);
      setState((current) => (current ? { ...current, phase: "failed", message } : current));
    },
    poll: async () => {
      const read = window.ade?.ai?.antigravitySignInStatus;
      if (!read) return;
      const gen = flowGenRef.current;
      let next: AntigravitySignInState | null;
      try {
        next = await read(pinRef.current);
      } catch (err) {
        if (!aliveRef.current || flowGenRef.current !== gen) return;
        throw err;
      }
      if (!aliveRef.current || flowGenRef.current !== gen) return;
      if (!next) return false;
      setPollError(null);
      apply(next);
    },
  });

  const start = useCallback((method: AntigravityAuthMethod, transport?: GoogleTransport) => runAction("start", async () => {
    const gen = ++flowGenRef.current;
    setPollError(null);
    const begin = window.ade?.ai?.antigravitySignInStart;
    if (!begin) throw new Error(`${BRAND.NAME} on ${where} cannot sign in to Antigravity yet. Update ${BRAND.NAME} there and try again.`);
    const resolvedTransport = transport ?? defaultGoogleTransport;
    const next = await begin({
      method,
      ...(method === "oauth-personal"
        ? {
            transport: resolvedTransport,
            timeoutMs: SIGN_IN_TIMEOUT_MS,
          }
        : {}),
      ...(method === "agent-platform"
        ? {
            agentPlatform: {
              project: platform.project.trim() || null,
              location: platform.location.trim() || null,
              apiKey: platform.apiKey.trim() || null,
            },
          }
        : {}),
    }, pinRef.current);
    if (!aliveRef.current || flowGenRef.current !== gen) {
      if (next?.flowId && isAntigravitySignInRunning(next)) {
        void window.ade?.ai?.antigravitySignInCancel?.({ flowId: next.flowId }, pinRef.current).catch(() => undefined);
      }
      return;
    }
    // Invalidate any status read started while `begin` was in flight before applying the new flow.
    flowGenRef.current += 1;
    apply(next);
    setPlatform((current) => ({ ...current, apiKey: "" }));
  }), [runAction, apply, defaultGoogleTransport, platform, where]);

  const cancel = useCallback(() => runAction("cancel", async () => {
    const flowId = state?.flowId;
    const stop = window.ade?.ai?.antigravitySignInCancel;
    if (!flowId || !stop) return;
    const gen = ++flowGenRef.current;
    const next = await stop({ flowId }, pinRef.current);
    if (aliveRef.current && flowGenRef.current === gen) apply(next);
  }), [runAction, apply, state?.flowId]);

  const complete = useCallback((address: string) => runAction("complete", async () => {
    const flowId = state?.flowId;
    const send = window.ade?.ai?.antigravitySignInComplete;
    if (!flowId || !send) return;
    const gen = flowGenRef.current;
    const next = await retryTransientSignInCall(
      () => send({ flowId, callbackUrl: address.trim() }, pinRef.current),
      { isCancelled: () => !aliveRef.current || flowGenRef.current !== gen || activeFlowIdRef.current !== flowId },
    );
    if (aliveRef.current && flowGenRef.current === gen) apply(next);
  }), [runAction, apply, state?.flowId]);

  const openSheetAndStart = useCallback((method: AntigravityAuthMethod, transport: GoogleTransport = defaultGoogleTransport) => {
    setPicked(method);
    setPickedTransport(transport);
    setSheet({ fresh: true, since: state });
    void start(method, transport);
  }, [defaultGoogleTransport, start, state]);

  const switchToPasteCode = useCallback(() => {
    const flowId = state?.flowId;
    const stop = window.ade?.ai?.antigravitySignInCancel;
    const gen = ++flowGenRef.current;
    setPicked("oauth-personal");
    setPickedTransport("paste");
    setSheet({ fresh: true, since: state });
    void runAction("start", async () => {
      if (flowId && isAntigravitySignInRunning(state) && stop) {
        await stop({ flowId }, pinRef.current).catch(() => undefined);
      }
      if (!aliveRef.current || flowGenRef.current !== gen) return;
      setPollError(null);
      const begin = window.ade?.ai?.antigravitySignInStart;
      if (!begin) throw new Error(`${BRAND.NAME} on ${where} cannot sign in to Antigravity yet. Update ${BRAND.NAME} there and try again.`);
      const next = await begin({ method: "oauth-personal", transport: "paste", timeoutMs: SIGN_IN_TIMEOUT_MS }, pinRef.current);
      if (!aliveRef.current || flowGenRef.current !== gen) {
        if (next?.flowId && isAntigravitySignInRunning(next)) {
          void window.ade?.ai?.antigravitySignInCancel?.({ flowId: next.flowId }, pinRef.current).catch(() => undefined);
        }
        return;
      }
      // Invalidate any status read started mid-cancel/mid-start so it cannot overwrite the paste flow.
      flowGenRef.current += 1;
      apply(next);
    });
  }, [apply, runAction, state, where]);

  const closeSheet = useCallback(() => {
    flowGenRef.current += 1;
    if (isAntigravitySignInRunning(state)) void cancel();
    setSheet(null);
  }, [cancel, state]);

  if (!supported) {
    return <p className="ade-sif-hint">This window cannot sign in to Antigravity.</p>;
  }

  const busy = isAntigravitySignInRunning(state);
  const available = METHODS.filter((entry) => state?.supportedMethods?.includes(entry.id) ?? true);
  // Gemini Enterprise opens its browser on the computer that runs Antigravity,
  // so it can't finish from here for another computer.
  const enterpriseHere = signInFinishesHere("own-browser", { isWeb: isWebClientMode(), remote: !isThisMachine });
  const current = state?.signedIn ? state.recordedMethod : null;
  const authUnknown = state?.authUnknown === true && !state.signedIn;
  const rows = available.map((entry): SignInMethodRow => ({
    id: entry.id,
    icon: entry.icon,
    name: entry.label,
    line: entry.id === "oauth-personal" && defaultGoogleTransport === "browser-loopback"
      ? "Opens Google sign-in in your browser on this computer."
      : entry.line,
    tag: current === entry.id ? "In use" : null,
    action: entry.id === "oauth-personal" && !platformOpen
      ? (current === entry.id || authUnknown ? "Sign in again" : "Sign in")
      : null,
    blocked: entry.id === "oauth-business" && !enterpriseHere
      ? `Sign in on ${where} itself: Antigravity opens the browser there.`
      : null,
    disabled: !state || action.busy === "start",
    ...(entry.id === "agent-platform"
      ? {
          open: platformOpen,
          onPick: () => setPlatformOpen((open) => !open),
          body: (
            <AgentPlatformFields
              inputs={platform}
              where={where}
              busy={action.busy === "start"}
              onChange={(patch) => setPlatform((inputs) => ({ ...inputs, ...patch }))}
              onConnect={() => openSheetAndStart("agent-platform")}
            />
          ),
        }
      : { onPick: () => openSheetAndStart(entry.id) }),
  }));
  // A sign-in the account copied here can land before DAEX's Antigravity
  // does: say it is still being set up, not only "Signed in".
  // Only while a download is on its way: a failed or turned-off download is
  // not "setting up".
  const antigravityConnection = ctx.status?.providerConnections?.antigravity;
  const agentMissing = antigravityConnection?.runtimeDetected === false
    && antigravityConnection.runtimeDownloadPending === true;
  const stillOffered = available.some((entry) => entry.id === current);
  const signedInLine = current && (agentMissing || !stillOffered)
    ? [
        `Signed in with ${METHOD_LABEL[current]} on ${where}.`,
        stillOffered ? null : "This version of Antigravity no longer offers it as its own sign-in. Your saved account is unchanged.",
        agentMissing ? `Setting up Antigravity on ${where}.` : null,
      ].filter(Boolean).join(" ")
    : null;
  const sheetState = !sheet
    ? null
    : sheet.fresh
      ? state && state !== sheet.since ? state : null
      : state;
  const activeMethod = picked ?? sheetState?.method ?? state?.method ?? "oauth-personal";
  const effectiveTransport: GoogleTransport = sheetState?.transport
    ?? (sheetState?.authorizationUrl || sheetState?.acceptsCallbackUrl
      ? "paste"
      : sheet?.fresh
        ? pickedTransport
        : defaultGoogleTransport);
  const isLoopbackFlow = activeMethod === "oauth-personal" && effectiveTransport === "browser-loopback";

  return (
    <div className="ade-sis" style={{ gap: 10 }}>
      {signedInLine && !busy ? <p className="ade-sif-hint">{signedInLine}</p> : null}
      {authUnknown && !busy ? (
        <Banner
          layout="inline"
          model={{
            id: "antigravity-sign-in-unknown",
            tone: "info",
            title: `Antigravity sign-in status on ${where} is unknown.`,
            detail: `The OS credential store on ${where} could not be read. You may already be signed in — use Re-check below, or sign in again.`,
          }}
        />
      ) : null}

      {!state && pollError ? (
        <Banner
          layout="inline"
          model={{
            id: "antigravity-sign-in-check",
            // A warning: an error banner has a ×, and this is all there is until the check works.
            tone: "warning",
            title: `Couldn't check the Antigravity sign-in on ${where}.`,
            detail: pollError,
            actions: [{ label: "Try again", onClick: () => setReadAttempt((attempt) => attempt + 1), variant: "secondary" }],
          }}
        />
      ) : !busy ? (
        <>
          <SignInMethodRows label="Ways to sign in to Antigravity" rows={rows} />
          <p className="ade-sif-hint">
            {`${BRAND.NAME} runs its own copy of Antigravity on ${where}, and gets it first if it is not there. Other apps that use Antigravity on ${where} share this sign-in.`}
          </p>
        </>
      ) : null}

      {busy && state && !sheet ? (
        // A sign-in already running (started from a chat, or before the page opened).
        <div className="ade-ways-list ade-ways-static" role="status">
          <span className="ade-ways-well" aria-hidden><CircleNotch size={16} weight="bold" className="animate-spin motion-reduce:animate-none" /></span>
          <span className="ade-ways-text">
            <span className="ade-ways-name">A sign-in is running</span>
            <span className="ade-ways-line">{`It started on ${where}.`}</span>
          </span>
          <span className="ade-ways-acts">
            <button type="button" className="ade-sis-button" onClick={() => void cancel()}>Cancel</button>
            <button type="button" className="ade-sis-button" data-primary="true" onClick={() => setSheet({ fresh: false })}>Show it</button>
          </span>
        </div>
      ) : null}

      {!busy && !sheet && state && (state.phase === "failed" || state.phase === "succeeded" || state.phase === "cancelled") && state.message ? (
        <Banner
          layout="inline"
          model={{
            id: `antigravity-sign-in-${state.phase}`,
            tone: state.phase === "failed" ? "error" : state.phase === "succeeded" ? "success" : "info",
            title: state.message,
          }}
        />
      ) : null}
      {(action.error || (pollError && state)) && !sheet ? <Banner layout="inline" model={{ id: "antigravity-sign-in-error", tone: "error", title: action.error ?? pollError! }} /> : null}

      {sheet ? (
        <AntigravitySignInSheetView
          state={sheetState}
          starting={action.busy === "start" || (sheet.fresh && !sheetState && !action.error && !pollError)}
          machine={{ pin, isThisMachine, machineName }}
          submitting={action.busy === "complete"}
          loopback={isLoopbackFlow}
          onSubmitAddress={(address) => void complete(address)}
          onClose={closeSheet}
          onTryAgain={() => openSheetAndStart(activeMethod, activeMethod === "oauth-personal" ? pickedTransport : defaultGoogleTransport)}
          onUseCodeInstead={isLoopbackFlow ? switchToPasteCode : undefined}
          error={action.error ?? pollError}
        />
      ) : null}
    </div>
  );
}
