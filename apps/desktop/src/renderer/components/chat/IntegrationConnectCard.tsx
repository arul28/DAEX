import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { AppleLogo, ArrowSquareOut, Browser, Check, Copy, Desktop, FileArrowUp, Key, LockKey, SpinnerGap } from "@phosphor-icons/react";
import { readAppStoreConnectKeyFile } from "../../../shared/appStoreConnect";
import {
  CONNECT_FIELD_IDS,
  CONNECT_METHOD_QUESTION_ID,
  connectAccountMark,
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
import { useAccountScope } from "../../state/accountScopedStorage";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { deviceAuthErrorCopy, deviceAuthMessageCopy } from "../../lib/githubIntegrationStatus";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { navigateToAppTarget, openExternalUrl } from "../../lib/openExternal";
import { isMacRuntimeTarget } from "../../lib/platform";
import { isWebClientMode } from "../../lib/webClientMode";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { integrationBrand } from "../settings/integrations/integrationBrand";
import { AppleIdSignInFlow, type ManualP8Prefill } from "../settings/integrations/AppleIdSignInFlow";
import { AppStoreConnectP8Form } from "../settings/integrations/AppStoreConnectP8Form";
import { linearBrowserSignInAvailable, useLinearSignIn } from "../settings/integrations/linearSignIn";
import { useSignInPoll } from "../settings/providers/signInTransport";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { chatSettingsMachineId } from "./chatDeeplinks";
import { CardError, CardFieldInput, CardReceipt, cardEscapeHandler } from "./composerCardParts";
import { PromptCard, PromptCardChip, PromptCardFact, PromptCardReceiptMark, usePromptCardAsker } from "./PromptCard";
import { IntegrationTile, PlugArt } from "./promptCardArt";
import { NO_CHAT_MACHINE_MESSAGE, withChatPin } from "./chatMachinePin";
import { BRAND } from "../../../shared/brand";

/**
 * The connect card.
 *
 * An agent runs `ade integrations connect <provider> --reason …`. The card
 * takes the composer's place, the way the private secret card does, in the
 * integration's own color and with its logo on the plug. The person picks a way
 * to connect: a browser or device sign-in where the provider has one, or the
 * key fields. While a sign-in runs the card is only that: what to do on the
 * page, the page again, and Cancel. Keys go back only as answers to `isSecret`
 * questions; the host on the chat's machine checks them with the provider and
 * saves them into the integration before the card closes. A refused key keeps
 * the card open with the provider's reason.
 *
 * A sign-in runs here, against the chat's machine, and answers with the
 * method alone; the host checks the integration really is connected.
 */

/** Whether the chat has a computer, and whether that is the one in front of the person. */
function useChatPlace(): { hasMachine: boolean; runsHere: boolean } {
  const scope = useChatRuntimeScope();
  // A scout that rests has no computer until something starts it.
  const hasMachine = scope.scoutRests === undefined || scope.homeBinding != null;
  return { hasMachine, runsHere: hasMachine && scope.homeBinding?.kind !== "remote" };
}

/** Linear's browser sign-in, against the chat's machine. */
function useLinearOAuth(onSignedIn: () => void): {
  phase: "idle" | "starting" | "waiting" | "done";
  url: string | null;
  error: string | null;
  start: () => void;
  cancel: () => void;
} {
  const pin = useChatRuntimeScope().homePin;
  const [error, setError] = useState<string | null>(null);
  const { phase, url, start: startSignIn, cancel } = useLinearSignIn({ purpose: "user", pin, onDone: onSignedIn, onFailed: setError });
  const start = () => {
    setError(pin ? null : NO_CHAT_MACHINE_MESSAGE);
    if (pin) startSignIn();
  };
  return { phase, url, error, start, cancel };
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
  const pin = useChatRuntimeScope().homePin;
  const [state, setState] = useState<DeviceState>({ phase: "idle" });
  const [error, setError] = useState<string | null>(null);
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;

  /** The start that is still wanted: a cancel or an unmount makes the running one late. */
  const startRef = useRef(0);
  const start = useCallback(() => {
    const startAuth = window.ade?.github?.startAppUserDeviceAuth;
    if (!startAuth) {
      setError(`${BRAND.NAME} app sign-in is not available here. Use a token.`);
      return;
    }
    setError(null);
    setState({ phase: "starting" });
    const mine = ++startRef.current;
    void (async () => {
      try {
        const session = await withChatPin(pin, (chatPin) => startAuth(chatPin));
        if (startRef.current !== mine) return;
        const url = session.verificationUriComplete ?? session.verificationUri;
        openExternalUrl(url);
        setState({ phase: "waiting", sessionId: session.sessionId, code: session.userCode, url, intervalMs: Math.max(1, session.intervalSec) * 1000 });
      } catch (startError) {
        if (startRef.current !== mine) return;
        setState({ phase: "idle" });
        setError(deviceAuthErrorCopy(startError));
      }
    })();
    // A rebuilt pin with the same key is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pin?.key]);

  const cancel = useCallback(() => {
    startRef.current += 1;
    setState({ phase: "idle" });
  }, []);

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
      startRef.current += 1;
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
      const pollAuth = window.ade?.github?.pollAppUserDeviceAuth;
      if (!sessionId || !pollAuth) return;
      const result = await withChatPin(pinRef.current, (chatPin) => pollAuth({ sessionId }, chatPin));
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

const METHOD_ICON: Partial<Record<ConnectMethodId, ReactNode>> = {
  oauth: <Browser size={14} weight="bold" aria-hidden />,
  app: <Browser size={14} weight="bold" aria-hidden />,
  apple_id: <AppleLogo size={14} weight="fill" aria-hidden />,
};

/** Left and Right move between the tabs; Enter picks one, because picking puts the caret in its field. */
function moveTabFocus(event: KeyboardEvent<HTMLElement>): void {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]:not(:disabled)")];
  const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  tabs[(at + step + tabs.length) % tabs.length]?.focus();
}

/** The ways to connect, side by side. */
function ConnectTabs({ label, methods, selected, disabled, onSelect }: {
  label: string;
  methods: readonly ConnectMethod[];
  selected: ConnectMethodId | undefined;
  disabled: boolean;
  onSelect: (id: ConnectMethodId) => void;
}) {
  if (methods.length < 2) return null;
  return (
    <span className="ade-icc-tabs" role="tablist" aria-label={label} onKeyDown={moveTabFocus}>
      {methods.map((method) => (
        <button
          key={method.id}
          type="button"
          role="tab"
          aria-selected={method.id === selected}
          tabIndex={method.id === selected ? 0 : -1}
          className="ade-icc-tab"
          disabled={disabled}
          title={method.hint}
          data-testid={`integration-connect-method-${method.id}`}
          onClick={() => onSelect(method.id)}
        >
          {METHOD_ICON[method.id] ?? <Key size={14} weight="bold" aria-hidden />}
          {method.label}
        </button>
      ))}
    </span>
  );
}

/**
 * Ref of what a sign-in's next step focuses: only from inside the card, or
 * when nothing has the focus. The person may type somewhere else while it runs.
 */
function takeCardFocus(element: HTMLElement | null): void {
  const focused = document.activeElement;
  if (element && (!focused || focused === document.body || element.closest(".ade-icc-connect")?.contains(focused))) {
    element.focus({ preventScroll: true });
  }
}

type RunningSignIn = {
  title: string;
  line: string;
  /** The code to type on the page. */
  code?: string;
  /** The page, once there is one. */
  url?: string | null;
  /** Only while it can still be stopped. */
  onCancel?: () => void;
};

/** What the card shows while a sign-in of its own runs in the browser. */
function runningSignIn(
  service: string,
  oauth: Pick<ReturnType<typeof useLinearOAuth>, "phase" | "url">,
  device: ReturnType<typeof useGithubDeviceSignIn>["state"],
  onCancel: () => void,
): RunningSignIn | null {
  if (oauth.phase === "starting") {
    return { title: "Starting the sign-in…", line: `${service}'s page opens in your browser.`, onCancel };
  }
  if (oauth.phase === "waiting") {
    return {
      title: "Waiting for you in the browser",
      line: `Approve ${BRAND.NAME} on ${service}'s page. This card closes by itself.`,
      url: oauth.url,
      onCancel,
    };
  }
  if (device.phase === "starting") {
    return { title: `Getting a code from ${service}…`, line: "Its page opens in your browser.", onCancel };
  }
  if (device.phase === "waiting") {
    return {
      title: `Type this code on ${service}`,
      line: "The page is open in your browser. This card closes by itself.",
      code: device.code,
      url: device.url,
      onCancel,
    };
  }
  return null;
}

/** A sign-in that runs: what to do on the page, the page again, and the way out. */
function ConnectRunning({ running }: { running: RunningSignIn }) {
  const { copy, isCopied } = useCopyToClipboard();
  const { title, line, code, url, onCancel } = running;
  return (
    <>
      {/* The line itself, not Cancel: a second Enter must not stop what the first one started. */}
      <div className="ade-icc-run" role="status" tabIndex={-1} ref={url ? undefined : takeCardFocus}>
        <SpinnerGap size={16} weight="bold" className="ade-icc-wait motion-safe:animate-spin" aria-hidden />
        <span className="ade-icc-run-text"><b>{title}</b><span>{line}</span></span>
      </div>
      {code ? (
        <span className="ade-icc-code" data-testid="integration-connect-device-code">
          <button
            type="button"
            data-streamer-private=""
            className="ade-icc-code-value"
            title="Copy the code"
            aria-label={`Code ${code}. Copy it.`}
            onClick={() => void copy(code, "code")}
          >
            {code}
            {isCopied("code") ? <Check size={14} weight="bold" aria-hidden /> : <Copy size={14} aria-hidden />}
          </button>
        </span>
      ) : null}
      {url || onCancel ? (
        <div className="ade-pc-actions">
          {url ? (
            <>
              <button type="button" className="ade-icc-primary" ref={takeCardFocus} data-testid="integration-connect-open" onClick={() => openExternalUrl(url)}>
                <ArrowSquareOut size={14} weight="bold" aria-hidden />
                Open again
              </button>
              {/* A web page takes the answer back in its own browser only; a code works in any. */}
              {code || !isWebClientMode() ? (
                <button type="button" className="ade-pc-btn" onClick={() => void copy(url, "link")}>
                  {isCopied("link") ? <Check size={14} weight="bold" aria-hidden /> : <Copy size={14} aria-hidden />}
                  {isCopied("link") ? "Copied" : "Copy link"}
                </button>
              ) : null}
            </>
          ) : null}
          {onCancel ? (
            <button type="button" className="ade-pc-btn" data-kind="quiet" data-testid="integration-connect-cancel" onClick={onCancel}>Cancel</button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** Where the credential goes, in plain sight: the host's own words when it stays on one computer. */
function ConnectSavedLine({ card, savedWhere }: { card: IntegrationConnectRequestCard; savedWhere: string }) {
  return (
    <p className="ade-icc-saved" data-testid="integration-connect-saved">
      {card.savedNote ? <Desktop size={13} aria-hidden /> : <LockKey size={13} aria-hidden />}
      <span>{card.savedNote ?? savedWhere} Your agent never sees it.</span>
    </p>
  );
}

/**
 * The agent-raised card, in the composer's place. Enter connects, Esc says
 * not now.
 */
export function IntegrationConnectComposer({
  card,
  responding,
  error,
  onConnect,
  onDecline,
}: {
  card: IntegrationConnectRequestCard;
  responding: boolean;
  /** Why the last answer did not connect, from the host. */
  error: string | null;
  onConnect: (answers: Record<string, string>) => void;
  onDecline: () => void;
}) {
  const spec = connectProviderSpec(card.provider);
  const brand = integrationBrand(card.provider);
  const { homePin } = useChatRuntimeScope();
  const { hasMachine, runsHere } = useChatPlace();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  // The host offers what can still help (GitHub drops its app once reads
  // work). A browser sign-in is left out where this window cannot take its
  // callback; the key methods stay. In CLI-only mode, omit the GitHub App
  // method so we never push App OAuth.
  const canBrowserSignIn = hasMachine && linearBrowserSignInAvailable();
  // The Apple ID sign-in runs here and saves to the account, so the chat's
  // machine finds the key when it has the same one.
  const accountMark = connectAccountMark(useAccountScope());
  const sameAccount = accountMark != null && accountMark === card.signInAccount;
  const canAppleIdHere = Boolean(window.ade?.appStoreConnect?.appleIdStart) && (runsHere || sameAccount);
  const canLocalAscHere = Boolean(window.ade?.appStoreConnect?.setAllowLocalAscLogin) && runsHere;
  const methods = useMemo(
    () => spec.methods.filter((method) =>
      (!card.methods || card.methods.includes(method.id))
      && (method.signIn !== "browser" || canBrowserSignIn)
      && (method.signIn !== "device" || isAdeAvailable(window.ade?.github?.startAppUserDeviceAuth))
      && (method.signIn !== "apple_id" || canAppleIdHere)
      && (method.signIn !== "local_asc" || canLocalAscHere)
      && !(card.provider === "github" && githubCliOnly && method.id === "app")),
    [canAppleIdHere, canBrowserSignIn, canLocalAscHere, card.methods, card.provider, githubCliOnly, spec.methods],
  );
  const [methodId, setMethodId] = useState<ConnectMethodId>(() => {
    const preferred = methods.find((candidate) => candidate.id !== "local_asc");
    return preferred?.id ?? methods[0]?.id ?? spec.methods[0]!.id;
  });
  const method: ConnectMethod | null = methods.find((candidate) => candidate.id === methodId) ?? methods[0] ?? null;
  const [values, setValues] = useState<Record<string, string>>({});
  const [triedSignIn, setTriedSignIn] = useState(false);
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
    // "Not now" is on its way: a sign-in that finished in that moment sends no second answer.
    if (responding) return;
    onConnect(integrationConnectAnswers(id, {}));
  }, [onConnect, responding]);
  const oauth = useLinearOAuth(useCallback(() => signedInWith("oauth"), [signedInWith]));
  const device = useGithubDeviceSignIn(useCallback(() => signedInWith("app"), [signedInWith]));
  const signingIn = oauth.phase === "starting" || oauth.phase === "waiting"
    || device.state.phase === "starting" || device.state.phase === "waiting"
    || appleSigningIn
    || localAscBusy;
  const busy = responding || signingIn || oauth.phase === "done" || device.state.phase === "done";

  const selfRun = method != null && isSelfRunConnectMethod(method);
  const filled = method != null && method.fields.every((field) => (values[field.id] ?? "").trim().length > 0);
  const canConnect = method != null && !busy && (selfRun || filled);

  const connect = useCallback(() => {
    if (!canConnect || !method) return;
    if (method.signIn) setTriedSignIn(true);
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
    navigateToAppTarget({ kind: "settings", entryId: spec.settingsSection, machineId: chatSettingsMachineId({ pin: homePin }) });
  }, [homePin, spec.settingsSection]);

  const onKeyDown = cardEscapeHandler({ signingIn, cancelSignIn, responding, onDecline });

  // "Your agent", never which model provider runs it; in a scout's chat, the scout.
  const asker = usePromptCardAsker(null);
  // Not now stops a running sign-in first, so one that finishes later saves nothing.
  const decline = useCallback(() => {
    if (signingIn) cancelSignIn();
    onDecline();
  }, [cancelSignIn, onDecline, signingIn]);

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
  const hasLocalAscOption = card.provider === "appstore" && methods.some((candidate) => candidate.id === "local_asc");
  const ascTabMethods = card.provider === "appstore"
    ? methods.filter((candidate) => candidate.id !== "local_asc")
    : methods;
  const activeAscMethod = ascTabMethods.find((candidate) => candidate.id === method?.id) ?? ascTabMethods[0] ?? null;
  const localAscHost = runsHere && isMacRuntimeTarget() ? "Mac" : "computer";
  const localAscLabel = `Use this ${localAscHost}'s local asc login`;

  const signedIn = oauth.phase === "done" || device.state.phase === "done";
  const running = signedIn
    ? { title: `Signed in to ${spec.label}`, line: "Checking the connection…" }
    : runningSignIn(spec.label, oauth, device.state, cancelSignIn);

  return (
    <PromptCard
      testId="integration-connect-composer"
      label={`${asker.name} asks to connect ${spec.label}`}
      asker={asker}
      question={`Connect ${spec.label}?`}
      art={<PlugArt app={<IntegrationTile brand={brand} size={56} />} state={signedIn ? "in" : signingIn || responding ? "near" : "apart"} />}
      sky="54% 58%"
      className="ade-icc-connect"
      rootProps={{ "data-provider": card.provider, style: { "--ig-accent": brand.accent } as CSSProperties }}
      chips={card.current ? <PromptCardChip title={card.current} testId="integration-connect-current">{card.current}</PromptCardChip> : null}
      onOpenSettings={openSettings}
      settingsLabel={card.provider === "appstore" ? "Open guided setup" : "Open settings"}
      settingsTestId="integration-connect-settings"
      onClose={decline}
      closeDisabled={responding}
      closeTestId="integration-connect-decline"
      onKeyDown={onKeyDown}
      onDragOver={files.onDragOver}
      onDrop={files.onDrop}
    >
        {card.reason ? <PromptCardFact>{card.reason}</PromptCardFact> : null}

        {method == null ? (
          <p className="ade-pc-fact">
            GitHub CLI only is enabled in Settings › Integrations › GitHub. Sign in with <code>gh auth login</code> on the computer running this project, or change the setting in GitHub settings.
          </p>
        ) : card.provider === "appstore" ? (
          <div className="ade-icc-asc-body">
            {!canAppleIdHere && <p className="ade-asc-trust">Sign in with Apple ID on your computer, or use an existing key here.</p>}
            <ConnectTabs
              label={`Ways to connect ${spec.label}`}
              methods={ascTabMethods}
              selected={activeAscMethod?.id}
              disabled={responding}
              onSelect={switchMethod}
            />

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
        ) : running ? (
          <ConnectRunning key={`${oauth.phase}-${device.state.phase}`} running={running} />
        ) : (
          <div className="ade-icc-ways">
            <ConnectTabs
              label={`Ways to connect ${spec.label}`}
              methods={methods}
              selected={method.id}
              disabled={busy}
              onSelect={setMethodId}
            />
            <p className="ade-pc-fact">
              {method.hint}
              {method.help ? (
                <>
                  {" "}
                  <button type="button" className="ade-pc-text-link" onClick={() => openExternalUrl(method.help?.url)}>
                    {method.help.label}
                    <ArrowSquareOut size={11} weight="bold" aria-hidden />
                  </button>
                </>
              ) : null}
            </p>
            {selfRun ? null : (
              <span className="ade-icc-fields">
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
            )}
            <div className="ade-pc-actions">
              {/* Keyed: each is its own button, so the sign-in one takes the focus when its way is picked. */}
              {selfRun ? (
                <button
                  key="sign-in"
                  type="button"
                  className="ade-icc-primary ade-icc-primary-brand"
                  disabled={!canConnect}
                  autoFocus={!triedSignIn}
                  ref={triedSignIn ? takeCardFocus : undefined}
                  data-testid={method.signIn === "browser" ? "integration-connect-oauth" : "integration-connect-device"}
                  onClick={connect}
                >
                  <span className="ade-icc-primary-mark" aria-hidden>{brand.logo.mark(14)}</span>
                  {`Continue with ${spec.label}`}
                </button>
              ) : (
                <button
                  key="submit"
                  type="button"
                  className="ade-icc-primary"
                  disabled={!canConnect}
                  data-testid="integration-connect-submit"
                  onClick={connect}
                >
                  {responding ? <SpinnerGap size={14} weight="bold" className="motion-safe:animate-spin" /> : null}
                  {responding ? spec.checkingLabel ?? "Checking…" : `Connect ${spec.label}`}
                </button>
              )}
              <button type="button" className="ade-pc-btn" disabled={responding} onClick={decline}>Not now</button>
            </div>
          </div>
        )}

        {shownError ? <CardError id="integration-connect-error" message={shownError} /> : null}
        {method == null || useLocalAscLogin ? null : <ConnectSavedLine card={card} savedWhere={spec.savedWhere} />}
    </PromptCard>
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
    <PromptCardReceiptMark><IntegrationTile brand={brand} size={14} /></PromptCardReceiptMark>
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
