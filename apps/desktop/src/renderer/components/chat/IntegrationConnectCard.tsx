import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type Dispatch, type SetStateAction } from "react";
import { ArrowSquareOut, Check, Copy, FileArrowUp, LockKey, SpinnerGap } from "@phosphor-icons/react";
import type { PendingInputRequest } from "../../../shared/types";
import { readAppStoreConnectKeyFile } from "../../../shared/appStoreConnect";
import {
  CONNECT_FIELD_IDS,
  CONNECT_METHOD_QUESTION_ID,
  connectMethod,
  connectProviderSpec,
  integrationConnectAnswers,
  isSelfRunConnectMethod,
  type ConnectField,
  type ConnectMethod,
  type ConnectMethodId,
  type IntegrationConnectRequestCard,
} from "../../../shared/integrationConnect";
import { ownQuestionValue } from "../../../shared/pendingInputAnswers";
import { cardAskerFamily } from "../../../shared/pendingInputLabels";
import { deviceAuthErrorCopy, deviceAuthMessageCopy } from "../../lib/githubIntegrationStatus";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { navigateToAppTarget, openExternalUrl } from "../../lib/openExternal";
import { isMacRuntimeTarget } from "../../lib/platform";
import { integrationBrand, integrationThemeVars } from "../settings/integrations/integrationBrand";
import { AppleIdSignInFlow, type ManualP8Prefill } from "../settings/integrations/AppleIdSignInFlow";
import { AppStoreConnectP8Form } from "../settings/integrations/AppStoreConnectP8Form";
import { SolidLogo } from "../settings/providers/ProviderHero";
import { useSignInPoll } from "../settings/providers/signInTransport";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { chatSettingsMachineId } from "./chatDeeplinks";
import { CardBannerButtons, CardError, CardFieldInput, CardHeading, CardReceipt, cardEscapeHandler } from "./composerCardParts";
import { withChatPin } from "./chatMachinePin";
import { BRAND } from "../../../shared/brand";

/**
 * The connect card.
 *
 * An agent runs `ade integrations connect <provider> --reason …`. The card
 * takes the composer's place, the way the private secret card does, wearing
 * the integration's own banner and 3D logo from its Settings page. The person
 * picks a way to connect on one row: a browser or device sign-in where the
 * provider has one, or the key fields. Keys go back only as answers to `isSecret` questions; the
 * host on the chat's machine checks them with the provider and saves them
 * into the integration before the card closes. A refused key keeps the card
 * open with the provider's reason.
 *
 * A sign-in runs here, against the chat's machine, and answers with the
 * method alone; the host checks the integration really is connected.
 */

const LINEAR_OAUTH_POLL_MS = 1_500;
const LINEAR_OAUTH_TIMEOUT_MS = 5 * 60_000;

/**
 * Whether a browser sign-in can finish where this chat runs. The sign-in
 * comes back to a port on the chat's machine, so it works only when that is
 * the computer in front of the person.
 */
function useChatRunsHere(): boolean {
  return !useChatRuntimeScope().isRemote;
}

type OAuthState =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "waiting"; sessionId: string }
  | { phase: "done" };

/**
 * Linear's browser sign-in, against the chat's machine. Polls only while a
 * sign-in is open, and stops on its own after five minutes.
 */
function useLinearOAuth(onSignedIn: () => void): {
  state: OAuthState;
  error: string | null;
  start: () => void;
  cancel: () => void;
} {
  const pin = useChatRuntimeScope().pin;
  const [state, setState] = useState<OAuthState>({ phase: "idle" });
  const [error, setError] = useState<string | null>(null);
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;

  const start = useCallback(() => {
    const cto = window.ade?.cto;
    if (!cto || !window.ade?.app?.openExternal) {
      setError(`Browser sign-in is not available in this ${BRAND.NAME} build. Use an API key.`);
      return;
    }
    setError(null);
    setState({ phase: "starting" });
    void (async () => {
      try {
        const session = await withChatPin(pin, (chatPin) => cto.startLinearOAuth(chatPin));
        await window.ade.app.openExternal(session.authUrl);
        setState({ phase: "waiting", sessionId: session.sessionId });
      } catch (startError) {
        setState({ phase: "idle" });
        setError(startError instanceof Error ? startError.message : "Could not start the sign-in.");
      }
    })();
    // A rebuilt pin with the same key is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pin?.key]);

  const cancel = useCallback(() => setState({ phase: "idle" }), []);

  const sessionId = state.phase === "waiting" ? state.sessionId : null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = sessionId;
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useSignInPoll({
    active: Boolean(sessionId && window.ade?.cto),
    intervalMs: LINEAR_OAUTH_POLL_MS,
    immediate: true,
    timeoutMs: LINEAR_OAUTH_TIMEOUT_MS,
    onTimeout: () => {
      if (!aliveRef.current || sessionIdRef.current !== sessionId) return;
      setState({ phase: "idle" });
      setError("The sign-in timed out. Try again.");
    },
    onError: (pollError) => {
      if (!aliveRef.current || sessionIdRef.current !== sessionId) return;
      setState({ phase: "idle" });
      setError(pollError instanceof Error ? pollError.message : "The sign-in did not finish. Try again.");
    },
    poll: async () => {
      const cto = window.ade?.cto;
      if (!sessionId || !cto) return;
      const session = await withChatPin(pinRef.current, (chatPin) => cto.getLinearOAuthSession({ sessionId }, chatPin));
      if (!aliveRef.current || sessionIdRef.current !== sessionId) return;
      if (session.status === "completed") {
        setState({ phase: "done" });
        onSignedInRef.current();
        return "stop";
      }
      if (session.status === "failed" || session.status === "expired") {
        setState({ phase: "idle" });
        setError(session.error ?? "The sign-in did not finish. Try again.");
        return "stop";
      }
    },
  });

  return { state, error, start, cancel };
}

type DeviceState =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "waiting"; sessionId: string; code: string; url: string; intervalMs: number }
  | { phase: "done" };

/**
 * GitHub's device sign-in for ADE's app, against the chat's machine. The code
 * is typed on github.com from any computer, so it also works for a chat that
 * runs on another machine. Polls only while a code is open.
 */
function useGithubDeviceSignIn(onSignedIn: () => void): {
  state: DeviceState;
  error: string | null;
  start: () => void;
  cancel: () => void;
} {
  const pin = useChatRuntimeScope().pin;
  const [state, setState] = useState<DeviceState>({ phase: "idle" });
  const [error, setError] = useState<string | null>(null);
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;

  const start = useCallback(() => {
    const github = window.ade?.github;
    if (!github?.startAppUserDeviceAuth) {
      setError(`${BRAND.NAME} app sign-in is not available here. Use a token.`);
      return;
    }
    setError(null);
    setState({ phase: "starting" });
    void (async () => {
      try {
        const session = await github.startAppUserDeviceAuth(pin);
        const url = session.verificationUriComplete ?? session.verificationUri;
        openExternalUrl(url);
        setState({ phase: "waiting", sessionId: session.sessionId, code: session.userCode, url, intervalMs: Math.max(1, session.intervalSec) * 1000 });
      } catch (startError) {
        setState({ phase: "idle" });
        setError(deviceAuthErrorCopy(startError));
      }
    })();
    // A rebuilt pin with the same key is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pin?.key]);

  const cancel = useCallback(() => setState({ phase: "idle" }), []);

  const sessionId = state.phase === "waiting" ? state.sessionId : null;
  const intervalMs = state.phase === "waiting" ? state.intervalMs : 0;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = sessionId;
  const delayRef = useRef(intervalMs);
  useEffect(() => {
    delayRef.current = intervalMs;
  }, [intervalMs, sessionId]);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useSignInPoll({
    active: Boolean(sessionId && window.ade?.github?.pollAppUserDeviceAuth),
    intervalMs: Math.max(1_000, intervalMs),
    reconnectIntervalMs: Math.max(1_500, intervalMs),
    onError: (pollError) => {
      if (!aliveRef.current || sessionIdRef.current !== sessionId) return;
      setState({ phase: "idle" });
      setError(deviceAuthErrorCopy(pollError));
    },
    poll: async () => {
      const github = window.ade?.github;
      if (!sessionId || !github?.pollAppUserDeviceAuth) return;
      const result = await github.pollAppUserDeviceAuth({ sessionId }, pinRef.current);
      if (!aliveRef.current || sessionIdRef.current !== sessionId) return;
      if (result.status === "authorized") {
        setState({ phase: "done" });
        onSignedInRef.current();
        return;
      }
      if (result.status === "pending" || result.status === "slow_down") {
        delayRef.current = Math.max(delayRef.current, (result.intervalSec ?? 0) * 1000) + (result.status === "slow_down" ? 5_000 : 0);
        return delayRef.current;
      }
      setState({ phase: "idle" });
      setError(result.status === "expired"
        ? "The code expired. Sign in again for a new one."
        : result.status === "denied"
          ? "GitHub says the sign-in was denied."
          : deviceAuthMessageCopy(result.message) ?? "The sign-in did not finish. Try again.");
    },
  });

  return { state, error, start, cancel };
}

/**
 * A key file read on this computer, into the field that takes one
 * (`field.file`). Its `AuthKey_<KEYID>.p8` name also fills the field
 * `file.fillsKeyIdField` names, while that is empty or still holds the ID an
 * earlier file put there.
 */
function useConnectFileFields(args: {
  fields: readonly ConnectField[];
  setValues: Dispatch<SetStateAction<Record<string, string>>>;
}) {
  const { fields, setValues } = args;
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const autoKeyId = useRef<string | null>(null);
  const fileField = fields.find((field) => field.file) ?? null;

  const readFile = useCallback((file: File | null | undefined) => {
    if (!file || !fileField) return;
    setFileError(null);
    void readAppStoreConnectKeyFile(file).then((read) => {
      if (!read.ok) {
        setFileError(read.error);
        return;
      }
      setFileName(file.name);
      const keyIdField = fileField.file?.fillsKeyIdField;
      setValues((prev) => {
        const next = { ...prev, [fileField.id]: read.pem };
        const current = keyIdField ? (prev[keyIdField] ?? "").trim() : "";
        if (keyIdField && read.keyId && (!current || current === autoKeyId.current)) {
          next[keyIdField] = read.keyId;
          autoKeyId.current = read.keyId;
        }
        return next;
      });
    });
  }, [fileField, setValues]);

  const onDragOver = useCallback((event: DragEvent) => {
    if (!fileField || !Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, [fileField]);
  const onDrop = useCallback((event: DragEvent) => {
    if (!fileField || !event.dataTransfer.files.length) return;
    event.preventDefault();
    readFile(event.dataTransfer.files[0]);
  }, [fileField, readFile]);

  const clearFile = useCallback(() => setFileName(null), []);
  return { fileField, fileName, fileError, readFile, onDragOver, onDrop, clearFile };
}

/** The picker button inside a field that takes a file. */
function ConnectFileButton({ field, disabled, onFile }: { field: ConnectField; disabled: boolean; onFile: (file: File | null | undefined) => void }) {
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <button
        type="button"
        className="ade-icc-icon-button"
        title={field.file?.label}
        aria-label={field.file?.label}
        disabled={disabled}
        data-testid={`integration-connect-file-${field.id}`}
        onClick={() => input.current?.click()}
      >
        <FileArrowUp size={13} />
      </button>
      <input
        ref={input}
        type="file"
        accept={field.file?.accept}
        hidden
        onChange={(event) => {
          onFile(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
    </>
  );
}

/**
 * The agent-raised card, in the composer's place. Enter connects, Esc says
 * not now.
 */
export function IntegrationConnectComposer({
  request,
  card,
  responding,
  error,
  onConnect,
  onDecline,
  chatProvider,
}: {
  request: PendingInputRequest;
  card: IntegrationConnectRequestCard;
  responding: boolean;
  /** Why the last answer did not connect, from the host. */
  error: string | null;
  onConnect: (answers: Record<string, string>) => void;
  onDecline: () => void;
  /** The chat's provider: the agent that ran the command, which the card names. */
  chatProvider?: string | null;
}) {
  const spec = connectProviderSpec(card.provider);
  const brand = integrationBrand(card.provider);
  const scope = useChatRuntimeScope();
  const runsHere = useChatRunsHere();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  // The host offers what can still help (GitHub drops its app once reads
  // work). A browser sign-in cannot finish for a chat on another computer, so
  // it is left out there; the key methods stay. In CLI-only mode, omit the
  // GitHub App method so we never push App OAuth.
  const canAppleIdHere = Boolean(window.ade?.appStoreConnect?.appleIdStart) && runsHere;
  const canLocalAscHere = Boolean(window.ade?.appStoreConnect?.setAllowLocalAscLogin) && runsHere;
  const methods = useMemo(
    () => spec.methods.filter((method) =>
      (!card.methods || card.methods.includes(method.id))
      && (method.signIn !== "browser" || runsHere)
      && (method.signIn !== "apple_id" || canAppleIdHere)
      && (method.signIn !== "local_asc" || canLocalAscHere)
      && !(card.provider === "github" && githubCliOnly && method.id === "app")),
    [canAppleIdHere, canLocalAscHere, card.methods, card.provider, githubCliOnly, runsHere, spec.methods],
  );
  const [methodId, setMethodId] = useState<ConnectMethodId>(() => {
    const preferred = methods.find((candidate) => candidate.id !== "local_asc");
    return preferred?.id ?? methods[0]?.id ?? spec.methods[0]!.id;
  });
  const method: ConnectMethod | null = methods.find((candidate) => candidate.id === methodId) ?? methods[0] ?? null;
  const [values, setValues] = useState<Record<string, string>>({});
  const [useLocalAscLogin, setUseLocalAscLogin] = useState(false);
  const [localAscBusy, setLocalAscBusy] = useState(false);
  const [localAscError, setLocalAscError] = useState<string | null>(null);
  const [appleSigningIn, setAppleSigningIn] = useState(false);
  const [cancellingApple, setCancellingApple] = useState(false);
  const [appleCancelSignal, setAppleCancelSignal] = useState(0);
  const [p8Prefill, setP8Prefill] = useState<ManualP8Prefill | null>(null);
  const appleCancelGenRef = useRef(0);
  const handleAppleCancelStarted = useCallback((promise: Promise<unknown>) => {
    const gen = ++appleCancelGenRef.current;
    setCancellingApple(true);
    void promise.finally(() => {
      if (appleCancelGenRef.current === gen) {
        setCancellingApple(false);
      }
    });
  }, []);
  const files = useConnectFileFields({ fields: method?.fields ?? [], setValues });

  const signedInWith = useCallback((id: ConnectMethodId) => {
    onConnect(integrationConnectAnswers(id, {}));
  }, [onConnect]);
  const oauth = useLinearOAuth(useCallback(() => signedInWith("oauth"), [signedInWith]));
  const device = useGithubDeviceSignIn(useCallback(() => signedInWith("app"), [signedInWith]));
  const signingIn = oauth.state.phase === "starting" || oauth.state.phase === "waiting"
    || device.state.phase === "starting" || device.state.phase === "waiting"
    || appleSigningIn
    || localAscBusy;
  const busy = responding || signingIn || oauth.state.phase === "done" || device.state.phase === "done";

  const selfRun = method != null && isSelfRunConnectMethod(method);
  const filled = method != null && method.fields.every((field) => (values[field.id] ?? "").trim().length > 0);
  const canConnect = method != null && !busy && (selfRun || filled);

  const connect = useCallback(() => {
    if (!canConnect || !method) return;
    if (method.signIn === "browser") {
      oauth.start();
      return;
    }
    if (method.signIn === "device") {
      device.start();
      return;
    }
    const answers: Record<string, string> = {};
    for (const field of method.fields) answers[field.id] = values[field.id] ?? "";
    onConnect(integrationConnectAnswers(method.id, answers));
  }, [canConnect, device, method, oauth, onConnect, values]);

  const switchMethod = useCallback((nextMethodId: ConnectMethodId) => {
    if (nextMethodId === method?.id) return;
    if (method?.id === "apple_id") {
      setAppleCancelSignal((n) => n + 1);
      setAppleSigningIn(false);
    }
    setMethodId(nextMethodId);
  }, [method?.id]);

  // Reset appleSigningIn whenever the Apple ID method is not mounted.
  useEffect(() => {
    if (method?.id !== "apple_id" && appleSigningIn) {
      setAppleSigningIn(false);
    }
  }, [appleSigningIn, method?.id]);

  const cancelSignIn = useCallback(() => {
    oauth.cancel();
    device.cancel();
    if (method?.id === "apple_id") {
      setAppleCancelSignal((n) => n + 1);
    } else {
      setAppleSigningIn(false);
    }
  }, [device, method?.id, oauth]);

  // A sign-in the host then refused ("still not connected") ends here: the
  // card is usable again, with the host's reason under it.
  const { cancel: cancelOAuth } = oauth;
  const { cancel: cancelDevice } = device;
  const wasResponding = useRef(responding);
  useEffect(() => {
    if (wasResponding.current && !responding) {
      cancelOAuth();
      cancelDevice();
    }
    wasResponding.current = responding;
  }, [cancelDevice, cancelOAuth, responding]);

  const openSettings = useCallback(() => {
    navigateToAppTarget({ kind: "settings", entryId: spec.settingsSection, machineId: chatSettingsMachineId(scope) });
  }, [scope, spec.settingsSection]);

  const onKeyDown = cardEscapeHandler({ signingIn, cancelSignIn, responding, onDecline });

  const [codeCopied, setCodeCopied] = useState(false);
  const copyCode = useCallback((code: string) => {
    void navigator.clipboard?.writeText(code).then(() => setCodeCopied(true), () => {});
  }, []);

  const enableLocalAscLogin = useCallback(() => {
    const setAllow = window.ade?.appStoreConnect?.setAllowLocalAscLogin;
    if (!setAllow || !runsHere || localAscBusy || responding) return;
    setLocalAscError(null);
    setLocalAscBusy(true);
    void (async () => {
      try {
        const next = await setAllow(true);
        if (!next.allowLocalAscLogin) {
          setLocalAscError("Could not enable local asc login on this computer.");
          return;
        }
        signedInWith("local_asc");
      } catch (enableError) {
        setLocalAscError(enableError instanceof Error ? enableError.message : "Could not enable local asc login on this computer.");
      } finally {
        setLocalAscBusy(false);
      }
    })();
  }, [localAscBusy, responding, runsHere, signedInWith]);

  const shownError = localAscError ?? files.fileError ?? oauth.error ?? device.error ?? error;
  const askerFamily = cardAskerFamily(request.source, chatProvider);
  // The person reads "Your agent", never which model provider runs it.
  const asker = "Your agent";
  const savedTitle = `${card.savedNote ?? spec.savedWhere} Never shown to the agent.`;
  const waitingCode = device.state.phase === "waiting" ? device.state : null;
  const hasLocalAscOption = card.provider === "appstore" && methods.some((candidate) => candidate.id === "local_asc");
  const ascTabMethods = card.provider === "appstore"
    ? methods.filter((candidate) => candidate.id !== "local_asc")
    : methods;
  const activeAscMethod = ascTabMethods.find((candidate) => candidate.id === method?.id) ?? ascTabMethods[0] ?? null;
  const localAscHost = runsHere && isMacRuntimeTarget() ? "Mac" : "computer";
  const localAscLabel = `Use this ${localAscHost}'s local asc login`;

  return (
    <div
      role="group"
      aria-label={`${asker} asks to connect ${spec.label}`}
      data-testid="integration-connect-composer"
      data-provider={card.provider}
      className="ade-icc"
      data-light={brand.lightBanner ? "true" : undefined}
      style={integrationThemeVars(brand.accent)}
      onKeyDown={onKeyDown}
      onDragOver={files.onDragOver}
      onDrop={files.onDrop}
      tabIndex={-1}
    >
      <div className="ade-icc-banner" style={brand.banner}>
        <img className="ade-icc-banner-art" src={brand.art} alt="" draggable={false} />
        <div className="ade-icc-banner-shade" aria-hidden />
        <span className="ade-icc-logo"><SolidLogo spec={{ ...brand.logo, size: 25 }} straight /></span>
        <CardHeading askerFamily={askerFamily} asker={asker} verb="asks to connect" title={spec.label} neutral />
        <span className="ade-icc-banner-tools">
          {card.current ? <span className="ade-icc-chip" data-testid="integration-connect-current">{card.current}</span> : null}
          {card.savedNote ? (
            <span className="ade-icc-chip" data-tone="warn" title={card.savedNote}>This computer only</span>
          ) : null}
          <CardBannerButtons
            onOpenSettings={openSettings}
            onDecline={onDecline}
            responding={responding}
            signingIn={signingIn}
            cancelSignIn={cancelSignIn}
            testIdPrefix="integration-connect"
            settingsLabel={card.provider === "appstore" ? "Open guided setup" : "Open settings"}
          />
        </span>
      </div>

      <div className="ade-icc-body">
        {card.reason ? <p className="ade-icc-reason">{card.reason}</p> : null}

        {method == null ? (
          <p className="ade-icc-reason">
            GitHub CLI only is enabled in Settings › GitHub. Sign in with <code>gh auth login</code> on this computer, or change the setting in GitHub settings.
          </p>
        ) : card.provider === "appstore" ? (
          <div className="ade-icc-asc-body">
            {!canAppleIdHere && <p className="ade-asc-trust">Sign in with Apple ID on your computer, or use an existing key here.</p>}
            {ascTabMethods.length > 1 ? (
              <div className="ade-icc-asc-bar">
                <span className="ade-icc-tabs" role="tablist" aria-label={`Ways to connect ${spec.label}`}>
                  {ascTabMethods.map((candidate) => (
                    <button
                      key={candidate.id}
                      type="button"
                      role="tab"
                      aria-selected={candidate.id === activeAscMethod?.id}
                      className="ade-icc-tab"
                      disabled={responding}
                      title={candidate.hint}
                      data-testid={`integration-connect-method-${candidate.id}`}
                      onClick={() => switchMethod(candidate.id)}
                    >
                      {candidate.label}
                    </button>
                  ))}
                </span>
              </div>
            ) : null}

            {activeAscMethod?.id === "apple_id" ? (
              <AppleIdSignInFlow
                variant="card"
                disabled={responding}
                cancelSignal={appleCancelSignal}
                onSigningInChange={setAppleSigningIn}
                onCancelStarted={handleAppleCancelStarted}
                onConnected={() => signedInWith("apple_id")}
                onSwitchToManual={(prefill) => {
                  if (prefill) setP8Prefill(prefill);
                  switchMethod("p8_key");
                }}
              />
            ) : activeAscMethod ? (
              <AppStoreConnectP8Form
                variant="card"
                busy={responding || cancellingApple}
                submitLabel="Connect"
                busyLabel={cancellingApple ? "Stopping Apple sign-in…" : (spec.checkingLabel ?? "Verifying with Apple…")}
                prefill={p8Prefill}
                onSubmit={(args) => {
                  onConnect(integrationConnectAnswers("p8_key", {
                    [CONNECT_FIELD_IDS.ascPrivateKey]: args.privateKeyPem,
                    [CONNECT_FIELD_IDS.ascKeyId]: args.keyId,
                    [CONNECT_FIELD_IDS.ascIssuerId]: args.issuerId,
                  }));
                }}
              />
            ) : null}

            {hasLocalAscOption ? (
              <div className="ade-icc-asc-local" data-testid="integration-connect-local-asc">
                <div className="ade-icc-asc-local-row">
                  <div className="ade-icc-asc-local-text">
                    <b>{localAscLabel}</b>
                    <span>
                      Off by default (strict isolation). Allow <code>daex asc</code> to use local <code>asc</code> profiles and Apple web sessions on this {localAscHost}. Only you can turn this on.
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useLocalAscLogin}
                    aria-label={localAscLabel}
                    data-testid="integration-connect-local-asc-toggle"
                    className="ade-icc-switch"
                    disabled={responding || cancellingApple}
                    onClick={() => {
                      const next = !useLocalAscLogin;
                      setLocalAscError(null);
                      if (next && appleSigningIn) {
                        setAppleCancelSignal((n) => n + 1);
                        setAppleSigningIn(false);
                      }
                      setUseLocalAscLogin(next);
                    }}
                  >
                    <span className="ade-icc-switch-thumb" aria-hidden />
                  </button>
                </div>
                {useLocalAscLogin ? (
                  <div className="ade-icc-asc-local-actions">
                    <button
                      type="button"
                      className="ade-icc-primary"
                      disabled={responding || cancellingApple || signingIn}
                      data-testid="integration-connect-local-asc-submit"
                      onClick={enableLocalAscLogin}
                    >
                      {responding || localAscBusy ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : <LockKey size={12} weight="bold" />}
                      {responding || localAscBusy ? "Enabling local asc login…" : "Use local asc login"}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : (
        <div className="ade-icc-row" data-fields={method.fields.length}>
          {methods.length > 1 ? (
            <span className="ade-icc-tabs" role="tablist" aria-label={`Ways to connect ${spec.label}`}>
              {methods.map((candidate) => (
                <button
                  key={candidate.id}
                  type="button"
                  role="tab"
                  aria-selected={candidate.id === method.id}
                  className="ade-icc-tab"
                  disabled={busy}
                  title={candidate.hint}
                  data-testid={`integration-connect-method-${candidate.id}`}
                  onClick={() => setMethodId(candidate.id)}
                >
                  {candidate.label}
                </button>
              ))}
            </span>
          ) : null}

          {selfRun ? (
            waitingCode ? (
              <span className="ade-icc-code" data-testid="integration-connect-device-code">
                <button
                  type="button"
                  data-streamer-private=""
                  className="ade-icc-code-value"
                  title="Copy the code"
                  onClick={() => copyCode(waitingCode.code)}
                >
                  {waitingCode.code}
                  {codeCopied ? <Check size={12} weight="bold" /> : <Copy size={12} />}
                </button>
                <button type="button" className="ade-icc-link" onClick={() => openExternalUrl(waitingCode.url)}>
                  Enter it on GitHub
                  <ArrowSquareOut size={10} weight="bold" />
                </button>
                <SpinnerGap size={13} weight="bold" className="ade-icc-wait motion-safe:animate-spin" aria-label="Waiting for GitHub" />
                <button type="button" className="ade-icc-link ade-icc-link-dim" onClick={cancelSignIn}>Cancel</button>
              </span>
            ) : (
              <>
                <button
                  type="button"
                  className="ade-icc-primary ade-icc-primary-brand"
                  disabled={!canConnect}
                  autoFocus
                  data-testid={method.signIn === "browser" ? "integration-connect-oauth" : "integration-connect-device"}
                  onClick={connect}
                >
                  {busy ? (
                    <SpinnerGap size={14} weight="bold" className="motion-safe:animate-spin" />
                  ) : (
                    <span className="ade-icc-primary-mark" aria-hidden>{brand.logo.mark(14)}</span>
                  )}
                  {oauth.state.phase === "waiting"
                    ? "Waiting for the browser…"
                    : busy
                      ? "Checking…"
                      : `Continue with ${spec.label}`}
                </button>
                {oauth.state.phase === "waiting" ? (
                  <button type="button" className="ade-icc-link ade-icc-link-dim" onClick={cancelSignIn}>Cancel</button>
                ) : null}
              </>
            )
          ) : (
            <>
              <span className="ade-icc-fields" title={savedTitle}>
                {method.fields.map((field, index) => (
                  <CardFieldInput
                    key={field.id}
                    kind={field.kind}
                    label={field.label}
                    showLabel={method.fields.length > 1}
                    placeholder={field.placeholder}
                    value={values[field.id] ?? ""}
                    onChange={(next) => {
                      if (field.file) files.clearFile();
                      setValues((prev) => ({ ...prev, [field.id]: next }));
                    }}
                    onSubmit={connect}
                    disabled={busy}
                    autoFocus={index === 0}
                    testId={`integration-connect-field-${field.id}`}
                    title={field.file && files.fileName ? files.fileName : undefined}
                    tools={field.file
                      ? () => <ConnectFileButton field={field} disabled={busy} onFile={files.readFile} />
                      : undefined}
                  />
                ))}
              </span>
              {method.help ? (
                <button type="button" className="ade-icc-link" onClick={() => openExternalUrl(method.help?.url)}>
                  {method.help.label}
                  <ArrowSquareOut size={10} weight="bold" />
                </button>
              ) : null}
              <button
                type="button"
                className="ade-icc-primary"
                disabled={!canConnect}
                title={savedTitle}
                data-testid="integration-connect-submit"
                onClick={connect}
              >
                {responding ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : <LockKey size={12} weight="bold" />}
                {responding ? spec.checkingLabel ?? "Checking…" : "Connect"}
              </button>
            </>
          )}
        </div>
        )}

        {shownError ? <CardError id="integration-connect-error" message={shownError} /> : null}
      </div>
    </div>
  );
}

const METHOD_RECEIPT: Record<ConnectMethodId, string> = {
  oauth: "through the browser",
  api_key: "with an API key",
  token: "with an access token",
  site_token: "with an API token",
  app: `with the ${BRAND.NAME} app`,
  apple_id: "with Apple ID",
  p8_key: "with an API key",
  local_asc: "using local asc login",
};

/**
 * The transcript record: one line while the card waits, then the receipt.
 * Built from the provider and the method alone; no key ever reached the event.
 */
export function IntegrationConnectReceipt({
  card,
  resolution,
  answers,
}: {
  card: IntegrationConnectRequestCard;
  resolution: "accepted" | "declined" | "cancelled" | null;
  answers?: Record<string, string | string[]> | undefined;
}) {
  const spec = connectProviderSpec(card.provider);
  const brand = integrationBrand(card.provider);
  const logo = (
    <span className="ade-icc-receipt-logo" style={brand.banner} data-light={brand.lightBanner ? "true" : undefined} aria-hidden>
      <span style={{ color: brand.logo.face }}>{brand.logo.mark(11)}</span>
    </span>
  );
  if (resolution === null) {
    return <CardReceipt testId="integration-connect-receipt-open" logo={logo} state="open" before="Connect " name={spec.label} />;
  }
  const raw = ownQuestionValue(answers, CONNECT_METHOD_QUESTION_ID);
  const methodAnswer = Array.isArray(raw) ? raw[0] : raw;
  const method = connectMethod(card.provider, methodAnswer ?? null);
  const accepted = resolution === "accepted";
  const text = accepted
    ? `connected${method ? ` ${METHOD_RECEIPT[method.id]}` : ""} · never shown to the agent`
    : resolution === "declined" ? "· not now" : "· closed before it was answered";
  return (
    <CardReceipt testId="integration-connect-receipt" logo={logo} state={accepted ? "done" : "not-done"} name={spec.label} after={text} />
  );
}
